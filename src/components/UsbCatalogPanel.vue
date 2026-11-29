<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { formatFileSizeMB, formatUploadTime, type VideoItem } from '../../shared/dance';
import {
  QUICK_SONG_TAGS,
  applySyncExecutionToCatalog,
  buildSongPathKey,
  computeUsbSyncPlan,
  countPendingOps,
  extractMediaExtension,
  generateSongId,
  guessMediaContentType,
  sanitizeUsbFileName,
  stripFileExtension,
  type ScannedUsbFile,
  type UsbCatalogDocument,
  type UsbFingerprint,
  type UsbSongItem,
  type UsbSyncPlan,
} from '../../shared/usb-catalog';
import MediaPlayerModal from './MediaPlayerModal.vue';
import {
  CatalogConflictError,
  PinCancelledError,
  applyLocalUsbSync,
  deleteUsbMediaObjects,
  fetchLocalUsbStatus,
  requestDownloadUrl,
  requestUsbMediaUploadUrl,
  saveUsbCatalog,
  scanLocalUsb,
  uploadVideoDirectToR2,
} from '../utils/api';
import {
  deleteFileInDirectory,
  ensureReadWritePermission,
  isFileSystemAccessSupported,
  loadLastDirectoryHandle,
  pickUsbDirectory,
  readUsbFingerprintFromHandle,
  renameFileInDirectory,
  scanBrowserFileList,
  scanDirectoryHandle,
  writeUrlFileToDirectory,
  writeUsbFingerprintToHandle,
  type DirectoryHandleLike,
} from '../utils/usb-fs';

const props = defineProps<{
  catalog: UsbCatalogDocument;
  cloudVideos: VideoItem[];
  loading: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:catalog', next: UsbCatalogDocument): void;
  (e: 'refresh'): void;
  (e: 'toast', message: string): void;
  (e: 'video-written-to-usb', videoKey: string): void;
}>();

type ConnectionMode = 'offline' | 'browser-fs' | 'local-usb';

const connectionMode = ref<ConnectionMode>('offline');
const connectedLabel = ref('');
const browserDirHandle = ref<DirectoryHandleLike | null>(null);
const hasSavedBrowserHandle = ref(false);
const browserFsSupported = isFileSystemAccessSupported();

// 本地开发直连 U 盘能力（自动探测 /api/local-usb/status）
const localUsbBridgeAvailable = ref(false);
const localUsbDirInput = ref('E:\\');
const localUsbDefaultExists = ref(false);

const saving = ref(false);
const scanning = ref(false);
const syncExecuting = ref(false);
const syncProgressText = ref('');

// 筛选与排序
const searchQuery = ref('');
const statusFilter = ref<'all' | 'synced' | 'pending' | 'manual_only'>('all');
const sortBy = ref<'modified' | 'title' | 'size'>('modified');

const fallbackFileInputRef = ref<HTMLInputElement | null>(null);
const singleMediaUploadInputRef = ref<HTMLInputElement | null>(null);
const uploadingMediaSongId = ref('');
const uploadingMediaPercent = ref(0);

// 播放器状态
const playerVisible = ref(false);
const playingSongId = ref('');

// 新增歌曲弹窗
const addModal = ref({
  visible: false,
  mode: 'manual' as 'manual' | 'cloud',
  title: '',
  fileExt: '.mp4',
  selectedVideoKey: '',
  tags: [] as string[],
  customTag: '',
  note: '',
});

// 编辑/改名弹窗
const editModal = ref({
  visible: false,
  songId: '',
  originalFileName: '',
  originalStatus: 'synced' as UsbSongItem['syncStatus'],
  title: '',
  targetFileName: '',
  tags: [] as string[],
  customTag: '',
  note: '',
  applyImmediatelyIfOnline: true,
});

// 删除确认弹窗
const deleteModal = ref<{
  visible: boolean;
  song: UsbSongItem | null;
  action: 'physical_now' | 'queue_delete' | 'record_only';
}>({
  visible: false,
  song: null,
  action: 'queue_delete',
});

// 同步预览 Diff 弹窗
const syncModal = ref<{
  visible: boolean;
  sourceMode: 'browser-fs' | 'local-usb' | 'file-import';
  sourceLabel: string;
  scannedFiles: ScannedUsbFile[];
  fingerprint: UsbFingerprint | null;
  fingerprintMismatch: boolean;
  allowMismatchOverride: boolean;
  plan: UsbSyncPlan | null;
  execPushDeletes: boolean;
  execPushRenames: boolean;
  execPushAdds: boolean;
  acceptPullAdded: boolean;
  acceptPullRemoved: boolean;
  acceptAutoRenamed: boolean;
}>({
  visible: false,
  sourceMode: 'file-import',
  sourceLabel: '',
  scannedFiles: [],
  fingerprint: null,
  fingerprintMismatch: false,
  allowMismatchOverride: false,
  plan: null,
  execPushDeletes: true,
  execPushRenames: true,
  execPushAdds: true,
  acceptPullAdded: true,
  acceptPullRemoved: true,
  acceptAutoRenamed: true,
});

const pendingCount = computed(() => countPendingOps(props.catalog.songs));
const playableSongs = computed(() =>
  filteredSongs.value.filter((s) => Boolean(s.mediaKey) && s.syncStatus !== 'pending_delete')
);
const totalPlayableCount = computed(
  () => props.catalog.songs.filter((s) => Boolean(s.mediaKey)).length
);

function openPlayerForSong(song: UsbSongItem) {
  if (!song.mediaKey) {
    emit('toast', '⚠️ 该歌曲尚未上传云端媒体，请先点右侧「上传媒体」或运行同步上传');
    return;
  }
  playingSongId.value = song.id;
  playerVisible.value = true;
}

function triggerSingleSongMediaUpload(song: UsbSongItem) {
  if (uploadingMediaSongId.value) return;
  uploadingMediaSongId.value = song.id;
  uploadingMediaPercent.value = 0;
  if (singleMediaUploadInputRef.value) {
    singleMediaUploadInputRef.value.value = '';
    singleMediaUploadInputRef.value.click();
  }
}

async function handleSingleSongMediaSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const songId = uploadingMediaSongId.value;
  if (!file || !songId) {
    uploadingMediaSongId.value = '';
    return;
  }
  const targetSong = props.catalog.songs.find((s) => s.id === songId);
  if (!targetSong) {
    uploadingMediaSongId.value = '';
    return;
  }

  try {
    const contentType = file.type?.trim() || guessMediaContentType(file.name || targetSong.fileName);
    const { uploadUrl, mediaKey } = await requestUsbMediaUploadUrl({
      songId: targetSong.id,
      fileName: targetSong.fileName || file.name,
      fileSize: file.size,
      contentType,
    });

    const uploader = uploadVideoDirectToR2({
      uploadUrl,
      file,
      contentType,
      onProgress: (percent) => {
        uploadingMediaPercent.value = percent;
      },
    });
    await uploader.promise;

    const now = new Date().toISOString();
    const nextSongs = props.catalog.songs.map((s) =>
      s.id === targetSong.id
        ? {
            ...s,
            size: s.size || file.size,
            mediaKey,
            mediaContentType: contentType,
            mediaUploadedSize: file.size,
            updatedAt: now,
          }
        : s
    );
    await persistCatalog(
      { ...props.catalog, songs: nextSongs },
      `✅ 《${targetSong.title}》媒体已上传，现在可直接在线播放！`
    );
  } catch (err) {
    if (!(err instanceof PinCancelledError)) {
      emit('toast', `⚠️ 上传媒体失败：${err instanceof Error ? err.message : '未知错误'}`);
    }
  } finally {
    uploadingMediaSongId.value = '';
    uploadingMediaPercent.value = 0;
  }
}

const totalSizeBytes = computed(() =>
  props.catalog.songs
    .filter((s) => s.syncStatus !== 'pending_delete')
    .reduce((acc, s) => acc + (s.size || 0), 0)
);

const filteredSongs = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  const list = props.catalog.songs.filter((song) => {
    if (statusFilter.value === 'synced' && song.syncStatus !== 'synced') return false;
    if (
      statusFilter.value === 'pending' &&
      song.syncStatus !== 'pending_add' &&
      song.syncStatus !== 'pending_rename' &&
      song.syncStatus !== 'pending_delete'
    ) {
      return false;
    }
    if (statusFilter.value === 'manual_only' && song.syncStatus !== 'manual_only') return false;

    if (!q) return true;
    return (
      song.title.toLowerCase().includes(q) ||
      song.fileName.toLowerCase().includes(q) ||
      (song.pendingFileName && song.pendingFileName.toLowerCase().includes(q)) ||
      song.note.toLowerCase().includes(q) ||
      song.tags.some((t) => t.toLowerCase().includes(q))
    );
  });

  return [...list].sort((a, b) => {
    if (sortBy.value === 'title') {
      return a.title.localeCompare(b.title, 'zh-CN');
    }
    if (sortBy.value === 'size') {
      return (b.size || 0) - (a.size || 0);
    }
    return (new Date(b.lastModified).getTime() || 0) - (new Date(a.lastModified).getTime() || 0);
  });
});

const syncPlanHasAnyChange = computed(() => {
  const p = syncModal.value.plan;
  if (!p) return false;
  return (
    p.pushDeletes.length > 0 ||
    p.pushRenames.length > 0 ||
    p.pushAdds.length > 0 ||
    p.pullAdded.length > 0 ||
    p.pullRemoved.length > 0 ||
    p.pullAutoRenamed.length > 0 ||
    p.alreadyDeletedSongIds.length > 0 ||
    p.matchedManualSongIds.length > 0
  );
});

const availableCloudVideosForQueue = computed(() => {
  const queuedKeys = new Set(
    props.catalog.songs.map((s) => s.sourceVideoKey).filter((k): k is string => Boolean(k))
  );
  return props.cloudVideos.filter((v) => !queuedKeys.has(v.key));
});

async function persistCatalog(nextDoc: UsbCatalogDocument, successMsg?: string): Promise<boolean> {
  saving.value = true;
  try {
    const saved = await saveUsbCatalog(nextDoc, props.catalog.version);
    emit('update:catalog', saved);
    if (successMsg) emit('toast', successMsg);
    return true;
  } catch (err) {
    if (err instanceof CatalogConflictError) {
      emit('update:catalog', err.currentCatalog);
      emit('toast', '⚠️ 曲库已被其他设备修改，已自动刷新为最新版本，请重新操作');
      return false;
    }
    if (!(err instanceof PinCancelledError)) {
      emit('toast', `⚠️ ${err instanceof Error ? err.message : '保存曲库失败'}`);
    }
    return false;
  } finally {
    saving.value = false;
  }
}

function openSyncPreviewModal(options: {
  sourceMode: 'browser-fs' | 'local-usb' | 'file-import';
  sourceLabel: string;
  scannedFiles: ScannedUsbFile[];
  fingerprint: UsbFingerprint | null;
}) {
  const plan = computeUsbSyncPlan(props.catalog, options.scannedFiles);
  const mismatch = Boolean(
    props.catalog.usbId &&
      options.fingerprint?.usbId &&
      props.catalog.usbId !== options.fingerprint.usbId
  );

  syncModal.value = {
    visible: true,
    sourceMode: options.sourceMode,
    sourceLabel: options.sourceLabel,
    scannedFiles: options.scannedFiles,
    fingerprint: options.fingerprint,
    fingerprintMismatch: mismatch,
    allowMismatchOverride: !mismatch,
    plan,
    execPushDeletes: options.sourceMode !== 'file-import',
    execPushRenames: options.sourceMode !== 'file-import',
    execPushAdds: options.sourceMode !== 'file-import',
    acceptPullAdded: true,
    acceptPullRemoved: true,
    acceptAutoRenamed: true,
  };
}

/**
 * 方式 1：本地开发直连物理 U 盘（完美支持 Windows E:\ 盘符根目录）
 */
async function handleLocalUsbScan() {
  const dirPath = localUsbDirInput.value.trim() || 'E:\\';
  scanning.value = true;
  try {
    const res = await scanLocalUsb(dirPath);
    connectionMode.value = 'local-usb';
    connectedLabel.value = res.dirPath;
    openSyncPreviewModal({
      sourceMode: 'local-usb',
      sourceLabel: `本地直连 ${res.dirPath}`,
      scannedFiles: res.files,
      fingerprint: res.fingerprint,
    });
  } catch (err) {
    if (!(err instanceof PinCancelledError)) {
      emit('toast', `⚠️ ${err instanceof Error ? err.message : '读取本地 U 盘失败'}`);
    }
  } finally {
    scanning.value = false;
  }
}

/**
 * 方式 2：浏览器 File System Access API 连接 U 盘（纯 Web 零安装，支持读写）
 */
async function handleConnectBrowserUsb(useCached = false) {
  scanning.value = true;
  try {
    let handle: DirectoryHandleLike | null = null;
    if (useCached) {
      handle = await loadLastDirectoryHandle();
      if (!handle) {
        emit('toast', '⚠️ 未找到上次记住的 U 盘目录，请重新选择');
        return;
      }
      const ok = await ensureReadWritePermission(handle);
      if (!ok) {
        emit('toast', '⚠️ 未获得 U 盘读写权限，请重新授权');
        return;
      }
    } else {
      handle = await pickUsbDirectory();
      hasSavedBrowserHandle.value = true;
    }

    const [files, fp] = await Promise.all([
      scanDirectoryHandle(handle),
      readUsbFingerprintFromHandle(handle),
    ]);

    browserDirHandle.value = handle;
    connectionMode.value = 'browser-fs';
    connectedLabel.value = handle.name || 'U 盘目录';

    openSyncPreviewModal({
      sourceMode: 'browser-fs',
      sourceLabel: `浏览器直连 · ${handle.name}`,
      scannedFiles: files,
      fingerprint: fp,
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'CANCELLED') return;
    emit('toast', `⚠️ ${err instanceof Error ? err.message : '连接 U 盘失败'}`);
  } finally {
    scanning.value = false;
  }
}

/**
 * 方式 3：全浏览器兼容兜底（选择 E:\ 内所有 mp4 文件，仅读取快照不修改物理文件）
 */
function triggerFallbackFileImport() {
  if (fallbackFileInputRef.value) {
    fallbackFileInputRef.value.value = '';
    fallbackFileInputRef.value.click();
  }
}

function handleFallbackFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!input.files || input.files.length === 0) return;

  const scanned = scanBrowserFileList(input.files);
  if (scanned.length === 0) {
    emit('toast', '⚠️ 所选文件中未发现支持的音视频格式（如 .mp4 / .mp3 / .mov）');
    return;
  }

  openSyncPreviewModal({
    sourceMode: 'file-import',
    sourceLabel: `浏览器文件快照导入（共选 ${scanned.length} 首）`,
    scannedFiles: scanned,
    fingerprint: null,
  });
}

function handleDisconnectUsb() {
  connectionMode.value = 'offline';
  connectedLabel.value = '';
  browserDirHandle.value = null;
  emit('toast', '已断开物理 U 盘连接，当前为离线云端账本模式');
}

/**
 * 确认执行同步预览清单中的所有变更
 */
async function handleConfirmSyncExecution() {
  const modal = syncModal.value;
  if (!modal.plan || syncExecuting.value) return;
  if (modal.fingerprintMismatch && !modal.allowMismatchOverride) {
    emit('toast', '⚠️ 请先勾选确认“继续覆盖并同步此 U 盘”，或取消以防插错 U 盘');
    return;
  }

  syncExecuting.value = true;
  syncProgressText.value = '正在准备执行同步...';

  const plan = modal.plan;
  const executedDeleteIds = new Set<string>();
  const executedRenameIds = new Set<string>();
  const executedAddResults = new Map<string, { size: number; lastModified: string }>();
  const errors: string[] = [];

  const canWritePhysical = modal.sourceMode === 'browser-fs' || modal.sourceMode === 'local-usb';
  const targetDeletes = canWritePhysical && modal.execPushDeletes ? plan.pushDeletes : [];
  const targetRenames = canWritePhysical && modal.execPushRenames ? plan.pushRenames : [];
  const targetAdds = canWritePhysical && modal.execPushAdds ? plan.pushAdds : [];

  const nextUsbId =
    modal.fingerprintMismatch
      ? modal.fingerprint?.usbId || generateSongId()
      : props.catalog.usbId || modal.fingerprint?.usbId || generateSongId();
  const nextUsbLabel =
    props.catalog.usbLabel ||
    modal.fingerprint?.usbLabel ||
    (modal.sourceMode === 'local-usb'
      ? `广场舞 U 盘 (${localUsbDirInput.value.trim() || 'E:\\'})`
      : `广场舞 U 盘 (${connectedLabel.value || 'E:\\'})`);

  const fingerprintToWrite: UsbFingerprint = {
    usbId: nextUsbId,
    usbLabel: nextUsbLabel,
    updatedAt: new Date().toISOString(),
  };

  try {
    if (modal.sourceMode === 'local-usb') {
      if (targetDeletes.length > 0 || targetRenames.length > 0 || targetAdds.length > 0) {
        syncProgressText.value = `正在对 ${localUsbDirInput.value} 执行物理文件同步...`;
      }
      const res = await applyLocalUsbSync({
        dirPath: localUsbDirInput.value.trim() || 'E:\\',
        deletes: targetDeletes.map((d) => ({
          songId: d.songId,
          relativeDir: d.relativeDir,
          fileName: d.fileName,
        })),
        renames: targetRenames.map((r) => ({
          songId: r.songId,
          relativeDir: r.relativeDir,
          oldFileName: r.oldFileName,
          newFileName: r.newFileName,
        })),
        adds: targetAdds.map((a) => ({
          songId: a.songId,
          relativeDir: a.relativeDir,
          fileName: a.fileName,
          sourceVideoKey: a.sourceVideoKey,
        })),
        // 仅当有写操作或用户本来就已有指纹时写入指纹；首次纯读取不主动污染 U 盘
        fingerprint:
          targetDeletes.length > 0 || targetRenames.length > 0 || targetAdds.length > 0 || modal.fingerprint
            ? fingerprintToWrite
            : undefined,
      });

      res.executedDeleteIds.forEach((id) => executedDeleteIds.add(id));
      res.executedRenameIds.forEach((id) => executedRenameIds.add(id));
      res.executedAdds.forEach((item) => {
        executedAddResults.set(item.songId, {
          size: item.size,
          lastModified: item.lastModified,
        });
        const matchedOp = targetAdds.find((a) => a.songId === item.songId);
        if (matchedOp) emit('video-written-to-usb', matchedOp.sourceVideoKey);
      });
      errors.push(...res.errors);
    } else if (modal.sourceMode === 'browser-fs' && browserDirHandle.value) {
      const rootHandle = browserDirHandle.value;

      for (let i = 0; i < targetDeletes.length; i += 1) {
        const d = targetDeletes[i];
        syncProgressText.value = `正在从 U 盘删除 (${i + 1}/${targetDeletes.length})：${d.fileName}`;
        try {
          await deleteFileInDirectory(rootHandle, d.relativeDir, d.fileName);
          executedDeleteIds.add(d.songId);
        } catch (err) {
          errors.push(`删除「${d.fileName}」失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }

      for (let i = 0; i < targetRenames.length; i += 1) {
        const r = targetRenames[i];
        syncProgressText.value = `正在重命名 (${i + 1}/${targetRenames.length})：${r.oldFileName}`;
        try {
          await renameFileInDirectory(rootHandle, r.relativeDir, r.oldFileName, r.newFileName);
          executedRenameIds.add(r.songId);
        } catch (err) {
          errors.push(
            `重命名「${r.oldFileName}」失败：${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      for (let i = 0; i < targetAdds.length; i += 1) {
        const a = targetAdds[i];
        syncProgressText.value = `正在写入 U 盘 (${i + 1}/${targetAdds.length})：${a.fileName}`;
        try {
          const dl = await requestDownloadUrl(a.sourceVideoKey);
          const written = await writeUrlFileToDirectory(
            rootHandle,
            a.relativeDir,
            a.fileName,
            dl.downloadUrl
          );
          executedAddResults.set(a.songId, written);
          emit('video-written-to-usb', a.sourceVideoKey);
        } catch (err) {
          errors.push(`写入「${a.fileName}」失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (targetDeletes.length > 0 || targetRenames.length > 0 || targetAdds.length > 0 || modal.fingerprint) {
        await writeUsbFingerprintToHandle(rootHandle, fingerprintToWrite);
      }
    }

    syncProgressText.value = '正在将最新曲库写入云端...';

    const nextDoc = applySyncExecutionToCatalog({
      catalog: props.catalog,
      scannedFiles: modal.scannedFiles,
      plan,
      executedDeleteIds,
      executedRenameIds,
      executedAddResults,
      acceptPullAdded: modal.acceptPullAdded,
      acceptPullRemoved: modal.acceptPullRemoved,
      acceptAutoRenamed: modal.acceptAutoRenamed,
      usbId: nextUsbId,
      usbLabel: nextUsbLabel,
    });

    const summaryParts: string[] = [];
    if (modal.acceptPullAdded && plan.pullAdded.length > 0) {
      summaryParts.push(`入库 ${plan.pullAdded.length} 首`);
    }
    if (modal.acceptPullRemoved && plan.pullRemoved.length > 0) {
      summaryParts.push(`移除缺失 ${plan.pullRemoved.length} 首`);
    }
    if (executedRenameIds.size > 0) summaryParts.push(`改名 ${executedRenameIds.size} 首`);
    if (executedDeleteIds.size > 0) summaryParts.push(`物理删除 ${executedDeleteIds.size} 首`);
    if (executedAddResults.size > 0) summaryParts.push(`写入 U 盘 ${executedAddResults.size} 首`);

    const savedOk = await persistCatalog(
      nextDoc,
      errors.length > 0
        ? `⚠️ 同步部分完成（${summaryParts.join('，') || '已刷新'}），${errors.length} 项失败：${errors[0]}`
        : `✅ U 盘同步完成！${summaryParts.length > 0 ? summaryParts.join('，') : '曲库已是最新状态'}`
    );

    if (savedOk) {
      syncModal.value.visible = false;
    }
  } finally {
    syncExecuting.value = false;
    syncProgressText.value = '';
  }
}

// ==================== CRUD：新增歌曲 ====================

function openAddSongModal() {
  addModal.value = {
    visible: true,
    mode: availableCloudVideosForQueue.value.length > 0 ? 'cloud' : 'manual',
    title: '',
    fileExt: '.mp4',
    selectedVideoKey: availableCloudVideosForQueue.value[0]?.key || '',
    tags: [],
    customTag: '',
    note: '',
  };
}

function toggleTag(list: string[], tag: string) {
  const idx = list.indexOf(tag);
  if (idx >= 0) list.splice(idx, 1);
  else if (list.length < 10) list.push(tag);
}

function pushCustomTag(list: string[], raw: string): string {
  const clean = raw.trim().slice(0, 20);
  if (clean && !list.includes(clean) && list.length < 10) {
    list.push(clean);
  }
  return '';
}

async function handleSubmitAddSong() {
  const now = new Date().toISOString();

  if (addModal.value.mode === 'cloud') {
    const video = props.cloudVideos.find((v) => v.key === addModal.value.selectedVideoKey);
    if (!video) {
      emit('toast', '⚠️ 请选择一个云端视频');
      return;
    }

    const fileName = sanitizeUsbFileName(video.fileName, extractMediaExtension(video.fileName));
    const pathKey = buildSongPathKey('', fileName);
    const exists = props.catalog.songs.some(
      (s) => buildSongPathKey(s.relativeDir, s.pendingFileName || s.fileName) === pathKey
    );
    if (exists) {
      emit('toast', `⚠️ 曲库中已存在同名歌曲「${fileName}」`);
      return;
    }

    const newSong: UsbSongItem = {
      id: generateSongId(),
      title: stripFileExtension(fileName),
      fileName,
      relativeDir: '',
      size: video.size,
      lastModified: video.uploadedAt || now,
      tags: [...addModal.value.tags],
      note: addModal.value.note.trim(),
      syncStatus: 'pending_add',
      sourceVideoKey: video.key,
      createdAt: now,
      updatedAt: now,
    };

    // 如果当前 U 盘已在线连接，直接写入物理 U 盘！
    if (connectionMode.value === 'local-usb') {
      saving.value = true;
      try {
        const res = await applyLocalUsbSync({
          dirPath: localUsbDirInput.value.trim() || 'E:\\',
          deletes: [],
          renames: [],
          adds: [
            {
              songId: newSong.id,
              relativeDir: '',
              fileName: newSong.fileName,
              sourceVideoKey: video.key,
            },
          ],
        });
        if (res.executedAdds.length > 0) {
          newSong.syncStatus = 'synced';
          newSong.sourceVideoKey = undefined;
          newSong.size = res.executedAdds[0].size;
          newSong.lastModified = res.executedAdds[0].lastModified;
          emit('video-written-to-usb', video.key);
        }
      } finally {
        saving.value = false;
      }
    } else if (connectionMode.value === 'browser-fs' && browserDirHandle.value) {
      saving.value = true;
      try {
        const dl = await requestDownloadUrl(video.key);
        const written = await writeUrlFileToDirectory(
          browserDirHandle.value,
          '',
          newSong.fileName,
          dl.downloadUrl
        );
        newSong.syncStatus = 'synced';
        newSong.sourceVideoKey = undefined;
        newSong.size = written.size;
        newSong.lastModified = written.lastModified;
        emit('video-written-to-usb', video.key);
      } catch (err) {
        emit('toast', `⚠️ 直写 U 盘失败，已转为待写入队列：${err instanceof Error ? err.message : ''}`);
      } finally {
        saving.value = false;
      }
    }

    const ok = await persistCatalog(
      { ...props.catalog, songs: [newSong, ...props.catalog.songs] },
      newSong.syncStatus === 'synced'
        ? `✅ 已直接写入 U 盘并入库：${newSong.fileName}`
        : `📥 已加入「待写入 U 盘」队列：${newSong.fileName}（下次插盘同步自动写入）`
    );
    if (ok) addModal.value.visible = false;
    return;
  }

  // 手动登记歌曲
  const cleanFileName = sanitizeUsbFileName(addModal.value.title, addModal.value.fileExt);
  if (!cleanFileName) {
    emit('toast', '⚠️ 请输入有效的歌曲名称');
    return;
  }

  const pathKey = buildSongPathKey('', cleanFileName);
  if (
    props.catalog.songs.some(
      (s) => buildSongPathKey(s.relativeDir, s.pendingFileName || s.fileName) === pathKey
    )
  ) {
    emit('toast', `⚠️ 曲库中已有「${cleanFileName}」`);
    return;
  }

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
    `✅ 已登记歌曲：${newSong.title}`
  );
  if (ok) addModal.value.visible = false;
}

// ==================== CRUD：编辑 / 重命名 ====================

function openEditSongModal(song: UsbSongItem) {
  editModal.value = {
    visible: true,
    songId: song.id,
    originalFileName: song.fileName,
    originalStatus: song.syncStatus,
    title: song.title,
    targetFileName: song.pendingFileName || song.fileName,
    tags: [...song.tags],
    customTag: '',
    note: song.note,
    applyImmediatelyIfOnline: connectionMode.value !== 'offline',
  };
}

async function handleSubmitEditSong() {
  const m = editModal.value;
  const targetSong = props.catalog.songs.find((s) => s.id === m.songId);
  if (!targetSong) return;

  const cleanTitle = m.title.trim();
  const fallbackExt = extractMediaExtension(targetSong.fileName);
  const cleanTargetFile = sanitizeUsbFileName(m.targetFileName || cleanTitle, fallbackExt);
  if (!cleanTitle || !cleanTargetFile) {
    emit('toast', '⚠️ 歌名和文件名不能为空');
    return;
  }

  // 检查重名冲突
  const targetKey = buildSongPathKey(targetSong.relativeDir, cleanTargetFile);
  const duplicate = props.catalog.songs.find(
    (s) =>
      s.id !== targetSong.id &&
      s.syncStatus !== 'pending_delete' &&
      buildSongPathKey(s.relativeDir, s.pendingFileName || s.fileName) === targetKey
  );
  if (duplicate) {
    emit('toast', `⚠️ 目标文件名「${cleanTargetFile}」与现有歌曲冲突`);
    return;
  }

  const now = new Date().toISOString();
  const fileNameChanged = cleanTargetFile !== targetSong.fileName;
  let updatedSong: UsbSongItem = {
    ...targetSong,
    title: cleanTitle,
    tags: [...m.tags],
    note: m.note.trim(),
    updatedAt: now,
  };

  let toastMsg = `✅ 已更新「${cleanTitle}」`;

  if (targetSong.syncStatus === 'manual_only' || targetSong.syncStatus === 'pending_add') {
    updatedSong.fileName = cleanTargetFile;
  } else if (fileNameChanged) {
    // 若当前 U 盘在线且勾选“立即改名”，直接操作物理文件
    if (connectionMode.value !== 'offline' && m.applyImmediatelyIfOnline) {
      saving.value = true;
      try {
        if (connectionMode.value === 'local-usb') {
          const res = await applyLocalUsbSync({
            dirPath: localUsbDirInput.value.trim() || 'E:\\',
            deletes: [],
            renames: [
              {
                songId: targetSong.id,
                relativeDir: targetSong.relativeDir,
                oldFileName: targetSong.fileName,
                newFileName: cleanTargetFile,
              },
            ],
            adds: [],
          });
          if (res.errors.length > 0) {
            throw new Error(res.errors[0]);
          }
        } else if (connectionMode.value === 'browser-fs' && browserDirHandle.value) {
          await renameFileInDirectory(
            browserDirHandle.value,
            targetSong.relativeDir,
            targetSong.fileName,
            cleanTargetFile
          );
        }
        updatedSong = {
          ...updatedSong,
          fileName: cleanTargetFile,
          syncStatus: 'synced',
          pendingFileName: undefined,
        };
        toastMsg = `✅ 已直接重命名 U 盘文件为「${cleanTargetFile}」`;
      } catch (err) {
        emit(
          'toast',
          `⚠️ U 盘实时改名失败（${err instanceof Error ? err.message : '未知错误'}），已改为待同步队列`
        );
        updatedSong = {
          ...updatedSong,
          syncStatus: 'pending_rename',
          pendingFileName: cleanTargetFile,
        };
      } finally {
        saving.value = false;
      }
    } else {
      updatedSong = {
        ...updatedSong,
        syncStatus: 'pending_rename',
        pendingFileName: cleanTargetFile,
      };
      toastMsg = `✏️ 已加入「待改名」队列：${targetSong.fileName} → ${cleanTargetFile}（下次插盘同步自动改名）`;
    }
  } else if (targetSong.syncStatus === 'pending_rename') {
    // 改回了原文件名，自动取消待改名状态
    updatedSong = {
      ...updatedSong,
      syncStatus: 'synced',
      pendingFileName: undefined,
    };
  }

  const nextSongs = props.catalog.songs.map((s) => (s.id === targetSong.id ? updatedSong : s));
  const ok = await persistCatalog({ ...props.catalog, songs: nextSongs }, toastMsg);
  if (ok) editModal.value.visible = false;
}

// ==================== CRUD：撤销待同步 / 删除 ====================

async function handleRevertPending(song: UsbSongItem) {
  const now = new Date().toISOString();
  const nextSongs = props.catalog.songs.map((s) =>
    s.id === song.id
      ? {
          ...s,
          syncStatus: 'synced' as const,
          pendingFileName: undefined,
          updatedAt: now,
        }
      : s
  );
  await persistCatalog({ ...props.catalog, songs: nextSongs }, `↩️ 已撤销「${song.title}」的待同步变更`);
}

function openDeleteSongModal(song: UsbSongItem) {
  const isVirtual = song.syncStatus === 'manual_only' || song.syncStatus === 'pending_add';
  deleteModal.value = {
    visible: true,
    song,
    action: isVirtual
      ? 'record_only'
      : connectionMode.value !== 'offline'
      ? 'physical_now'
      : 'queue_delete',
  };
}

async function handleConfirmDeleteSong() {
  const song = deleteModal.value.song;
  if (!song) return;

  const action = deleteModal.value.action;

  if (action === 'record_only') {
    const nextSongs = props.catalog.songs.filter((s) => s.id !== song.id);
    const ok = await persistCatalog(
      { ...props.catalog, songs: nextSongs },
      `🗑️ 已从曲库清单移除「${song.title}」`
    );
    if (ok) {
      if (song.mediaKey) {
        deleteUsbMediaObjects([song.mediaKey]).catch(() => {});
      }
      deleteModal.value.visible = false;
    }
    return;
  }

  if (action === 'queue_delete') {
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
      `🗑️ 已标记「${song.title}」为待删除（下次插盘同步时从 U 盘移除，期间可随时撤销）`
    );
    if (ok) deleteModal.value.visible = false;
    return;
  }

  // physical_now：U 盘在线时立即物理删除
  saving.value = true;
  try {
    if (connectionMode.value === 'local-usb') {
      const res = await applyLocalUsbSync({
        dirPath: localUsbDirInput.value.trim() || 'E:\\',
        deletes: [
          {
            songId: song.id,
            relativeDir: song.relativeDir,
            fileName: song.fileName,
          },
        ],
        renames: [],
        adds: [],
      });
      if (res.errors.length > 0) throw new Error(res.errors[0]);
    } else if (connectionMode.value === 'browser-fs' && browserDirHandle.value) {
      await deleteFileInDirectory(browserDirHandle.value, song.relativeDir, song.fileName);
    }
  } catch (err) {
    saving.value = false;
    emit('toast', `⚠️ 物理删除失败：${err instanceof Error ? err.message : '未知错误'}`);
    return;
  }
  saving.value = false;

  const nextSongs = props.catalog.songs.filter((s) => s.id !== song.id);
  const ok = await persistCatalog(
    { ...props.catalog, songs: nextSongs },
    `🗑️ 已从 U 盘物理删除并移出曲库：${song.fileName}`
  );
  if (ok) {
    if (song.mediaKey) {
      deleteUsbMediaObjects([song.mediaKey]).catch(() => {});
    }
    deleteModal.value.visible = false;
  }
}

onMounted(async () => {
  const [localStatus, savedHandle] = await Promise.all([
    fetchLocalUsbStatus(),
    loadLastDirectoryHandle(),
  ]);
  if (localStatus?.available) {
    localUsbBridgeAvailable.value = true;
    localUsbDirInput.value = localStatus.defaultDir || 'E:\\';
    localUsbDefaultExists.value = localStatus.defaultDirExists;
  }
  hasSavedBrowserHandle.value = Boolean(savedHandle);
});
</script>

<template>
  <div class="space-y-5">
    <!-- 1. U 盘连接状态与双向同步控制面板 -->
    <section class="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-slate-100 pb-4">
        <div class="space-y-1">
          <div class="flex flex-wrap items-center gap-2.5">
            <span class="text-xl">💾</span>
            <h2 class="text-base sm:text-lg font-extrabold text-slate-900">
              {{ catalog.usbLabel || '广场舞 U 盘曲库' }}
            </h2>
            <span
              v-if="connectionMode !== 'offline'"
              class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-100 border border-emerald-200 px-2.5 py-0.5 text-xs font-bold text-emerald-800"
            >
              <span class="h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
              <span>已连接：{{ connectedLabel }}</span>
            </span>
            <span
              v-else
              class="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-xs font-bold text-slate-600"
            >
              <span class="h-2 w-2 rounded-full bg-slate-400"></span>
              <span>离线云端账本模式</span>
            </span>
          </div>
          <p class="text-xs text-slate-500">
            U 盘未插入时可随时增删改查（物理变动自动排入待同步队列）；插入电脑后一键双向对账同步。
            <span v-if="catalog.lastSyncedAt" class="text-slate-600 font-medium">
              上次同步：{{ formatUploadTime(catalog.lastSyncedAt) }}
            </span>
          </p>
        </div>

        <!-- 快捷统计 -->
        <div class="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm">
          <div class="rounded-xl bg-slate-100 px-3 py-1.5 font-semibold text-slate-700">
            共 <strong class="font-extrabold text-slate-900">{{ catalog.songs.length }}</strong> 首
          </div>
          <div class="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-1.5 font-bold text-emerald-800">
            ▶️ 可播放 {{ totalPlayableCount }}/{{ catalog.songs.length }}
          </div>
          <div class="rounded-xl bg-slate-100 px-3 py-1.5 font-semibold text-slate-700 tabular-nums">
            {{ formatFileSizeMB(totalSizeBytes) }}
          </div>
          <div
            v-if="pendingCount > 0"
            class="rounded-xl bg-amber-100 border border-amber-200 px-3 py-1.5 font-bold text-amber-900"
          >
            ⏳ 待同步 {{ pendingCount }} 项
          </div>
        </div>
      </div>

      <!-- 同步操作按钮区 -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2.5">
          <!-- 本地开发环境直连 E:\（零限制，完美适配盘符根目录） -->
          <div
            v-if="localUsbBridgeAvailable"
            class="inline-flex items-center rounded-xl border border-emerald-300 bg-emerald-50 p-1 gap-1.5"
          >
            <input
              v-model="localUsbDirInput"
              type="text"
              class="w-24 sm:w-28 rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none"
              placeholder="E:\"
              title="本机 U 盘盘符或文件夹路径"
            />
            <button
              type="button"
              @click="handleLocalUsbScan"
              :disabled="scanning || saving"
              class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs sm:text-sm font-bold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50 transition"
            >
              <span>⚡</span>
              <span>{{ scanning ? '扫描中...' : '直连 U 盘同步' }}</span>
            </button>
          </div>

          <!-- 浏览器原生 File System Access API（线上 Cloudflare Pages 零安装读写） -->
          <button
            v-if="browserFsSupported"
            type="button"
            @click="handleConnectBrowserUsb(false)"
            :disabled="scanning || saving"
            class="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-2 text-xs sm:text-sm font-bold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50 transition"
          >
            <span>🔌</span>
            <span>{{ scanning ? '读取中...' : '选择 U 盘文件夹同步' }}</span>
          </button>

          <button
            v-if="browserFsSupported && hasSavedBrowserHandle && connectionMode !== 'browser-fs'"
            type="button"
            @click="handleConnectBrowserUsb(true)"
            :disabled="scanning || saving"
            class="inline-flex items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs sm:text-sm font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-50 transition"
          >
            <span>🔁</span>
            <span>重连上次目录</span>
          </button>

          <!-- 全浏览器兜底：选择 E:\ 内文件读取快照 -->
          <input
            ref="fallbackFileInputRef"
            type="file"
            multiple
            accept="video/*,audio/*,.mp4,.mp3,.mov,.avi,.mkv,.wma,.wav,.flac"
            class="hidden"
            @change="handleFallbackFilesSelected"
          />
          <button
            type="button"
            @click="triggerFallbackFileImport"
            :disabled="scanning || saving"
            class="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs sm:text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition"
            title="当浏览器拦截盘符根目录 E:\ 时，点此进 E:\ 按 Ctrl+A 全选即可导入曲库"
          >
            <span>📂</span>
            <span>选文件导入快照</span>
          </button>

          <button
            v-if="connectionMode !== 'offline'"
            type="button"
            @click="handleDisconnectUsb"
            class="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 transition"
          >
            断开连接
          </button>
        </div>

        <button
          type="button"
          @click="openAddSongModal"
          :disabled="saving"
          class="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs sm:text-sm font-bold text-white shadow-sm hover:bg-slate-800 disabled:opacity-50 transition"
        >
          <span>➕</span>
          <span>新增歌曲</span>
        </button>
      </div>

      <!-- 离线待同步提醒条 -->
      <div
        v-if="pendingCount > 0 && connectionMode === 'offline'"
        class="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs sm:text-sm text-amber-900 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
      >
        <span>
          💡 当前有 <strong>{{ pendingCount }}</strong> 项离线变更等待落盘到 U 盘，插入 U 盘后点击上方同步按钮即可一键执行。
        </span>
        <span class="text-xs text-amber-700 font-mono">
          命令行也可执行：npm run sync:usb
        </span>
      </div>
    </section>

    <!-- 2. 搜索、状态过滤与排序栏 -->
    <section class="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
      <div class="flex flex-col md:flex-row md:items-center gap-3">
        <div class="relative flex-1">
          <input
            v-model="searchQuery"
            type="text"
            placeholder="搜索歌名、文件名、标签或备注..."
            class="w-full rounded-xl border border-slate-300 bg-slate-50 px-4 py-2.5 pr-9 text-sm font-medium text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-100"
          />
          <button
            v-if="searchQuery"
            type="button"
            @click="searchQuery = ''"
            class="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 text-sm font-bold"
          >
            ✕
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            v-for="tab in [
              { key: 'all', label: `全部 (${catalog.songs.length})` },
              { key: 'synced', label: '已同步' },
              { key: 'pending', label: `待同步 (${pendingCount})` },
              { key: 'manual_only', label: '仅云端登记' },
            ]"
            :key="tab.key"
            type="button"
            @click="statusFilter = tab.key as typeof statusFilter"
            :class="[
              'rounded-xl px-3 py-1.5 text-xs font-bold transition border',
              statusFilter === tab.key
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50',
            ]"
          >
            {{ tab.label }}
          </button>

          <select
            v-model="sortBy"
            class="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 focus:border-blue-500 focus:outline-none"
          >
            <option value="modified">按时间倒序</option>
            <option value="title">按歌名 A-Z</option>
            <option value="size">按体积从大到小</option>
          </select>
        </div>
      </div>
    </section>

    <!-- 3. 歌曲列表 -->
    <section
      v-if="loading && catalog.songs.length === 0"
      class="rounded-2xl border border-slate-200 bg-white p-12 text-center text-slate-500"
    >
      <div class="inline-block text-3xl animate-spin mb-3">⏳</div>
      <p class="text-sm font-medium">正在加载 U 盘曲库...</p>
    </section>

    <section
      v-else-if="catalog.songs.length === 0"
      class="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center space-y-3"
    >
      <div class="text-5xl">🎵</div>
      <h3 class="text-lg font-bold text-slate-800">U 盘歌曲库还是空的</h3>
      <p class="text-sm text-slate-500 max-w-md mx-auto">
        插入 U 盘（如 <code class="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">E:\</code>）后，点击上方同步按钮读取歌曲列表，即可随时离线增删改查。
      </p>
    </section>

    <section
      v-else-if="filteredSongs.length === 0"
      class="rounded-2xl border border-slate-200 bg-white p-10 text-center text-slate-500"
    >
      <p class="text-sm font-medium">没有找到匹配「{{ searchQuery }}」的歌曲</p>
    </section>

    <section v-else class="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div class="divide-y divide-slate-200">
        <div
          v-for="(song, idx) in filteredSongs"
          :key="song.id"
          :class="[
            'flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-5 py-4 transition-colors',
            song.syncStatus === 'pending_delete'
              ? 'bg-red-50/50 text-slate-400'
              : song.syncStatus === 'pending_rename' || song.syncStatus === 'pending_add'
              ? 'bg-amber-50/40'
              : 'bg-white hover:bg-slate-50/70',
          ]"
        >
          <!-- 左侧信息 -->
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-xs font-mono text-slate-400 w-6 shrink-0">
                {{ String(idx + 1).padStart(2, '0') }}
              </span>

              <!-- 同步状态标签 -->
              <span
                v-if="song.syncStatus === 'synced'"
                class="inline-flex shrink-0 items-center rounded-md bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800"
              >
                ✅ 已同步
              </span>
              <span
                v-else-if="song.syncStatus === 'pending_rename'"
                class="inline-flex shrink-0 items-center rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900"
              >
                ✏️ 待改名
              </span>
              <span
                v-else-if="song.syncStatus === 'pending_delete'"
                class="inline-flex shrink-0 items-center rounded-md bg-red-100 px-2 py-0.5 text-[11px] font-bold text-red-800"
              >
                🗑️ 待从U盘删除
              </span>
              <span
                v-else-if="song.syncStatus === 'pending_add'"
                class="inline-flex shrink-0 items-center rounded-md bg-blue-100 px-2 py-0.5 text-[11px] font-bold text-blue-800"
              >
                📥 待写入U盘
              </span>
              <span
                v-else
                class="inline-flex shrink-0 items-center rounded-md bg-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700"
              >
                📝 仅云端记录
              </span>

              <h3
                :class="[
                  'text-base font-bold break-all',
                  song.syncStatus === 'pending_delete'
                    ? 'line-through text-slate-400'
                    : 'text-slate-900',
                ]"
              >
                {{ song.title }}
              </h3>

              <!-- 标签 -->
              <span
                v-for="tag in song.tags"
                :key="tag"
                class="rounded-md bg-rose-50 border border-rose-200 px-2 py-0.5 text-[11px] font-semibold text-rose-700"
              >
                #{{ tag }}
              </span>
            </div>

            <!-- 物理文件名、待改名预览、体积与时间 -->
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 pl-8">
              <span class="font-mono break-all">
                📄 {{ song.relativeDir ? `${song.relativeDir}/` : '' }}{{ song.fileName }}
                <template v-if="song.syncStatus === 'pending_rename' && song.pendingFileName">
                  <span class="mx-1 text-amber-700 font-bold">→</span>
                  <span class="text-amber-800 font-bold">{{ song.pendingFileName }}</span>
                </template>
              </span>
              <span v-if="song.size > 0" class="tabular-nums">
                📦 {{ formatFileSizeMB(song.size) }}
              </span>
              <span class="tabular-nums">
                🕒 {{ formatUploadTime(song.lastModified) }}
              </span>
            </div>

            <p v-if="song.note" class="text-xs text-slate-600 pl-8">
              📝 {{ song.note }}
            </p>
          </div>

          <!-- 右侧操作按钮 -->
          <div class="flex shrink-0 flex-wrap items-center gap-2 pl-8 sm:pl-0">
            <button
              v-if="song.mediaKey && song.syncStatus !== 'pending_delete'"
              type="button"
              @click="openPlayerForSong(song)"
              class="rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-extrabold text-white shadow-sm hover:bg-emerald-700 transition"
            >
              ▶️ 播放
            </button>

            <button
              v-else-if="song.syncStatus !== 'pending_delete'"
              type="button"
              @click="triggerSingleSongMediaUpload(song)"
              :disabled="Boolean(uploadingMediaSongId)"
              class="rounded-xl border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-bold text-blue-700 hover:bg-blue-100 disabled:opacity-50 transition"
              title="上传该歌曲对应的 mp4/mp3 文件到云端，上传后即可在线播放"
            >
              {{
                uploadingMediaSongId === song.id
                  ? `上传中 ${uploadingMediaPercent}%`
                  : '☁️ 上传可播'
              }}
            </button>

            <button
              v-if="song.syncStatus === 'pending_rename' || song.syncStatus === 'pending_delete'"
              type="button"
              @click="handleRevertPending(song)"
              :disabled="saving"
              class="rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-50 transition"
            >
              ↩️ 撤销
            </button>

            <button
              v-if="song.syncStatus !== 'pending_delete'"
              type="button"
              @click="openEditSongModal(song)"
              :disabled="saving"
              class="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition"
            >
              编辑 / 改名
            </button>

            <button
              type="button"
              @click="openDeleteSongModal(song)"
              :disabled="saving"
              class="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-600 hover:border-red-200 hover:bg-red-50 disabled:opacity-50 transition"
            >
              删除
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- ==================== 弹窗 1：新增歌曲 ==================== -->
    <Teleport to="body">
      <div
        v-if="addModal.visible"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-4 py-6"
      >
        <div class="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="text-lg font-extrabold text-slate-900">➕ 新增 U 盘歌曲</h3>
            <button
              type="button"
              @click="addModal.visible = false"
              class="text-slate-400 hover:text-slate-700 font-bold"
            >
              ✕
            </button>
          </div>

          <div class="grid grid-cols-2 gap-2 rounded-xl bg-slate-100 p-1">
            <button
              type="button"
              @click="addModal.mode = 'cloud'"
              :class="[
                'rounded-lg py-2 text-xs sm:text-sm font-bold transition',
                addModal.mode === 'cloud' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600',
              ]"
            >
              📥 从云端待拷视频加入
            </button>
            <button
              type="button"
              @click="addModal.mode = 'manual'"
              :class="[
                'rounded-lg py-2 text-xs sm:text-sm font-bold transition',
                addModal.mode === 'manual' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600',
              ]"
            >
              📝 手动登记歌曲名
            </button>
          </div>

          <div v-if="addModal.mode === 'cloud'" class="space-y-3">
            <div v-if="availableCloudVideosForQueue.length === 0" class="rounded-xl bg-slate-50 p-4 text-xs text-slate-500">
              当前没有可加入的云端视频（或均已在待写入队列中）。可以切换到「手动登记歌曲名」。
            </div>
            <div v-else>
              <label class="block text-xs font-bold text-slate-700 mb-1.5">选择要写入 U 盘的云端视频</label>
              <select
                v-model="addModal.selectedVideoKey"
                class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-900"
              >
                <option v-for="v in availableCloudVideosForQueue" :key="v.key" :value="v.key">
                  {{ v.fileName }} ({{ formatFileSizeMB(v.size) }})
                </option>
              </select>
              <p class="mt-1.5 text-xs text-slate-500">
                {{
                  connectionMode !== 'offline'
                    ? '🟢 当前 U 盘已连接，提交后将直接把视频写入 U 盘！'
                    : '⚪ 当前离线：提交后将加入待写入队列，下次插盘同步自动拷入 U 盘。'
                }}
              </p>
            </div>
          </div>

          <div v-else class="space-y-3">
            <div>
              <label class="block text-xs font-bold text-slate-700 mb-1.5">歌曲名称</label>
              <div class="flex gap-2">
                <input
                  v-model="addModal.title"
                  type="text"
                  placeholder="例如：苹果香_背面"
                  class="flex-1 rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-semibold text-slate-900 focus:border-blue-500 focus:outline-none"
                />
                <select
                  v-model="addModal.fileExt"
                  class="rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-700"
                >
                  <option value=".mp4">.mp4</option>
                  <option value=".mp3">.mp3</option>
                  <option value=".mov">.mov</option>
                </select>
              </div>
            </div>
          </div>

          <!-- 标签 -->
          <div>
            <label class="block text-xs font-bold text-slate-700 mb-1.5">标签（可选）</label>
            <div class="flex flex-wrap gap-1.5 mb-2">
              <button
                v-for="tag in QUICK_SONG_TAGS"
                :key="tag"
                type="button"
                @click="toggleTag(addModal.tags, tag)"
                :class="[
                  'rounded-lg px-2.5 py-1 text-xs font-semibold border transition',
                  addModal.tags.includes(tag)
                    ? 'bg-rose-600 text-white border-rose-600'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100',
                ]"
              >
                +{{ tag }}
              </button>
            </div>
            <div class="flex gap-2">
              <input
                v-model="addModal.customTag"
                @keydown.enter.prevent="addModal.customTag = pushCustomTag(addModal.tags, addModal.customTag)"
                type="text"
                placeholder="自定义标签，按回车添加"
                class="flex-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs text-slate-800"
              />
              <button
                type="button"
                @click="addModal.customTag = pushCustomTag(addModal.tags, addModal.customTag)"
                class="rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
              >
                添加
              </button>
            </div>
          </div>

          <div>
            <label class="block text-xs font-bold text-slate-700 mb-1.5">备注（可选）</label>
            <input
              v-model="addModal.note"
              type="text"
              placeholder="如：广场队主打曲 / 音质很好"
              class="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm text-slate-800"
            />
          </div>

          <div class="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              @click="addModal.visible = false"
              class="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
            >
              取消
            </button>
            <button
              type="button"
              @click="handleSubmitAddSong"
              :disabled="saving || (addModal.mode === 'cloud' && availableCloudVideosForQueue.length === 0)"
              class="rounded-xl bg-slate-900 px-5 py-2 text-sm font-bold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {{ saving ? '处理中...' : '保存' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- ==================== 弹窗 2：编辑 / 重命名歌曲 ==================== -->
    <Teleport to="body">
      <div
        v-if="editModal.visible"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-4 py-6"
      >
        <div class="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="text-lg font-extrabold text-slate-900">✏️ 编辑与重命名歌曲</h3>
            <button
              type="button"
              @click="editModal.visible = false"
              class="text-slate-400 hover:text-slate-700 font-bold"
            >
              ✕
            </button>
          </div>

          <div class="space-y-3">
            <div>
              <label class="block text-xs font-bold text-slate-700 mb-1">显示歌名</label>
              <input
                v-model="editModal.title"
                type="text"
                class="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-bold text-slate-900 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label class="block text-xs font-bold text-slate-700 mb-1">
                U 盘物理文件名（原名：{{ editModal.originalFileName }}）
              </label>
              <input
                v-model="editModal.targetFileName"
                type="text"
                class="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-mono text-slate-900 focus:border-blue-500 focus:outline-none"
              />
              <p
                v-if="editModal.targetFileName !== editModal.originalFileName && editModal.originalStatus !== 'manual_only'"
                class="mt-1.5 text-xs text-amber-700 font-medium"
              >
                <template v-if="connectionMode !== 'offline'">
                  <label class="inline-flex items-center gap-1.5 cursor-pointer">
                    <input v-model="editModal.applyImmediatelyIfOnline" type="checkbox" class="rounded" />
                    <span>当前 U 盘已连接，立即重命名 U 盘真实文件</span>
                  </label>
                </template>
                <template v-else>
                  ⏳ 当前离线：将保存为「待改名」，下次插入 U 盘点击同步时自动改名。
                </template>
              </p>
            </div>

            <div>
              <label class="block text-xs font-bold text-slate-700 mb-1.5">标签</label>
              <div class="flex flex-wrap gap-1.5 mb-2">
                <button
                  v-for="tag in QUICK_SONG_TAGS"
                  :key="tag"
                  type="button"
                  @click="toggleTag(editModal.tags, tag)"
                  :class="[
                    'rounded-lg px-2.5 py-1 text-xs font-semibold border transition',
                    editModal.tags.includes(tag)
                      ? 'bg-rose-600 text-white border-rose-600'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100',
                  ]"
                >
                  +{{ tag }}
                </button>
              </div>
              <div class="flex flex-wrap gap-1.5 mb-2" v-if="editModal.tags.length > 0">
                <span
                  v-for="tag in editModal.tags"
                  :key="tag"
                  class="inline-flex items-center gap-1 rounded-md bg-rose-50 border border-rose-200 px-2 py-0.5 text-xs font-semibold text-rose-700"
                >
                  #{{ tag }}
                  <button type="button" @click="toggleTag(editModal.tags, tag)" class="text-rose-400 hover:text-rose-800">
                    ✕
                  </button>
                </span>
              </div>
              <div class="flex gap-2">
                <input
                  v-model="editModal.customTag"
                  @keydown.enter.prevent="editModal.customTag = pushCustomTag(editModal.tags, editModal.customTag)"
                  type="text"
                  placeholder="自定义标签，按回车添加"
                  class="flex-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs text-slate-800"
                />
                <button
                  type="button"
                  @click="editModal.customTag = pushCustomTag(editModal.tags, editModal.customTag)"
                  class="rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
                >
                  添加
                </button>
              </div>
            </div>

            <div>
              <label class="block text-xs font-bold text-slate-700 mb-1">备注</label>
              <input
                v-model="editModal.note"
                type="text"
                placeholder="如：节奏轻快、老妈最爱"
                class="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm text-slate-800"
              />
            </div>
          </div>

          <div class="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              @click="editModal.visible = false"
              class="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
            >
              取消
            </button>
            <button
              type="button"
              @click="handleSubmitEditSong"
              :disabled="saving"
              class="rounded-xl bg-blue-600 px-5 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {{ saving ? '保存中...' : '保存修改' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- ==================== 弹窗 3：删除歌曲策略选择 ==================== -->
    <Teleport to="body">
      <div
        v-if="deleteModal.visible && deleteModal.song"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-4 py-6"
      >
        <div class="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4">
          <h3 class="text-lg font-extrabold text-slate-900">
            🗑️ 删除歌曲「{{ deleteModal.song.title }}」
          </h3>
          <p class="text-xs font-mono text-slate-500 break-all">
            文件：{{ deleteModal.song.fileName }}
          </p>

          <div
            v-if="deleteModal.song.syncStatus !== 'manual_only' && deleteModal.song.syncStatus !== 'pending_add'"
            class="space-y-2.5"
          >
            <label
              v-if="connectionMode !== 'offline'"
              class="flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer"
              :class="deleteModal.action === 'physical_now' ? 'border-red-400 bg-red-50' : 'border-slate-200'"
            >
              <input v-model="deleteModal.action" type="radio" value="physical_now" class="mt-0.5" />
              <div class="text-xs">
                <div class="font-bold text-red-800">立即从 U 盘物理删除（已连接）</div>
                <div class="text-slate-600 mt-0.5">直接删除 U 盘里的 mp4 文件并从列表移出。</div>
              </div>
            </label>

            <label
              v-if="deleteModal.song.syncStatus !== 'pending_delete'"
              class="flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer"
              :class="deleteModal.action === 'queue_delete' ? 'border-amber-400 bg-amber-50' : 'border-slate-200'"
            >
              <input v-model="deleteModal.action" type="radio" value="queue_delete" class="mt-0.5" />
              <div class="text-xs">
                <div class="font-bold text-amber-900">标记为「待从 U 盘删除」（推荐）</div>
                <div class="text-slate-600 mt-0.5">先排队，下次插 U 盘同步时再真正删文件，期间可随时撤销。</div>
              </div>
            </label>

            <label
              class="flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer"
              :class="deleteModal.action === 'record_only' ? 'border-slate-500 bg-slate-50' : 'border-slate-200'"
            >
              <input v-model="deleteModal.action" type="radio" value="record_only" class="mt-0.5" />
              <div class="text-xs">
                <div class="font-bold text-slate-800">仅从网页列表移除</div>
                <div class="text-slate-600 mt-0.5">不动 U 盘物理文件（下次扫描若仍在 U 盘会再次出现）。</div>
              </div>
            </label>
          </div>
          <p v-else class="text-sm text-slate-600">
            该条目尚未写入 U 盘，确定直接从列表中删除吗？
          </p>

          <div class="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              @click="deleteModal.visible = false"
              class="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
            >
              取消
            </button>
            <button
              type="button"
              @click="handleConfirmDeleteSong"
              :disabled="saving"
              class="rounded-xl bg-red-600 px-5 py-2 text-sm font-bold text-white hover:bg-red-700 disabled:opacity-50"
            >
              {{ saving ? '执行中...' : '确认删除' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- ==================== 弹窗 4：三路 Diff 同步预览与确认 ==================== -->
    <Teleport to="body">
      <div
        v-if="syncModal.visible && syncModal.plan"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 py-6"
      >
        <div class="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
          <div class="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h3 class="text-lg font-extrabold text-slate-900">🔄 U 盘双向同步预览</h3>
              <p class="text-xs text-slate-500 mt-0.5">
                来源：{{ syncModal.sourceLabel }} · 共扫描到 {{ syncModal.scannedFiles.length }} 首音视频（{{ syncModal.plan.unchangedCount }} 首完全一致）
              </p>
            </div>
            <button
              type="button"
              @click="syncModal.visible = false"
              :disabled="syncExecuting"
              class="text-slate-400 hover:text-slate-700 font-bold"
            >
              ✕
            </button>
          </div>

          <div class="p-6 overflow-y-auto space-y-4 text-sm">
            <!-- 指纹不匹配安全拦截 -->
            <div
              v-if="syncModal.fingerprintMismatch"
              class="rounded-2xl border-2 border-red-300 bg-red-50 p-4 space-y-2"
            >
              <p class="font-extrabold text-red-800">
                🚨 检测到不同的 U 盘标识！请确认没有插错 U 盘
              </p>
              <p class="text-xs text-red-700">
                云端绑定的 U 盘与当前插入 U 盘的指纹不一致，为防止误删其他 U 盘文件已自动拦截。
              </p>
              <label class="inline-flex items-center gap-2 text-xs font-bold text-red-900 cursor-pointer">
                <input v-model="syncModal.allowMismatchOverride" type="checkbox" />
                <span>我确认这就是要同步的广场舞 U 盘，继续执行</span>
              </label>
            </div>

            <!-- 仅读取模式说明 -->
            <div
              v-if="syncModal.sourceMode === 'file-import'"
              class="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs text-blue-800"
            >
              ℹ️ 当前为「文件快照导入模式」，将把所选歌曲名单同步到云端 Admin 页面，不会修改 U 盘物理文件。
            </div>

            <!-- 无任何变更 -->
            <div
              v-if="!syncPlanHasAnyChange && syncModal.plan.conflicts.length === 0"
              class="rounded-2xl border border-emerald-200 bg-emerald-50 p-6 text-center"
            >
              <div class="text-3xl mb-2">✨</div>
              <p class="font-bold text-emerald-900">云端曲库与物理 U 盘已经完全一致！</p>
              <p class="text-xs text-emerald-700 mt-1">点击下方按钮仅刷新“上次同步时间”。</p>
            </div>

            <!-- 冲突警告 -->
            <div
              v-if="syncModal.plan.conflicts.length > 0"
              class="rounded-2xl border border-amber-300 bg-amber-50 p-4 space-y-1.5"
            >
              <div class="font-extrabold text-amber-900 text-xs">
                ⚠️ 发现 {{ syncModal.plan.conflicts.length }} 项冲突（不会自动覆盖，将保留待处理）：
              </div>
              <ul class="list-disc pl-5 text-xs text-amber-800 space-y-1">
                <li v-for="c in syncModal.plan.conflicts" :key="c.songId">{{ c.reason }}</li>
              </ul>
            </div>

            <!-- Push: 推送到 U 盘 -->
            <div
              v-if="
                syncModal.sourceMode !== 'file-import' &&
                (syncModal.plan.pushDeletes.length > 0 ||
                  syncModal.plan.pushRenames.length > 0 ||
                  syncModal.plan.pushAdds.length > 0)
              "
              class="rounded-2xl border border-slate-200 p-4 space-y-3"
            >
              <div class="text-xs font-extrabold text-slate-800 uppercase tracking-wide">
                📤 推送至 U 盘（执行 Admin 离线队列）
              </div>

              <div v-if="syncModal.plan.pushAdds.length > 0" class="space-y-1">
                <label class="inline-flex items-center gap-2 font-bold text-blue-800 text-xs cursor-pointer">
                  <input v-model="syncModal.execPushAdds" type="checkbox" />
                  <span>📥 从云端写入 U 盘（{{ syncModal.plan.pushAdds.length }} 首）</span>
                </label>
                <div class="pl-6 text-xs text-slate-600 space-y-0.5 max-h-28 overflow-y-auto">
                  <div v-for="a in syncModal.plan.pushAdds" :key="a.songId" class="font-mono">
                    + {{ a.fileName }}
                  </div>
                </div>
              </div>

              <div v-if="syncModal.plan.pushRenames.length > 0" class="space-y-1">
                <label class="inline-flex items-center gap-2 font-bold text-amber-800 text-xs cursor-pointer">
                  <input v-model="syncModal.execPushRenames" type="checkbox" />
                  <span>✏️ 物理重命名 U 盘文件（{{ syncModal.plan.pushRenames.length }} 首）</span>
                </label>
                <div class="pl-6 text-xs text-slate-600 space-y-0.5 max-h-28 overflow-y-auto">
                  <div v-for="r in syncModal.plan.pushRenames" :key="r.songId" class="font-mono">
                    {{ r.oldFileName }} → <strong>{{ r.newFileName }}</strong>
                  </div>
                </div>
              </div>

              <div v-if="syncModal.plan.pushDeletes.length > 0" class="space-y-1">
                <label class="inline-flex items-center gap-2 font-bold text-red-700 text-xs cursor-pointer">
                  <input v-model="syncModal.execPushDeletes" type="checkbox" />
                  <span>🗑️ 从 U 盘物理删除文件（{{ syncModal.plan.pushDeletes.length }} 首）</span>
                </label>
                <div class="pl-6 text-xs text-red-600 space-y-0.5 max-h-28 overflow-y-auto">
                  <div v-for="d in syncModal.plan.pushDeletes" :key="d.songId" class="font-mono">
                    - {{ d.fileName }}
                  </div>
                </div>
              </div>
            </div>

            <!-- Pull: 从 U 盘拉取到 Admin -->
            <div
              v-if="
                syncModal.plan.pullAdded.length > 0 ||
                syncModal.plan.pullAutoRenamed.length > 0 ||
                syncModal.plan.pullRemoved.length > 0
              "
              class="rounded-2xl border border-slate-200 p-4 space-y-3"
            >
              <div class="text-xs font-extrabold text-slate-800 uppercase tracking-wide">
                📥 从 U 盘拉取到 Admin 列表
              </div>

              <div v-if="syncModal.plan.pullAdded.length > 0" class="space-y-1">
                <label class="inline-flex items-center gap-2 font-bold text-emerald-800 text-xs cursor-pointer">
                  <input v-model="syncModal.acceptPullAdded" type="checkbox" />
                  <span>🆕 U 盘新发现歌曲入库（{{ syncModal.plan.pullAdded.length }} 首）</span>
                </label>
                <div class="pl-6 text-xs text-slate-600 space-y-0.5 max-h-36 overflow-y-auto">
                  <div v-for="f in syncModal.plan.pullAdded" :key="`${f.relativeDir}/${f.fileName}`" class="font-mono">
                    + {{ f.fileName }} ({{ formatFileSizeMB(f.size) }})
                  </div>
                </div>
              </div>

              <div v-if="syncModal.plan.pullAutoRenamed.length > 0" class="space-y-1">
                <label class="inline-flex items-center gap-2 font-bold text-blue-800 text-xs cursor-pointer">
                  <input v-model="syncModal.acceptAutoRenamed" type="checkbox" />
                  <span>🔁 识别到 U 盘手工改名，保留原标签备注（{{ syncModal.plan.pullAutoRenamed.length }} 首）</span>
                </label>
                <div class="pl-6 text-xs text-slate-600 space-y-0.5 max-h-24 overflow-y-auto">
                  <div v-for="r in syncModal.plan.pullAutoRenamed" :key="r.songId" class="font-mono">
                    {{ r.oldFileName }} → {{ r.newFile.fileName }}
                  </div>
                </div>
              </div>

              <div v-if="syncModal.plan.pullRemoved.length > 0" class="space-y-1">
                <label class="inline-flex items-center gap-2 font-bold text-slate-700 text-xs cursor-pointer">
                  <input v-model="syncModal.acceptPullRemoved" type="checkbox" />
                  <span>🧹 U 盘已不存在，从列表移出（{{ syncModal.plan.pullRemoved.length }} 首）</span>
                </label>
                <div class="pl-6 text-xs text-slate-500 space-y-0.5 max-h-28 overflow-y-auto">
                  <div v-for="s in syncModal.plan.pullRemoved" :key="s.id" class="font-mono">
                    - {{ s.fileName }}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="px-6 py-4 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <span class="text-xs font-semibold text-blue-700">
              {{ syncProgressText }}
            </span>
            <div class="flex justify-end gap-2.5">
              <button
                type="button"
                @click="syncModal.visible = false"
                :disabled="syncExecuting"
                class="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                @click="handleConfirmSyncExecution"
                :disabled="syncExecuting || (syncModal.fingerprintMismatch && !syncModal.allowMismatchOverride)"
                class="rounded-xl bg-emerald-600 px-5 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {{ syncExecuting ? '同步执行中...' : '确认执行同步' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
    <!-- 单曲媒体文件选择器（隐藏） -->
    <input
      ref="singleMediaUploadInputRef"
      type="file"
      accept="video/*,audio/*,.mp4,.mp3,.mov,.avi,.mkv,.wma,.wav,.flac"
      class="hidden"
      @change="handleSingleSongMediaSelected"
    />

    <!-- 在线视频/音频播放弹窗 -->
    <MediaPlayerModal
      :visible="playerVisible"
      :playlist="playableSongs"
      :current-song-id="playingSongId"
      @close="playerVisible = false"
      @select="(id) => (playingSongId = id)"
    />
  </div>
</template>
