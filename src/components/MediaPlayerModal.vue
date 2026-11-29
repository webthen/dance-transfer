<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatFileSizeMB } from '../../shared/dance';
import { isAudioFileName, type UsbSongItem } from '../../shared/usb-catalog';
import { buildUsbMediaStreamUrl } from '../utils/api';

const props = defineProps<{
  visible: boolean;
  playlist: UsbSongItem[];
  currentSongId: string;
  elderMode?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'select', songId: string): void;
}>();

const autoPlayNext = ref(true);
const mediaError = ref('');
const reloadNonce = ref(0);

const currentIndex = computed(() =>
  props.playlist.findIndex((s) => s.id === props.currentSongId)
);

const currentSong = computed<UsbSongItem | null>(() => {
  if (currentIndex.value >= 0) return props.playlist[currentIndex.value];
  return props.playlist[0] || null;
});

const isAudioOnly = computed(() => {
  const song = currentSong.value;
  if (!song) return false;
  if (song.mediaContentType?.startsWith('audio/')) return true;
  return isAudioFileName(song.fileName);
});

const streamUrl = computed(() => {
  const song = currentSong.value;
  if (!song?.mediaKey) return '';
  const base = buildUsbMediaStreamUrl(song.mediaKey);
  return reloadNonce.value > 0 ? `${base}&_r=${reloadNonce.value}` : base;
});

const hasPrev = computed(() => props.playlist.length > 1);
const hasNext = computed(() => props.playlist.length > 1);

watch(
  () => [props.visible, props.currentSongId],
  () => {
    mediaError.value = '';
  }
);

function handlePrev() {
  if (props.playlist.length <= 1) return;
  const nextIdx = (currentIndex.value - 1 + props.playlist.length) % props.playlist.length;
  emit('select', props.playlist[nextIdx].id);
}

function handleNext() {
  if (props.playlist.length <= 1) return;
  const nextIdx = (currentIndex.value + 1) % props.playlist.length;
  emit('select', props.playlist[nextIdx].id);
}

function handleMediaEnded() {
  if (autoPlayNext.value && props.playlist.length > 1) {
    handleNext();
  }
}

function handleMediaError() {
  mediaError.value = '播放加载遇到问题，可能是网络波动或音频格式暂不支持，请点击重试。';
}

function handleRetry() {
  mediaError.value = '';
  reloadNonce.value += 1;
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible && currentSong"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-3 sm:px-6 py-4"
      @click.self="emit('close')"
    >
      <div
        class="w-full max-w-2xl rounded-3xl bg-slate-950 text-white shadow-2xl border border-slate-800 overflow-hidden"
      >
        <!-- 顶部标题栏 -->
        <div class="px-5 py-4 border-b border-slate-800 flex items-start justify-between gap-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2 text-xs text-emerald-400 font-bold">
              <span>🎵 正在播放</span>
              <span>({{ currentIndex + 1 }}/{{ playlist.length }})</span>
              <span v-if="currentSong.size > 0" class="text-slate-400">
                · {{ formatFileSizeMB(currentSong.size) }}
              </span>
            </div>
            <h3
              :class="[
                'mt-1 font-black text-white break-all leading-snug',
                elderMode ? 'text-[22px]' : 'text-lg sm:text-xl',
              ]"
            >
              {{ currentSong.title }}
            </h3>
            <div v-if="currentSong.tags.length > 0 || currentSong.note" class="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span
                v-for="tag in currentSong.tags"
                :key="tag"
                class="rounded-md bg-rose-500/20 border border-rose-400/30 px-2 py-0.5 text-xs font-bold text-rose-200"
              >
                #{{ tag }}
              </span>
              <span v-if="currentSong.note" class="text-xs text-slate-300">
                📝 {{ currentSong.note }}
              </span>
            </div>
          </div>

          <button
            type="button"
            @click="emit('close')"
            class="shrink-0 flex h-10 w-10 items-center justify-center rounded-full bg-slate-800 text-slate-200 hover:bg-slate-700 font-bold text-lg"
            aria-label="关闭播放器"
          >
            ✕
          </button>
        </div>

        <!-- 视频 / 音频播放区 -->
        <div class="bg-black flex items-center justify-center min-h-[220px] sm:min-h-[340px] relative">
          <div v-if="mediaError" class="p-6 text-center space-y-3">
            <div class="text-4xl">📡</div>
            <p class="text-sm sm:text-base font-bold text-amber-300">{{ mediaError }}</p>
            <button
              type="button"
              @click="handleRetry"
              class="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-extrabold text-white hover:bg-emerald-500"
            >
              🔄 重新加载播放
            </button>
          </div>

          <audio
            v-else-if="isAudioOnly"
            :key="`${currentSong.id}-${reloadNonce}`"
            :src="streamUrl"
            controls
            autoplay
            preload="metadata"
            class="w-[90%] my-12"
            @ended="handleMediaEnded"
            @error="handleMediaError"
          />

          <video
            v-else
            :key="`${currentSong.id}-${reloadNonce}`"
            :src="streamUrl"
            controls
            autoplay
            playsinline
            webkit-playsinline
            preload="metadata"
            class="w-full max-h-[60vh] bg-black"
            @ended="handleMediaEnded"
            @error="handleMediaError"
          />
        </div>

        <!-- 底部切歌与连播控制栏 -->
        <div class="px-5 py-4 bg-slate-900 border-t border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <label class="inline-flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-300 cursor-pointer select-none">
            <input v-model="autoPlayNext" type="checkbox" class="h-4 w-4 rounded accent-emerald-500" />
            <span>播完自动下一首</span>
          </label>

          <div class="flex items-center gap-2.5">
            <button
              type="button"
              @click="handlePrev"
              :disabled="!hasPrev"
              :class="[
                'rounded-2xl bg-slate-800 border border-slate-700 font-extrabold text-white hover:bg-slate-700 disabled:opacity-40 transition',
                elderMode ? 'px-4 py-3 text-[18px]' : 'px-4 py-2 text-sm',
              ]"
            >
              ⏮ 上一首
            </button>
            <button
              type="button"
              @click="handleNext"
              :disabled="!hasNext"
              :class="[
                'rounded-2xl bg-emerald-600 font-extrabold text-white hover:bg-emerald-500 disabled:opacity-40 transition',
                elderMode ? 'px-4 py-3 text-[18px]' : 'px-4 py-2 text-sm',
              ]"
            >
              下一首 ⏭
            </button>
            <button
              type="button"
              @click="emit('close')"
              :class="[
                'rounded-2xl bg-slate-700 font-extrabold text-slate-100 hover:bg-slate-600 transition',
                elderMode ? 'px-4 py-3 text-[18px]' : 'px-4 py-2 text-sm',
              ]"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
