<script setup lang="ts">
import { computed, ref } from 'vue';
import { formatFileSizeMB, formatUploadTime } from '../../shared/dance';
import {
  QUICK_SONG_TAGS,
  buildSongPathKey,
  countPendingOps,
  extractMediaExtension,
  generateSongId,
  sanitizeUsbFileName,
  stripFileExtension,
  type UsbCatalogDocument,
  type UsbSongItem,
} from '../../shared/usb-catalog';
import { CatalogConflictError, PinCancelledError, saveUsbCatalog } from '../utils/api';
import MediaPlayerModal from './MediaPlayerModal.vue';

const props = defineProps<{
  catalog: UsbCatalogDocument;
  loading: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:catalog', next: UsbCatalogDocument): void;
  (e: 'refresh'): void;
  (e: 'toast', message: string): void;
}>();

const searchQuery = ref('');
const filterMode = ref<'all' | 'pending'>('all');
const saving = ref(false);

const playerVisible = ref(false);
const playingSongId = ref('');

const addModal = ref({
  visible: false,
  title: '',
  tags: [] as string[],
  note: '',
});

const editModal = ref({
  visible: false,
  songId: '',
  originalFileName: '',
  originalStatus: 'synced' as UsbSongItem['syncStatus'],
  title: '',
  tags: [] as string[],
  note: '',
});

const deleteModal = ref<{
  visible: boolean;
  song: UsbSongItem | null;
}>({
  visible: false,
  song: null,
});

const pendingCount = computed(() => countPendingOps(props.catalog.songs));
const playableSongs = computed(() =>
  filteredSongs.value.filter((s) => Boolean(s.mediaKey) && s.syncStatus !== 'pending_delete')
);

function openPlayerForSong(song: UsbSongItem) {
  if (!song.mediaKey) {
    emit('toast', '⏳ 这首歌还没上传播放源，等插上 U 盘同步上传后就能播啦');
    return;
  }
  playingSongId.value = song.id;
  playerVisible.value = true;
}

const filteredSongs = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.catalog.songs.filter((song) => {
    if (
      filterMode.value === 'pending' &&
      song.syncStatus !== 'pending_add' &&
      song.syncStatus !== 'pending_rename' &&
      song.syncStatus !== 'pending_delete'
    ) {
      return false;
    }
    if (!q) return true;
    return (
      song.title.toLowerCase().includes(q) ||
      song.fileName.toLowerCase().includes(q) ||
      (song.pendingFileName && song.pendingFileName.toLowerCase().includes(q)) ||
      song.note.toLowerCase().includes(q) ||
      song.tags.some((t) => t.toLowerCase().includes(q))
    );
  });
});

function toggleTag(list: string[], tag: string) {
  const idx = list.indexOf(tag);
  if (idx >= 0) list.splice(idx, 1);
  else if (list.length < 8) list.push(tag);
}

async function persistCatalog(nextDoc: UsbCatalogDocument, successMsg: string): Promise<boolean> {
  saving.value = true;
  try {
    const saved = await saveUsbCatalog(nextDoc, props.catalog.version);
    emit('update:catalog', saved);
    emit('toast', successMsg);
    return true;
  } catch (err) {
    if (err instanceof CatalogConflictError) {
      emit('update:catalog', err.currentCatalog);
      emit('toast', '⚠️ 曲库刚被更新过，已自动刷新，请再试一次');
      return false;
    }
    if (!(err instanceof PinCancelledError)) {
      emit('toast', `⚠️ ${err instanceof Error ? err.message : '保存失败，请稍后重试'}`);
    }
    return false;
  } finally {
    saving.value = false;
  }
}

function openAddModal() {
  addModal.value = {
    visible: true,
    title: '',
    tags: [],
    note: '',
  };
}

async function handleSubmitAdd() {
  const cleanFileName = sanitizeUsbFileName(addModal.value.title, '.mp4');
  if (!cleanFileName) {
    emit('toast', '⚠️ 请先填写歌曲名字');
    return;
  }

  const key = buildSongPathKey('', cleanFileName);
  if (
    props.catalog.songs.some(
      (s) =>
        s.syncStatus !== 'pending_delete' &&
        buildSongPathKey(s.relativeDir, s.pendingFileName || s.fileName) === key
    )
  ) {
    emit('toast', `⚠️ 歌单里已经有《${stripFileExtension(cleanFileName)}》啦`);
    return;
  }

  const now = new Date().toISOString();
  const newSong: UsbSongItem = {
    id: generateSongId(),
    title: stripFileExtension(cleanFileName),
    fileName: cleanFileName,
    relativeDir: '',
    size: 0,
    lastModified: now,
    tags: [...addModal.value.tags],
    note: addModal.value.note.trim(),
    syncStatus: 'manual_only',
    createdAt: now,
    updatedAt: now,
  };

  const ok = await persistCatalog(
    { ...props.catalog, songs: [newSong, ...props.catalog.songs] },
    `✅ 已登记歌曲《${newSong.title}》`
  );
  if (ok) addModal.value.visible = false;
}

function openEditModal(song: UsbSongItem) {
  editModal.value = {
    visible: true,
    songId: song.id,
    originalFileName: song.fileName,
    originalStatus: song.syncStatus,
    title: song.pendingFileName ? stripFileExtension(song.pendingFileName) : song.title,
    tags: [...song.tags],
    note: song.note,
  };
}

async function handleSubmitEdit() {
  const m = editModal.value;
  const target = props.catalog.songs.find((s) => s.id === m.songId);
  if (!target) return;

  const cleanTitle = m.title.trim();
  const ext = extractMediaExtension(target.fileName, '.mp4');
  const nextFileName = sanitizeUsbFileName(cleanTitle, ext);
  if (!cleanTitle || !nextFileName) {
    emit('toast', '⚠️ 歌曲名字不能为空');
    return;
  }

  const targetKey = buildSongPathKey(target.relativeDir, nextFileName);
  const conflict = props.catalog.songs.find(
    (s) =>
      s.id !== target.id &&
      s.syncStatus !== 'pending_delete' &&
      buildSongPathKey(s.relativeDir, s.pendingFileName || s.fileName) === targetKey
  );
  if (conflict) {
    emit('toast', `⚠️ 歌单里已经有同名歌曲《${stripFileExtension(nextFileName)}》`);
    return;
  }

  const now = new Date().toISOString();
  const nameChanged = nextFileName !== target.fileName;
  let nextSong: UsbSongItem = {
    ...target,
    title: stripFileExtension(nextFileName),
    tags: [...m.tags],
    note: m.note.trim(),
    updatedAt: now,
  };

  let msg = `✅ 已保存《${nextSong.title}》`;
  if (target.syncStatus === 'manual_only' || target.syncStatus === 'pending_add') {
    nextSong.fileName = nextFileName;
  } else if (nameChanged) {
    nextSong.syncStatus = 'pending_rename';
    nextSong.pendingFileName = nextFileName;
    msg = `✏️ 已记下改名为《${nextSong.title}》，下次插 U 盘同步生效`;
  } else if (target.syncStatus === 'pending_rename') {
    nextSong.syncStatus = 'synced';
    nextSong.pendingFileName = undefined;
  }

  const nextSongs = props.catalog.songs.map((s) => (s.id === target.id ? nextSong : s));
  const ok = await persistCatalog({ ...props.catalog, songs: nextSongs }, msg);
  if (ok) editModal.value.visible = false;
}

async function handleRevertPending(song: UsbSongItem) {
  const now = new Date().toISOString();
  const nextSongs = props.catalog.songs.map((s) =>
    s.id === song.id
      ? {
          ...s,
          title: stripFileExtension(s.fileName),
          syncStatus: 'synced' as const,
          pendingFileName: undefined,
          updatedAt: now,
        }
      : s
  );
  await persistCatalog({ ...props.catalog, songs: nextSongs }, `↩️ 已恢复《${stripFileExtension(song.fileName)}》`);
}

function openDeleteModal(song: UsbSongItem) {
  deleteModal.value = { visible: true, song };
}

async function handleConfirmDelete() {
  const song = deleteModal.value.song;
  if (!song) return;

  if (song.syncStatus === 'manual_only' || song.syncStatus === 'pending_add') {
    const nextSongs = props.catalog.songs.filter((s) => s.id !== song.id);
    const ok = await persistCatalog(
      { ...props.catalog, songs: nextSongs },
      `🗑️ 已删除登记歌曲《${song.title}》`
    );
    if (ok) deleteModal.value.visible = false;
    return;
  }

  const now = new Date().toISOString();
  const nextSongs = props.catalog.songs.map((s) =>
    s.id === song.id
      ? {
          ...s,
          syncStatus: 'pending_delete' as const,
          pendingFileName: undefined,
          updatedAt: now,
        }
      : s
  );
  const ok = await persistCatalog(
    { ...props.catalog, songs: nextSongs },
    `🗑️ 已标记《${song.title}》为待删除，下次插 U 盘时移除（可随时撤销）`
  );
  if (ok) deleteModal.value.visible = false;
}
</script>

<template>
  <section class="space-y-4">
    <!-- 顶部统计与快捷操作 -->
    <div class="rounded-3xl border-2 border-stone-200 bg-white p-5 shadow-md space-y-4">
      <div class="flex items-start justify-between gap-3">
        <div>
          <h2 class="text-[22px] font-black text-stone-900">
            🎵 U 盘现有 {{ catalog.songs.length }} 首歌曲
          </h2>
          <p class="mt-1 text-[16px] text-stone-600">
            <template v-if="catalog.lastSyncedAt">
              上次插盘同步：{{ formatUploadTime(catalog.lastSyncedAt) }}
            </template>
            <template v-else>
              可随时查歌、改名、标记删除（插 U 盘时统一同步）
            </template>
          </p>
        </div>
        <button
          type="button"
          @click="emit('refresh')"
          :disabled="loading"
          class="shrink-0 rounded-2xl border-2 border-stone-200 bg-stone-50 px-3.5 py-2 text-[17px] font-bold text-stone-700 hover:bg-stone-100 disabled:opacity-50"
        >
          {{ loading ? '刷新中' : '🔄 刷新' }}
        </button>
      </div>

      <!-- 搜索框 -->
      <div class="relative">
        <input
          v-model="searchQuery"
          type="text"
          placeholder="🔍 搜一搜 U 盘里有没有这首歌..."
          class="w-full rounded-2xl border-2 border-stone-300 bg-stone-50 px-4 py-3.5 pr-12 text-[19px] font-bold text-stone-900 placeholder:font-normal placeholder:text-stone-400 focus:border-rose-500 focus:bg-white focus:outline-none"
        />
        <button
          v-if="searchQuery"
          type="button"
          @click="searchQuery = ''"
          class="absolute right-3 top-1/2 -translate-y-1/2 flex h-9 w-9 items-center justify-center rounded-full bg-stone-200 text-[16px] font-bold text-stone-700"
        >
          ✕
        </button>
      </div>

      <!-- 筛选与新增按钮 -->
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex items-center gap-2">
          <button
            type="button"
            @click="filterMode = 'all'"
            :class="[
              'rounded-xl px-3.5 py-2 text-[16px] font-extrabold border-2 transition',
              filterMode === 'all'
                ? 'bg-stone-900 text-white border-stone-900'
                : 'bg-white text-stone-700 border-stone-200',
            ]"
          >
            全部 ({{ catalog.songs.length }})
          </button>
          <button
            v-if="pendingCount > 0"
            type="button"
            @click="filterMode = 'pending'"
            :class="[
              'rounded-xl px-3.5 py-2 text-[16px] font-extrabold border-2 transition',
              filterMode === 'pending'
                ? 'bg-amber-500 text-white border-amber-500'
                : 'bg-amber-50 text-amber-900 border-amber-200',
            ]"
          >
            待同步 ({{ pendingCount }})
          </button>
        </div>

        <button
          type="button"
          @click="openAddModal"
          :disabled="saving"
          class="rounded-2xl bg-rose-600 px-4 py-2.5 text-[17px] font-extrabold text-white shadow-sm hover:bg-rose-700 disabled:opacity-50"
        >
          ➕ 登记新歌
        </button>
      </div>
    </div>

    <!-- 加载中 -->
    <div
      v-if="loading && catalog.songs.length === 0"
      class="rounded-3xl border-2 border-stone-200 bg-white p-10 text-center text-[19px] font-bold text-stone-500"
    >
      ⏳ 正在读取 U 盘歌单...
    </div>

    <!-- 空状态 -->
    <div
      v-else-if="filteredSongs.length === 0"
      class="rounded-3xl border-2 border-dashed border-stone-300 bg-white p-10 text-center space-y-2"
    >
      <div class="text-4xl">🎵</div>
      <p class="text-[20px] font-extrabold text-stone-800">
        {{ searchQuery ? `没找到包含「${searchQuery}」的歌曲` : '歌单里还没有歌曲' }}
      </p>
      <p v-if="searchQuery" class="text-[17px] text-stone-500">
        说明 U 盘里还没有这首歌，可以放心切回「传新视频」上传哦！
      </p>
    </div>

    <!-- 大字歌曲卡片列表 -->
    <div v-else class="space-y-3">
      <div
        v-for="(song, idx) in filteredSongs"
        :key="song.id"
        :class="[
          'rounded-3xl border-2 p-4 sm:p-5 shadow-sm transition',
          song.syncStatus === 'pending_delete'
            ? 'border-red-200 bg-red-50/50'
            : song.syncStatus === 'pending_rename' || song.syncStatus === 'pending_add'
            ? 'border-amber-300 bg-amber-50/50'
            : 'border-stone-200 bg-white',
        ]"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="rounded-lg bg-stone-100 px-2 py-0.5 text-[14px] font-black text-stone-500">
                {{ String(idx + 1).padStart(2, '0') }}
              </span>
              <span
                v-if="song.syncStatus === 'synced'"
                class="rounded-lg bg-emerald-100 px-2 py-0.5 text-[14px] font-extrabold text-emerald-800"
              >
                ✅ 在U盘
              </span>
              <span
                v-else-if="song.syncStatus === 'pending_rename'"
                class="rounded-lg bg-amber-200 px-2 py-0.5 text-[14px] font-extrabold text-amber-950"
              >
                ✏️ 待改名
              </span>
              <span
                v-else-if="song.syncStatus === 'pending_delete'"
                class="rounded-lg bg-red-200 px-2 py-0.5 text-[14px] font-extrabold text-red-900"
              >
                🗑️ 待删除
              </span>
              <span
                v-else-if="song.syncStatus === 'pending_add'"
                class="rounded-lg bg-blue-100 px-2 py-0.5 text-[14px] font-extrabold text-blue-800"
              >
                📥 待写入U盘
              </span>
              <span
                v-else
                class="rounded-lg bg-stone-200 px-2 py-0.5 text-[14px] font-extrabold text-stone-700"
              >
                📝 已登记
              </span>
            </div>

            <h3
              :class="[
                'mt-2 text-[21px] font-black leading-snug break-all',
                song.syncStatus === 'pending_delete' ? 'line-through text-stone-400' : 'text-stone-900',
              ]"
            >
              {{ song.title }}
            </h3>

            <p
              v-if="song.syncStatus === 'pending_rename' && song.pendingFileName"
              class="mt-1 text-[15px] font-bold text-amber-800 break-all"
            >
              原文件：{{ song.fileName }} → 新名：{{ song.pendingFileName }}
            </p>

            <div class="mt-2 flex flex-wrap items-center gap-2 text-[15px] text-stone-500">
              <span v-if="song.size > 0">{{ formatFileSizeMB(song.size) }}</span>
              <span>{{ formatUploadTime(song.lastModified) }}</span>
              <span
                v-for="tag in song.tags"
                :key="tag"
                class="rounded-lg bg-rose-50 border border-rose-200 px-2 py-0.5 text-[14px] font-bold text-rose-700"
              >
                #{{ tag }}
              </span>
            </div>

            <p v-if="song.note" class="mt-1.5 text-[16px] font-medium text-stone-700">
              📝 {{ song.note }}
            </p>
          </div>
        </div>

        <!-- 大号适老化操作按钮行 -->
        <div class="mt-3.5 pt-3 border-t border-stone-100 flex flex-wrap items-center gap-2.5">
          <button
            v-if="song.mediaKey && song.syncStatus !== 'pending_delete'"
            type="button"
            @click="openPlayerForSong(song)"
            class="w-full sm:w-auto flex-1 min-h-[50px] rounded-2xl bg-emerald-600 px-4 py-2.5 text-[18px] font-black text-white shadow-sm hover:bg-emerald-700 active:scale-[0.99] transition"
          >
            ▶️ 立即播放
          </button>

          <button
            v-if="song.syncStatus === 'pending_rename' || song.syncStatus === 'pending_delete'"
            type="button"
            @click="handleRevertPending(song)"
            :disabled="saving"
            class="flex-1 min-h-[46px] rounded-2xl border-2 border-amber-400 bg-amber-100 px-3 py-2 text-[17px] font-extrabold text-amber-950"
          >
            ↩️ 撤销更改
          </button>

          <button
            v-if="song.syncStatus !== 'pending_delete'"
            type="button"
            @click="openEditModal(song)"
            :disabled="saving"
            class="flex-1 min-h-[46px] rounded-2xl border-2 border-stone-200 bg-stone-50 px-3 py-2 text-[17px] font-extrabold text-stone-800 hover:bg-stone-100"
          >
            ✏️ 改名 / 备注
          </button>

          <button
            v-if="song.syncStatus !== 'pending_delete'"
            type="button"
            @click="openDeleteModal(song)"
            :disabled="saving"
            class="min-h-[46px] rounded-2xl border-2 border-red-200 bg-red-50 px-4 py-2 text-[17px] font-extrabold text-red-700 hover:bg-red-100"
          >
            🗑️ 删除
          </button>
        </div>
      </div>
    </div>

    <!-- 弹窗：登记新歌 -->
    <Teleport to="body">
      <div
        v-if="addModal.visible"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 py-6"
      >
        <div class="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border-2 border-stone-200 space-y-4">
          <h3 class="text-[22px] font-black text-stone-900">➕ 登记一首歌曲</h3>
          <div>
            <label class="block text-[17px] font-bold text-stone-700 mb-1.5">歌曲名字</label>
            <input
              v-model="addModal.title"
              type="text"
              placeholder="例如：苹果香_背面"
              class="w-full rounded-2xl border-2 border-stone-300 px-4 py-3 text-[20px] font-bold text-stone-900 focus:border-rose-500 focus:outline-none"
            />
          </div>
          <div>
            <label class="block text-[17px] font-bold text-stone-700 mb-1.5">标签（可选）</label>
            <div class="flex flex-wrap gap-2">
              <button
                v-for="tag in QUICK_SONG_TAGS"
                :key="tag"
                type="button"
                @click="toggleTag(addModal.tags, tag)"
                :class="[
                  'rounded-xl px-3 py-1.5 text-[16px] font-bold border-2',
                  addModal.tags.includes(tag)
                    ? 'bg-rose-600 text-white border-rose-600'
                    : 'bg-stone-50 text-stone-700 border-stone-200',
                ]"
              >
                +{{ tag }}
              </button>
            </div>
          </div>
          <div>
            <label class="block text-[17px] font-bold text-stone-700 mb-1.5">备注（可选）</label>
            <input
              v-model="addModal.note"
              type="text"
              placeholder="比如：慢速版、想学的新舞"
              class="w-full rounded-2xl border-2 border-stone-300 px-4 py-3 text-[18px] text-stone-900"
            />
          </div>
          <div class="flex gap-3 pt-2">
            <button
              type="button"
              @click="addModal.visible = false"
              class="flex-1 min-h-[54px] rounded-2xl border-2 border-stone-300 bg-white text-[19px] font-bold text-stone-700"
            >
              取消
            </button>
            <button
              type="button"
              @click="handleSubmitAdd"
              :disabled="saving"
              class="flex-1 min-h-[54px] rounded-2xl bg-rose-600 text-[19px] font-extrabold text-white disabled:opacity-50"
            >
              {{ saving ? '保存中...' : '确定登记' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 弹窗：改名 / 备注 -->
    <Teleport to="body">
      <div
        v-if="editModal.visible"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 py-6"
      >
        <div class="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border-2 border-stone-200 space-y-4">
          <h3 class="text-[22px] font-black text-stone-900">✏️ 修改歌名与备注</h3>
          <div>
            <label class="block text-[17px] font-bold text-stone-700 mb-1.5">歌曲名字</label>
            <input
              v-model="editModal.title"
              type="text"
              class="w-full rounded-2xl border-2 border-stone-300 px-4 py-3 text-[20px] font-bold text-stone-900 focus:border-rose-500 focus:outline-none"
            />
            <p class="mt-1.5 text-[15px] text-amber-800">
              修改歌名后会自动记入待同步，下次插 U 盘时统一重命名。
            </p>
          </div>
          <div>
            <label class="block text-[17px] font-bold text-stone-700 mb-1.5">标签</label>
            <div class="flex flex-wrap gap-2">
              <button
                v-for="tag in QUICK_SONG_TAGS"
                :key="tag"
                type="button"
                @click="toggleTag(editModal.tags, tag)"
                :class="[
                  'rounded-xl px-3 py-1.5 text-[16px] font-bold border-2',
                  editModal.tags.includes(tag)
                    ? 'bg-rose-600 text-white border-rose-600'
                    : 'bg-stone-50 text-stone-700 border-stone-200',
                ]"
              >
                +{{ tag }}
              </button>
            </div>
          </div>
          <div>
            <label class="block text-[17px] font-bold text-stone-700 mb-1.5">备注</label>
            <input
              v-model="editModal.note"
              type="text"
              placeholder="比如：很喜欢、节奏轻快"
              class="w-full rounded-2xl border-2 border-stone-300 px-4 py-3 text-[18px] text-stone-900"
            />
          </div>
          <div class="flex gap-3 pt-2">
            <button
              type="button"
              @click="editModal.visible = false"
              class="flex-1 min-h-[54px] rounded-2xl border-2 border-stone-300 bg-white text-[19px] font-bold text-stone-700"
            >
              取消
            </button>
            <button
              type="button"
              @click="handleSubmitEdit"
              :disabled="saving"
              class="flex-1 min-h-[54px] rounded-2xl bg-rose-600 text-[19px] font-extrabold text-white disabled:opacity-50"
            >
              {{ saving ? '保存中...' : '保存修改' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 弹窗：确认标记删除 -->
    <Teleport to="body">
      <div
        v-if="deleteModal.visible && deleteModal.song"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 py-6"
      >
        <div class="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border-2 border-stone-200 text-center space-y-4">
          <div class="text-5xl">🗑️</div>
          <h3 class="text-[22px] font-black text-stone-900">
            确定删除《{{ deleteModal.song.title }}》吗？
          </h3>
          <p class="text-[18px] text-stone-600 leading-relaxed">
            {{
              deleteModal.song.syncStatus === 'manual_only' || deleteModal.song.syncStatus === 'pending_add'
                ? '这首歌还没写进 U 盘，确定直接从歌单移除吗？'
                : '会先标记为「待删除」，下次插上 U 盘同步时才真正删除，期间随时可以点撤销。'
            }}
          </p>
          <div class="flex gap-3 pt-2">
            <button
              type="button"
              @click="deleteModal.visible = false"
              class="flex-1 min-h-[54px] rounded-2xl border-2 border-stone-300 bg-white text-[19px] font-bold text-stone-700"
            >
              先留着
            </button>
            <button
              type="button"
              @click="handleConfirmDelete"
              :disabled="saving"
              class="flex-1 min-h-[54px] rounded-2xl bg-red-600 text-[19px] font-extrabold text-white disabled:opacity-50"
            >
              {{ saving ? '处理中...' : '确认删除' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
    <!-- 适老化大字在线播放弹窗 -->
    <MediaPlayerModal
      :visible="playerVisible"
      :playlist="playableSongs"
      :current-song-id="playingSongId"
      elder-mode
      @close="playerVisible = false"
      @select="(id) => (playingSongId = id)"
    />
  </section>
</template>
