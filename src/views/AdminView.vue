<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { formatFileSizeMB, formatUploadTime, type VideoItem } from '../../shared/dance';
import {
  buildSongPathKey,
  countPendingOps,
  createEmptyUsbCatalog,
  extractMediaExtension,
  generateSongId,
  sanitizeUsbFileName,
  stripFileExtension,
  type UsbCatalogDocument,
  type UsbSongItem,
} from '../../shared/usb-catalog';
import DialogModal from '../components/DialogModal.vue';
import UsbCatalogPanel from '../components/UsbCatalogPanel.vue';
import {
  CatalogConflictError,
  PinCancelledError,
  deleteVideos,
  fetchUsbCatalog,
  fetchVideoList,
  requestDownloadUrl,
  saveUsbCatalog,
  storageLimitGbRef,
  usbMediaTotalBytesRef,
} from '../utils/api';
import { promptForAccessPin } from '../utils/auth-modal';
import {
  clearStoredPin,
  currentPinRef,
  getStoredPin,
  isVideoDownloaded,
  markVideoDownloaded,
  pruneStaleDownloadedRecords,
  setStoredPin,
} from '../utils/storage';

const isVerified = ref(false);
const gatePinInput = ref('');
const verifyingGate = ref(false);
const gateError = ref('');

const videos = ref<VideoItem[]>([]);
const loading = ref(false);
const loadError = ref('');

const activeTab = ref<'videos' | 'usb'>('videos');
const usbCatalog = ref<UsbCatalogDocument>(createEmptyUsbCatalog());
const usbLoading = ref(false);
const queueingVideoKeys = ref<Set<string>>(new Set());

const usbPendingCount = computed(() => countPendingOps(usbCatalog.value.songs));
const queuedOrSyncedVideoFileKeys = computed(() => {
  const set = new Set<string>();
  for (const song of usbCatalog.value.songs) {
    if (song.syncStatus === 'pending_delete') continue;
    set.add(buildSongPathKey('', song.pendingFileName || song.fileName));
    if (song.sourceVideoKey) set.add(song.sourceVideoKey);
  }
  return set;
});

const downloadingKeys = ref<Set<string>>(new Set());
const batchDownloading = ref(false);
const batchProgressText = ref('');
const deletingKeys = ref<Set<string>>(new Set());
const batchDeleting = ref(false);

const toastMessage = ref('');
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const activeDownloadFrames: HTMLIFrameElement[] = [];

// 确认删除弹窗状态
const confirmModal = ref<{
  visible: boolean;
  title: string;
  message: string;
  confirmText: string;
  onConfirm: (() => void) | null;
}>({
  visible: false,
  title: '',
  message: '',
  confirmText: '确认删除',
  onConfirm: null,
});

const unreadVideos = computed(() => videos.value.filter((v) => !isVideoDownloaded(v)));
const downloadedVideos = computed(() => videos.value.filter((v) => isVideoDownloaded(v)));
const videosSizeBytes = computed(() => videos.value.reduce((acc, cur) => acc + cur.size, 0));
const totalSizeBytes = computed(() => videosSizeBytes.value + usbMediaTotalBytesRef.value);

const FREE_TIER_TOTAL_GB = 10.0; // Cloudflare R2 官方每月免费额度 10GB
const safetyLimitGb = computed(() => storageLimitGbRef.value || 7.0);
const totalSizeGb = computed(() => totalSizeBytes.value / (1024 * 1024 * 1024));

// 10GB 免费层剩余额度
const remainingFreeTierGb = computed(() =>
  Math.max(0, FREE_TIER_TOTAL_GB - totalSizeGb.value)
);

// 7GB 安全拦截限额剩余额度
const remainingSafetyGb = computed(() =>
  Math.max(0, safetyLimitGb.value - totalSizeGb.value)
);

// 占用 7GB 安全限额的百分比
const safetyUsagePercent = computed(() => {
  if (safetyLimitGb.value <= 0) return 0;
  return Math.min(100, Math.round((totalSizeGb.value / safetyLimitGb.value) * 100));
});

// 占用 10GB 免费总额度的百分比
const freeTierUsagePercent = computed(() => {
  return Math.min(100, Math.round((totalSizeGb.value / FREE_TIER_TOTAL_GB) * 100));
});

function showToast(msg: string) {
  toastMessage.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMessage.value = '';
  }, 3500);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 使用独立隐藏 iframe 触发带 Content-Disposition: attachment 的预签名下载链接，
 * 避免批量顺序下载（500ms 间隔）时前一个请求尚未收到响应头就被后一个顶层导航取消。
 */
function triggerBrowserDownload(downloadUrl: string) {
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.src = downloadUrl;
  document.body.appendChild(iframe);
  activeDownloadFrames.push(iframe);

  setTimeout(() => {
    iframe.remove();
    const idx = activeDownloadFrames.indexOf(iframe);
    if (idx !== -1) activeDownloadFrames.splice(idx, 1);
  }, 120_000);
}

async function loadUsbCatalog(silent = false) {
  usbLoading.value = true;
  try {
    usbCatalog.value = await fetchUsbCatalog();
  } catch (err) {
    if (!silent && !(err instanceof PinCancelledError)) {
      showToast(`⚠️ 加载 U 盘曲库失败：${err instanceof Error ? err.message : '未知错误'}`);
    }
  } finally {
    usbLoading.value = false;
  }
}

async function loadVideos() {
  loading.value = true;
  loadError.value = '';
  try {
    const [list, catalog] = await Promise.all([
      fetchVideoList(),
      fetchUsbCatalog().catch(() => usbCatalog.value),
    ]);
    videos.value = list;
    usbCatalog.value = catalog;
    pruneStaleDownloadedRecords(list);
    isVerified.value = true;
  } catch (err) {
    if (err instanceof PinCancelledError) {
      loadError.value = '需要验证访问口令才能查看管理端列表';
      isVerified.value = false;
    } else {
      loadError.value = err instanceof Error ? err.message : '加载视频列表失败';
    }
  } finally {
    loading.value = false;
  }
}

async function handleUnlockAdmin() {
  const pin = gatePinInput.value.trim();
  if (!pin) {
    gateError.value = '请输入访问口令';
    return;
  }
  verifyingGate.value = true;
  gateError.value = '';
  setStoredPin(pin);
  try {
    const [list, catalog] = await Promise.all([
      fetchVideoList(),
      fetchUsbCatalog().catch(() => createEmptyUsbCatalog()),
    ]);
    videos.value = list;
    usbCatalog.value = catalog;
    pruneStaleDownloadedRecords(list);
    isVerified.value = true;
    gatePinInput.value = '';
    showToast('✅ 身份验证通过，已进入管理端');
  } catch {
    clearStoredPin();
    isVerified.value = false;
    gateError.value = '访问口令不正确，请重新输入';
  } finally {
    verifyingGate.value = false;
  }
}

function handleLockAdmin() {
  clearStoredPin();
  isVerified.value = false;
  videos.value = [];
  usbCatalog.value = createEmptyUsbCatalog();
  gatePinInput.value = '';
  gateError.value = '';
  showToast('已退出登录并锁定管理端');
}

function isVideoInUsbOrQueue(video: VideoItem): boolean {
  if (queuedOrSyncedVideoFileKeys.value.has(video.key)) return true;
  const cleanFile = sanitizeUsbFileName(video.fileName, extractMediaExtension(video.fileName));
  return queuedOrSyncedVideoFileKeys.value.has(buildSongPathKey('', cleanFile));
}

async function handleQueueVideoForUsb(video: VideoItem) {
  if (queueingVideoKeys.value.has(video.key) || isVideoInUsbOrQueue(video)) return;
  const nextSet = new Set(queueingVideoKeys.value);
  nextSet.add(video.key);
  queueingVideoKeys.value = nextSet;

  try {
    const now = new Date().toISOString();
    const cleanFile = sanitizeUsbFileName(video.fileName, extractMediaExtension(video.fileName));
    const newSong: UsbSongItem = {
      id: generateSongId(),
      title: stripFileExtension(cleanFile),
      fileName: cleanFile,
      relativeDir: '',
      size: video.size,
      lastModified: video.uploadedAt || now,
      tags: [],
      note: '',
      syncStatus: 'pending_add',
      sourceVideoKey: video.key,
      createdAt: now,
      updatedAt: now,
    };
    const saved = await saveUsbCatalog(
      {
        ...usbCatalog.value,
        songs: [newSong, ...usbCatalog.value.songs],
      },
      usbCatalog.value.version
    );
    usbCatalog.value = saved;
    showToast(`📥 已加入「U 盘待写入」队列：${cleanFile}（切到 U 盘歌曲库同步即可写入）`);
  } catch (err) {
    if (err instanceof CatalogConflictError) {
      usbCatalog.value = err.currentCatalog;
      showToast('⚠️ U 盘曲库已刷新为最新版本，请重试');
    } else if (!(err instanceof PinCancelledError)) {
      showToast(`⚠️ ${err instanceof Error ? err.message : '加入 U 盘队列失败'}`);
    }
  } finally {
    const updated = new Set(queueingVideoKeys.value);
    updated.delete(video.key);
    queueingVideoKeys.value = updated;
  }
}

function handleVideoWrittenToUsb(videoKey: string) {
  const target = videos.value.find((v) => v.key === videoKey);
  if (target) {
    markVideoDownloaded(target);
  }
}

async function handleDownloadSingle(video: VideoItem) {
  if (downloadingKeys.value.has(video.key)) return;

  const nextSet = new Set(downloadingKeys.value);
  nextSet.add(video.key);
  downloadingKeys.value = nextSet;

  try {
    const res = await requestDownloadUrl(video.key);
    triggerBrowserDownload(res.downloadUrl);
    markVideoDownloaded(video);
    showToast(`已开始下载：${res.fileName}`);
  } catch (err) {
    if (!(err instanceof PinCancelledError)) {
      const msg = err instanceof Error ? err.message : '获取下载链接失败';
      showToast(`⚠️ ${msg}`);
    }
  } finally {
    const updated = new Set(downloadingKeys.value);
    updated.delete(video.key);
    downloadingKeys.value = updated;
  }
}

/**
 * 一键下载全部未读：顺序触发所有未标记“已下载”视频的浏览器下载任务（间隔 500ms 防止浏览器拦截）
 */
async function handleBatchDownloadUnread() {
  const targets = [...unreadVideos.value];
  if (targets.length === 0 || batchDownloading.value) return;

  batchDownloading.value = true;
  let successCount = 0;

  try {
    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i];
      batchProgressText.value = `正在下载 (${i + 1}/${targets.length})...`;

      const res = await requestDownloadUrl(item.key);
      triggerBrowserDownload(res.downloadUrl);
      markVideoDownloaded(item);
      successCount += 1;

      if (i < targets.length - 1) {
        await sleep(500);
      }
    }
    showToast(`已顺序触发 ${successCount} 个视频下载（若浏览器提示允许下载多个文件，请点允许）`);
  } catch (err) {
    if (!(err instanceof PinCancelledError)) {
      const msg = err instanceof Error ? err.message : '批量下载中断';
      showToast(`⚠️ ${msg}`);
    }
  } finally {
    batchDownloading.value = false;
    batchProgressText.value = '';
  }
}

function askDeleteSingle(video: VideoItem) {
  const downloaded = isVideoDownloaded(video);
  confirmModal.value = {
    visible: true,
    title: downloaded ? '删除已下载视频' : '该视频尚未下载！',
    message: downloaded
      ? `确定要从云端永久删除「${video.fileName}」吗？`
      : `「${video.fileName}」还未标记为已下载，确定要直接从云端永久删除吗？`,
    confirmText: '确认删除',
    onConfirm: () => executeDeleteKeys([video.key], false),
  };
}

function askClearAllDownloaded() {
  const targets = downloadedVideos.value;
  if (targets.length === 0) return;

  confirmModal.value = {
    visible: true,
    title: '清空所有已下载视频',
    message: `确定从云端物理删除全部 ${targets.length} 个已下载视频吗？删除前请确认文件已拷入 U 盘。`,
    confirmText: `确认清空 (${targets.length} 个)`,
    onConfirm: () => executeDeleteKeys(targets.map((v) => v.key), true),
  };
}

function handleConfirmModalAction() {
  const action = confirmModal.value.onConfirm;
  confirmModal.value.visible = false;
  confirmModal.value.onConfirm = null;
  if (action) action();
}

async function executeDeleteKeys(keys: string[], isBatch: boolean) {
  if (keys.length === 0) return;

  if (isBatch) {
    batchDeleting.value = true;
  } else {
    const next = new Set(deletingKeys.value);
    keys.forEach((k) => next.add(k));
    deletingKeys.value = next;
  }

  try {
    const res = await deleteVideos(keys);
    const removedSet = new Set(keys);
    videos.value = videos.value.filter((v) => !removedSet.has(v.key));
    pruneStaleDownloadedRecords(videos.value);
    showToast(`🗑️ 已从 R2 云端物理删除 ${res.deletedCount} 个视频`);
  } catch (err) {
    if (!(err instanceof PinCancelledError)) {
      const msg = err instanceof Error ? err.message : '删除失败';
      showToast(`⚠️ ${msg}`);
    }
  } finally {
    if (isBatch) {
      batchDeleting.value = false;
    } else {
      const next = new Set(deletingKeys.value);
      keys.forEach((k) => next.delete(k));
      deletingKeys.value = next;
    }
  }
}

async function handleChangePin() {
  const updated = await promptForAccessPin('');
  if (updated) {
    await loadVideos();
  }
}

async function copyMomUploadLink() {
  const pin = currentPinRef.value;
  const link = pin
    ? `${window.location.origin}/?pin=${encodeURIComponent(pin)}`
    : `${window.location.origin}/`;

  try {
    await navigator.clipboard.writeText(link);
    showToast('✅ 已复制快捷上传链接，可直接粘贴发送给上传用户！');
  } catch {
    showToast(`上传链接：${link}`);
  }
}

onMounted(() => {
  const existing = getStoredPin();
  if (existing) {
    loadVideos();
  } else {
    isVerified.value = false;
  }
});

onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer);
  while (activeDownloadFrames.length > 0) {
    const frame = activeDownloadFrames.pop();
    frame?.remove();
  }
});
</script>

<template>
  <div>
    <!-- 1. 未通过验证时的专属管理端锁屏门禁 -->
    <div
      v-if="!isVerified"
      class="min-h-screen flex items-center justify-center bg-slate-100 px-4 py-12"
    >
      <div class="w-full max-w-md rounded-3xl bg-white p-7 sm:p-9 shadow-2xl border border-slate-200">
        <div class="flex items-center gap-3.5 mb-5">
          <span
            class="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-900 text-3xl shadow-sm text-white"
          >
            🔒
          </span>
          <div>
            <h2 class="text-xl sm:text-2xl font-black text-slate-900">
              管理端身份验证
            </h2>
            <p class="text-xs sm:text-sm text-slate-500 mt-0.5">
              管理后台受口令保护，未经授权无权访问
            </p>
          </div>
        </div>

        <p class="text-sm text-slate-600 mb-5 leading-relaxed">
          请输入 Cloudflare 环境变量中配置的访问口令（ACCESS_PIN），验证成功后方可查看视频列表与执行下载管理。
        </p>

        <form @submit.prevent="handleUnlockAdmin" class="space-y-4">
          <div>
            <input
              v-model="gatePinInput"
              type="password"
              autocomplete="off"
              placeholder="请输入管理访问口令"
              class="w-full rounded-xl border-2 border-slate-300 bg-slate-50 px-4 py-3.5 text-base font-bold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none focus:ring-4 focus:ring-slate-200 transition"
            />
            <p
              v-if="gateError"
              class="mt-2.5 rounded-xl bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs sm:text-sm font-bold text-red-700"
            >
              ⚠️ {{ gateError }}
            </p>
          </div>

          <button
            type="submit"
            :disabled="verifyingGate"
            class="w-full rounded-xl bg-slate-900 px-4 py-3.5 text-base font-extrabold text-white shadow-md hover:bg-slate-800 active:scale-[0.99] disabled:opacity-50 transition"
          >
            {{ verifyingGate ? '验证中...' : '解锁并进入管理端' }}
          </button>
        </form>

        <div class="mt-6 pt-5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
          <RouterLink to="/" class="hover:text-slate-900 font-semibold transition flex items-center gap-1">
            <span>←</span>
            <span>返回视频上传页</span>
          </RouterLink>
          <span class="text-slate-400">广场舞中转站 · 安全门禁</span>
        </div>
      </div>
    </div>

    <!-- 2. 验证通过后展示完整管理面板 -->
    <div v-else class="min-h-screen bg-slate-50 text-slate-900 pb-16">
      <!-- 顶部管理栏 -->
      <header class="border-b border-slate-200 bg-white shadow-sm">
        <div class="mx-auto max-w-5xl px-4 sm:px-6 py-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <div class="flex items-center gap-2.5">
              <span class="text-2xl">📼</span>
              <h1 class="text-xl sm:text-2xl font-extrabold text-slate-900">
                广场舞视频中转站 · 视频管理与下载
              </h1>
            </div>
            <p class="mt-1 text-sm text-slate-500">
              下载落地自动保留原中文名称，方便保存与拷贝；云端文件 14 天到期自动清理
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2.5">
            <span class="inline-flex items-center gap-1.5 rounded-xl bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 text-xs font-bold text-emerald-800">
              <span class="h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
              <span>已授权</span>
            </span>
            <button
              type="button"
              @click="copyMomUploadLink"
              class="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-sm font-semibold text-rose-700 hover:bg-rose-100 transition"
            >
              <span>📋</span>
              <span>复制快捷上传链接</span>
            </button>
            <RouterLink
              to="/"
              class="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
            >
              <span>📱</span>
              <span>视频上传页</span>
            </RouterLink>
            <button
              type="button"
              @click="handleChangePin"
              class="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
            >
              <span>🔑</span>
              <span>重设口令</span>
            </button>
            <button
              type="button"
              @click="loadVideos"
              :disabled="loading"
              class="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition"
            >
              <span :class="loading ? 'animate-spin' : ''">🔄</span>
              <span>刷新</span>
            </button>
            <button
              type="button"
              @click="handleLockAdmin"
              class="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100 transition"
              title="退出登录并锁定管理端"
            >
              <span>🔒</span>
              <span>退出锁定</span>
            </button>
          </div>
        </div>
      </header>

    <main class="mx-auto max-w-5xl px-4 sm:px-6 pt-6 space-y-6">
      <!-- 顶部浮动通知提示 -->
      <div
        v-if="toastMessage"
        class="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900 shadow-sm flex items-center justify-between"
      >
        <span>{{ toastMessage }}</span>
        <button
          type="button"
          @click="toastMessage = ''"
          class="ml-3 text-emerald-700 hover:text-emerald-950 font-bold"
        >
          ✕
        </button>
      </div>

      <!-- 主模块切换 Tab：待拷云端视频 vs U 盘歌曲库 -->
      <nav class="grid grid-cols-2 gap-2.5 rounded-2xl border border-slate-200 bg-white p-1.5 shadow-sm">
        <button
          type="button"
          @click="activeTab = 'videos'"
          :class="[
            'flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm sm:text-base font-extrabold transition',
            activeTab === 'videos'
              ? 'bg-slate-900 text-white shadow-sm'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
          ]"
        >
          <span>📼</span>
          <span>待拷云端视频</span>
          <span
            :class="[
              'rounded-full px-2 py-0.5 text-xs font-extrabold',
              activeTab === 'videos'
                ? 'bg-white/20 text-white'
                : 'bg-blue-100 text-blue-800',
            ]"
          >
            {{ unreadVideos.length }}/{{ videos.length }}
          </span>
        </button>

        <button
          type="button"
          @click="activeTab = 'usb'"
          :class="[
            'flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm sm:text-base font-extrabold transition',
            activeTab === 'usb'
              ? 'bg-slate-900 text-white shadow-sm'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900',
          ]"
        >
          <span>🎵</span>
          <span>U 盘歌曲库</span>
          <span
            :class="[
              'rounded-full px-2 py-0.5 text-xs font-extrabold',
              activeTab === 'usb'
                ? 'bg-white/20 text-white'
                : 'bg-emerald-100 text-emerald-800',
            ]"
          >
            {{ usbCatalog.songs.length }} 首
          </span>
          <span
            v-if="usbPendingCount > 0"
            class="rounded-full bg-amber-400 px-2 py-0.5 text-[11px] font-black text-amber-950"
          >
            待同步 {{ usbPendingCount }}
          </span>
        </button>
      </nav>

      <!-- Tab 2：U 盘歌曲库增删改查与双向同步面板 -->
      <UsbCatalogPanel
        v-if="activeTab === 'usb'"
        :catalog="usbCatalog"
        :cloud-videos="videos"
        :loading="usbLoading"
        @update:catalog="(next) => (usbCatalog = next)"
        @refresh="loadUsbCatalog(false)"
        @toast="showToast"
        @video-written-to-usb="handleVideoWrittenToUsb"
      />

      <!-- Tab 1：原有 Cloudflare R2 待拷云端视频管理 -->
      <template v-else>
      <!-- Cloudflare R2 存储额度与 7G 安全拦截监控面板 -->
      <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-100 pb-3">
          <div class="flex items-center gap-2.5">
            <span class="text-xl">☁️</span>
            <div>
              <h2 class="text-base font-extrabold text-slate-900">
                Cloudflare R2 存储额度监控
              </h2>
              <p class="text-xs text-slate-500">
                代码内置 7G 硬配额拦截器，永远预留 3G 安全缓冲，彻底杜绝扣费
              </p>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span class="inline-flex items-center rounded-lg bg-emerald-100 px-2.5 py-1 text-xs font-bold text-emerald-800">
              🛡️ 7G 自动拒收保护生效中
            </span>
          </div>
        </div>

        <!-- 3 个核心容量指标卡片 -->
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <!-- 卡片 1：当前占用 -->
          <div class="rounded-xl border border-slate-100 bg-slate-50 p-4">
            <div class="text-xs font-medium text-slate-500 mb-1">当前云端总占用</div>
            <div class="flex items-baseline gap-1.5">
              <span class="text-2xl font-black text-slate-900 tabular-nums">
                {{ totalSizeGb < 0.01 && totalSizeBytes > 0 ? '< 0.01' : totalSizeGb.toFixed(2) }}
              </span>
              <span class="text-sm font-bold text-slate-600">GB</span>
              <span class="text-xs text-slate-400">({{ formatFileSizeMB(totalSizeBytes) }})</span>
            </div>
            <div class="mt-1.5 text-xs text-slate-500">
              待拷视频 {{ videos.length }} 个 ({{ formatFileSizeMB(videosSizeBytes) }})
              <template v-if="usbMediaTotalBytesRef > 0">
                + U盘曲库 {{ formatFileSizeMB(usbMediaTotalBytesRef) }}
              </template>
            </div>
          </div>

          <!-- 卡片 2：7G 安全限额剩余 -->
          <div class="rounded-xl border border-blue-200/70 bg-blue-50/70 p-4">
            <div class="text-xs font-bold text-blue-800 mb-1 flex items-center justify-between">
              <span>7G 安全限额剩余</span>
              <span class="rounded bg-blue-200/80 px-1.5 py-0.5 text-[10px] font-extrabold text-blue-900">
                硬配额拦截
              </span>
            </div>
            <div class="flex items-baseline gap-1.5">
              <span class="text-2xl font-black text-blue-900 tabular-nums">
                {{ remainingSafetyGb.toFixed(2) }}
              </span>
              <span class="text-sm font-bold text-blue-800">GB</span>
              <span class="text-xs text-blue-600 font-semibold">可用</span>
            </div>
            <div class="mt-1.5 text-xs text-blue-700">
              已用 {{ safetyUsagePercent }}%（超 7G 自动拦截新视频上传）
            </div>
          </div>

          <!-- 卡片 3：10G 免费额度剩余 -->
          <div class="rounded-xl border border-emerald-200/70 bg-emerald-50/70 p-4">
            <div class="text-xs font-bold text-emerald-800 mb-1 flex items-center justify-between">
              <span>10G 免费额度剩余</span>
              <span class="rounded bg-emerald-200/80 px-1.5 py-0.5 text-[10px] font-extrabold text-emerald-900">
                Cloudflare 免费层
              </span>
            </div>
            <div class="flex items-baseline gap-1.5">
              <span class="text-2xl font-black text-emerald-900 tabular-nums">
                {{ remainingFreeTierGb.toFixed(2) }}
              </span>
              <span class="text-sm font-bold text-emerald-800">GB</span>
              <span class="text-xs text-emerald-600 font-semibold">剩余</span>
            </div>
            <div class="mt-1.5 text-xs text-emerald-700">
              距离扣费门槛还有 {{ remainingFreeTierGb.toFixed(2) }} GB 缓冲区
            </div>
          </div>
        </div>

        <!-- 进度条可视化 -->
        <div class="pt-1">
          <div class="flex items-center justify-between text-xs text-slate-500 mb-1.5 font-medium">
            <span>
              已用存储：{{ totalSizeGb.toFixed(2) }} GB / 10.00 GB 官方免费额度
            </span>
            <span class="text-slate-600">
              官方免费额度占用 {{ freeTierUsagePercent }}%
            </span>
          </div>

          <!-- 可视化进度槽 -->
          <div class="relative h-3 w-full rounded-full bg-slate-100 overflow-hidden border border-slate-200">
            <!-- 7G 硬拦截标记线 -->
            <div
              class="absolute top-0 bottom-0 w-0.5 bg-amber-500 z-10"
              style="left: 70%;"
              title="7GB 自动拒收拦截线"
            ></div>
            <!-- 当前已用进度条 -->
            <div
              class="h-full rounded-full transition-all duration-300"
              :class="[
                safetyUsagePercent >= 90
                  ? 'bg-red-500'
                  : safetyUsagePercent >= 70
                  ? 'bg-amber-500'
                  : 'bg-emerald-500',
              ]"
              :style="{ width: `${Math.min(100, Math.max(totalSizeBytes > 0 ? 1 : 0, freeTierUsagePercent))}%` }"
            ></div>
          </div>

          <div class="flex items-center justify-between text-[11px] text-slate-400 mt-1.5">
            <span>0 GB</span>
            <span class="text-amber-700 font-bold">▲ 7 GB 自动拦截线（预留 3GB 缓冲）</span>
            <span class="text-slate-600 font-semibold">10 GB 扣费门槛</span>
          </div>
        </div>
      </section>

      <!-- 统计与批量操作工具栏 -->
      <section class="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-sm">
        <div class="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <!-- 概览统计 -->
          <div class="flex flex-wrap items-center gap-3 sm:gap-5 text-sm">
            <div class="flex items-center gap-2 rounded-xl bg-blue-50 px-3.5 py-2 text-blue-900">
              <span class="h-2.5 w-2.5 rounded-full bg-blue-600"></span>
              <span>待下载未读：</span>
              <strong class="text-base font-extrabold">{{ unreadVideos.length }}</strong>
              <span>个</span>
            </div>

            <div class="flex items-center gap-2 rounded-xl bg-slate-100 px-3.5 py-2 text-slate-700">
              <span>✅ 已下载：</span>
              <strong class="text-base font-extrabold">{{ downloadedVideos.length }}</strong>
              <span>个</span>
            </div>

            <div class="text-slate-500">
              共 {{ videos.length }} 个视频（占用 {{ formatFileSizeMB(totalSizeBytes) }}）
            </div>
          </div>

          <!-- 批量操作按钮 -->
          <div class="flex flex-wrap items-center gap-3">
            <button
              type="button"
              @click="handleBatchDownloadUnread"
              :disabled="unreadVideos.length === 0 || batchDownloading || loading"
              class="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 transition"
            >
              <span>⬇️</span>
              <span>
                {{
                  batchDownloading
                    ? batchProgressText
                    : `一键下载全部未读 (${unreadVideos.length})`
                }}
              </span>
            </button>

            <button
              type="button"
              @click="askClearAllDownloaded"
              :disabled="downloadedVideos.length === 0 || batchDeleting || loading"
              class="inline-flex items-center justify-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-bold text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400 transition"
            >
              <span>🗑️</span>
              <span>
                {{
                  batchDeleting
                    ? '正在清理...'
                    : `清空所有已下载视频 (${downloadedVideos.length})`
                }}
              </span>
            </button>
          </div>
        </div>
      </section>

      <!-- 错误提示 -->
      <section
        v-if="loadError"
        class="rounded-2xl border border-red-200 bg-red-50 p-6 text-center space-y-3"
      >
        <p class="text-base font-bold text-red-800">⚠️ {{ loadError }}</p>
        <div class="flex justify-center gap-3">
          <button
            type="button"
            @click="loadVideos"
            class="rounded-xl bg-red-600 px-4 py-2 text-sm font-bold text-white hover:bg-red-700"
          >
            重新加载
          </button>
          <button
            type="button"
            @click="handleChangePin"
            class="rounded-xl border border-red-300 bg-white px-4 py-2 text-sm font-bold text-red-700 hover:bg-red-50"
          >
            输入访问口令
          </button>
        </div>
      </section>

      <!-- 加载骨架 -->
      <section
        v-else-if="loading && videos.length === 0"
        class="rounded-2xl border border-slate-200 bg-white p-12 text-center text-slate-500"
      >
        <div class="inline-block text-3xl animate-spin mb-3">⏳</div>
        <p class="text-base font-medium">正在拉取 R2 云端待拷贝视频列表...</p>
      </section>

      <!-- 空列表状态 -->
      <section
        v-else-if="videos.length === 0"
        class="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center"
      >
        <div class="text-5xl mb-3">📭</div>
        <h2 class="text-lg font-bold text-slate-800">当前没有待拷贝的广场舞视频</h2>
        <p class="mt-1 text-sm text-slate-500">
          上传新视频后会自动出现在这里，也可以点击上方“复制快捷上传链接”分享使用。
        </p>
      </section>

      <!-- 视频列表（按上传时间倒序排列） -->
      <section
        v-else
        class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
      >
        <div class="divide-y divide-slate-200">
          <div
            v-for="video in videos"
            :key="video.key"
            :class="[
              'flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 px-5 py-4 transition-colors',
              isVideoDownloaded(video)
                ? 'bg-slate-50/90 text-slate-400'
                : 'bg-white hover:bg-blue-50/30',
            ]"
          >
            <!-- 左侧：文件名 + 状态标签 + 体积 & 上传时间 -->
            <div class="min-w-0 flex-1 space-y-1.5">
              <div class="flex flex-wrap items-center gap-2.5">
                <span
                  v-if="isVideoDownloaded(video)"
                  class="inline-flex shrink-0 items-center rounded-lg bg-emerald-100/80 px-2.5 py-0.5 text-xs font-bold text-emerald-800"
                >
                  ✅ 已下载
                </span>
                <span
                  v-else
                  class="inline-flex shrink-0 items-center rounded-lg bg-blue-100 px-2.5 py-0.5 text-xs font-bold text-blue-800"
                >
                  ● 待拷U盘
                </span>

                <h3
                  :class="[
                    'text-base sm:text-lg font-bold break-all',
                    isVideoDownloaded(video) ? 'text-slate-500' : 'text-slate-900',
                  ]"
                >
                  {{ video.fileName }}
                </h3>
              </div>

              <div class="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
                <span class="tabular-nums font-medium">
                  📦 {{ formatFileSizeMB(video.size) }}
                </span>
                <span class="tabular-nums" :title="video.uploadedAt">
                  🕒 {{ formatUploadTime(video.uploadedAt) }}
                </span>
              </div>
            </div>

            <!-- 右侧：下载视频、加入 U 盘队列 & 单个删除 -->
            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <button
                type="button"
                @click="handleQueueVideoForUsb(video)"
                :disabled="queueingVideoKeys.has(video.key) || isVideoInUsbOrQueue(video)"
                :class="[
                  'inline-flex items-center justify-center gap-1 rounded-xl px-3 py-2.5 text-xs sm:text-sm font-bold transition',
                  isVideoInUsbOrQueue(video)
                    ? 'border border-emerald-200 bg-emerald-50 text-emerald-700 cursor-default'
                    : 'border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-50',
                ]"
                :title="isVideoInUsbOrQueue(video) ? '已在 U 盘曲库或待写入队列中' : '加入 U 盘待写入队列，下次插盘同步自动写入'"
              >
                <span>{{ isVideoInUsbOrQueue(video) ? '✓ 已在U盘队列' : '💾 加入U盘' }}</span>
              </button>

              <button
                type="button"
                @click="handleDownloadSingle(video)"
                :disabled="downloadingKeys.has(video.key)"
                :class="[
                  'inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold transition shadow-sm disabled:opacity-50',
                  isVideoDownloaded(video)
                    ? 'border border-slate-300 bg-white text-slate-600 hover:bg-slate-100'
                    : 'bg-emerald-600 text-white hover:bg-emerald-700',
                ]"
              >
                <span>⬇️</span>
                <span>
                  {{
                    downloadingKeys.has(video.key)
                      ? '准备中...'
                      : '下载视频'
                  }}
                </span>
              </button>

              <button
                type="button"
                @click="askDeleteSingle(video)"
                :disabled="deletingKeys.has(video.key)"
                class="inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-semibold text-red-600 hover:border-red-200 hover:bg-red-50 disabled:opacity-50 transition"
              >
                {{ deletingKeys.has(video.key) ? '删除中...' : '删除' }}
              </button>
            </div>
          </div>
        </div>
      </section>
      </template>
    </main>

    <!-- 删除确认弹窗 -->
    <DialogModal
      :visible="confirmModal.visible"
      :title="confirmModal.title"
      :message="confirmModal.message"
      icon="🗑️"
      :confirm-text="confirmModal.confirmText"
      cancel-text="取消"
      :show-cancel="true"
      :danger="true"
      @confirm="handleConfirmModalAction"
      @cancel="confirmModal.visible = false"
    />
    </div>
  </div>
</template>
