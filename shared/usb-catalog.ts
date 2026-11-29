import { sanitizeDanceName } from './dance';

export const USB_CATALOG_OBJECT_KEY = 'catalog/usb-songs.json';
export const USB_MEDIA_PREFIX = 'usb-media/';
export const USB_FINGERPRINT_FILE = '.dance-usb-id.json';

export const AUDIO_ONLY_EXTENSIONS = new Set(['.mp3', '.wav', '.wma', '.flac', '.m4a', '.aac', '.ogg']);

const MEDIA_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.3gp': 'video/3gpp',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.wmv': 'video/x-ms-wmv',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wma': 'audio/x-ms-wma',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
};

export const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.webm',
  '.m4v',
  '.3gp',
  '.flv',
  '.ts',
  '.mpeg',
  '.mpg',
  '.wmv',
  '.mp3',
  '.wav',
  '.wma',
  '.flac',
  '.m4a',
  '.aac',
  '.ogg',
]);

export const IGNORED_USB_DIRECTORIES = new Set([
  'system volume information',
  '$recycle.bin',
  'lost.dir',
  'android',
  '.spotlight-v100',
  '.trashes',
  '.fseventsd',
  '__macosx',
]);

export const QUICK_SONG_TAGS = ['常跳', '背面', '正面', '分解教学', '慢速', '热身'] as const;

export type UsbSongSyncStatus =
  | 'synced'
  | 'pending_add'
  | 'pending_rename'
  | 'pending_delete'
  | 'manual_only';

export interface UsbSongItem {
  id: string;
  /** 展示歌名（默认去扩展名，支持编辑） */
  title: string;
  /** U 盘物理文件名（含扩展名） */
  fileName: string;
  /** U 盘内相对目录（空字符串表示根目录） */
  relativeDir: string;
  /** 文件大小（字节） */
  size: number;
  /** 文件最后修改时间（ISO 字符串） */
  lastModified: string;
  /** 标签 */
  tags: string[];
  /** 备注 */
  note: string;
  /** 同步状态 */
  syncStatus: UsbSongSyncStatus;
  /** 当 syncStatus === 'pending_rename' 时，目标新文件名（含扩展名） */
  pendingFileName?: string;
  /** 当 syncStatus === 'pending_add' 时，可选关联的云端 R2 视频 key */
  sourceVideoKey?: string;
  /** 云端可播放媒体对象 key（存储在 R2 usb-media/ 前缀，不受 14 天清理影响） */
  mediaKey?: string;
  /** 云端媒体 MIME 类型（如 video/mp4、audio/mpeg） */
  mediaContentType?: string;
  /** 已上传云端媒体的字节大小（用于增量跳过重复上传） */
  mediaUploadedSize?: number;
  createdAt: string;
  updatedAt: string;
}

export interface UsbCatalogDocument {
  schemaVersion: 1;
  version: number;
  usbId: string;
  usbLabel: string;
  lastSyncedAt: string | null;
  updatedAt: string;
  songs: UsbSongItem[];
}

export interface UsbFingerprint {
  usbId: string;
  usbLabel: string;
  updatedAt: string;
}

export interface ScannedUsbFile {
  fileName: string;
  relativeDir: string;
  size: number;
  lastModified: string;
}

export interface UsbSyncRenameOp {
  songId: string;
  relativeDir: string;
  oldFileName: string;
  newFileName: string;
  songTitle: string;
}

export interface UsbSyncDeleteOp {
  songId: string;
  relativeDir: string;
  fileName: string;
  songTitle: string;
}

export interface UsbSyncAddOp {
  songId: string;
  relativeDir: string;
  fileName: string;
  songTitle: string;
  sourceVideoKey: string;
}

export interface UsbSyncAutoRenamedItem {
  songId: string;
  oldFileName: string;
  newFile: ScannedUsbFile;
}

export interface UsbSyncConflict {
  songId: string;
  songTitle: string;
  reason: string;
  kind: 'rename_source_missing' | 'rename_target_exists';
}

export interface UsbSyncPlan {
  /** Admin -> USB: 需要在 U 盘物理删除的文件 */
  pushDeletes: UsbSyncDeleteOp[];
  /** Admin -> USB: 需要在 U 盘物理重命名的文件 */
  pushRenames: UsbSyncRenameOp[];
  /** Admin -> USB: 需要从云端 R2 写入到 U 盘的文件 */
  pushAdds: UsbSyncAddOp[];
  /** Admin 标了 pending_delete，但 U 盘里本来就已经没有该文件（自动清理记录） */
  alreadyDeletedSongIds: string[];
  /** Admin 标了 pending_add 或 manual_only，但 U 盘里已找到同名文件（自动转为 synced） */
  matchedManualSongIds: Array<{ songId: string; file: ScannedUsbFile }>;
  /** USB -> Admin: U 盘新发现的歌曲 */
  pullAdded: ScannedUsbFile[];
  /** USB -> Admin: 上次同步在册、但 U 盘已不存在的歌曲 */
  pullRemoved: UsbSongItem[];
  /** USB -> Admin: 通过大小+修改时间推测为手工改名的歌曲 */
  pullAutoRenamed: UsbSyncAutoRenamedItem[];
  /** 需要提醒用户的冲突项 */
  conflicts: UsbSyncConflict[];
  /** 已一致且无需变更的歌曲数 */
  unchangedCount: number;
}

export function generateSongId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `song_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function isIgnoredUsbDirectory(dirName: string): boolean {
  const lower = dirName.trim().toLowerCase();
  if (!lower) return true;
  if (lower.startsWith('.')) return true;
  return IGNORED_USB_DIRECTORIES.has(lower);
}

export function isSupportedMediaFileName(fileName: string): boolean {
  if (!fileName || typeof fileName !== 'string') return false;
  const trimmed = fileName.trim();
  if (!trimmed || trimmed.startsWith('._') || trimmed.startsWith('.')) return false;
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return false;
  const ext = trimmed.slice(dotIdx).toLowerCase();
  return SUPPORTED_MEDIA_EXTENSIONS.has(ext);
}

export function stripFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx > 0) {
    return trimmed.slice(0, dotIdx);
  }
  return trimmed;
}

export function extractMediaExtension(fileName: string, fallback = '.mp4'): string {
  const trimmed = fileName.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
    return trimmed.slice(dotIdx).toLowerCase();
  }
  return fallback;
}

export function isAudioFileName(fileName: string): boolean {
  const ext = extractMediaExtension(fileName, '');
  return AUDIO_ONLY_EXTENSIONS.has(ext);
}

export function guessMediaContentType(fileName: string): string {
  const ext = extractMediaExtension(fileName, '.mp4');
  return MEDIA_MIME_MAP[ext] || 'video/mp4';
}

export function buildUsbMediaKey(songId: string, fileName: string): string {
  const safeId = songId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || generateSongId();
  const ext = extractMediaExtension(fileName, '.mp4');
  return `${USB_MEDIA_PREFIX}${safeId}${ext}`;
}

export function isValidUsbMediaKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  if (!key.startsWith(USB_MEDIA_PREFIX)) return false;
  if (key.length <= USB_MEDIA_PREFIX.length) return false;
  if (key.endsWith('/')) return false;
  if (key.includes('..') || key.includes('\\') || key.includes('\0')) return false;
  return true;
}

export function normalizeRelativeDir(dir: string): string {
  if (!dir || typeof dir !== 'string') return '';
  return dir
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

export function buildSongPathKey(relativeDir: string, fileName: string): string {
  const cleanDir = normalizeRelativeDir(relativeDir);
  const full = cleanDir ? `${cleanDir}/${fileName.trim()}` : fileName.trim();
  // Windows FAT32/exFAT/NTFS 文件名不区分大小写
  return full.toLowerCase();
}

export function sanitizeUsbFileName(rawTitleOrFileName: string, fallbackExt = '.mp4'): string {
  const trimmed = rawTitleOrFileName.trim();
  if (!trimmed) return '';
  const hasSupportedExt = isSupportedMediaFileName(trimmed);
  const ext = hasSupportedExt ? extractMediaExtension(trimmed, fallbackExt) : fallbackExt;
  const baseRaw = hasSupportedExt ? stripFileExtension(trimmed) : trimmed;
  const cleanBase = sanitizeDanceName(baseRaw);
  if (!cleanBase) return '';
  return `${cleanBase}${ext}`;
}

export function createEmptyUsbCatalog(usbLabel = '广场舞 U 盘 (E:\\)'): UsbCatalogDocument {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    version: 0,
    usbId: '',
    usbLabel,
    lastSyncedAt: null,
    updatedAt: now,
    songs: [],
  };
}

const VALID_STATUSES = new Set<UsbSongSyncStatus>([
  'synced',
  'pending_add',
  'pending_rename',
  'pending_delete',
  'manual_only',
]);

export function normalizeUsbSong(raw: unknown): UsbSongItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const fileName = typeof obj.fileName === 'string' ? obj.fileName.trim() : '';
  const title =
    typeof obj.title === 'string' && obj.title.trim()
      ? obj.title.trim()
      : stripFileExtension(fileName);
  if (!fileName && !title) return null;

  const finalFileName = fileName || `${sanitizeDanceName(title) || '未命名'}.mp4`;
  const now = new Date().toISOString();
  const statusRaw = obj.syncStatus as UsbSongSyncStatus;
  const syncStatus: UsbSongSyncStatus = VALID_STATUSES.has(statusRaw) ? statusRaw : 'synced';

  const tags = Array.isArray(obj.tags)
    ? Array.from(
        new Set(
          obj.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim())
            .filter(Boolean)
            .slice(0, 12)
        )
      )
    : [];

  const item: UsbSongItem = {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : generateSongId(),
    title: title.slice(0, 140),
    fileName: finalFileName.slice(0, 160),
    relativeDir: normalizeRelativeDir(typeof obj.relativeDir === 'string' ? obj.relativeDir : ''),
    size: typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size >= 0 ? obj.size : 0,
    lastModified:
      typeof obj.lastModified === 'string' && obj.lastModified.trim() ? obj.lastModified : now,
    tags,
    note: typeof obj.note === 'string' ? obj.note.trim().slice(0, 300) : '',
    syncStatus,
    createdAt: typeof obj.createdAt === 'string' && obj.createdAt.trim() ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt : now,
  };

  if (
    syncStatus === 'pending_rename' &&
    typeof obj.pendingFileName === 'string' &&
    obj.pendingFileName.trim()
  ) {
    item.pendingFileName = obj.pendingFileName.trim().slice(0, 160);
  }
  if (
    syncStatus === 'pending_add' &&
    typeof obj.sourceVideoKey === 'string' &&
    obj.sourceVideoKey.trim()
  ) {
    item.sourceVideoKey = obj.sourceVideoKey.trim();
  }
  if (isValidUsbMediaKey(obj.mediaKey)) {
    item.mediaKey = obj.mediaKey;
    if (typeof obj.mediaContentType === 'string' && obj.mediaContentType.trim()) {
      item.mediaContentType = obj.mediaContentType.trim().slice(0, 80);
    }
    if (
      typeof obj.mediaUploadedSize === 'number' &&
      Number.isFinite(obj.mediaUploadedSize) &&
      obj.mediaUploadedSize > 0
    ) {
      item.mediaUploadedSize = obj.mediaUploadedSize;
    }
  }

  return item;
}

export function normalizeCatalogDocument(raw: unknown): UsbCatalogDocument {
  if (!raw || typeof raw !== 'object') {
    return createEmptyUsbCatalog();
  }
  const obj = raw as Record<string, unknown>;
  const now = new Date().toISOString();
  const songsRaw = Array.isArray(obj.songs) ? obj.songs : [];
  const songs: UsbSongItem[] = [];
  const seenIds = new Set<string>();
  for (const item of songsRaw) {
    const normalized = normalizeUsbSong(item);
    if (normalized && !seenIds.has(normalized.id)) {
      seenIds.add(normalized.id);
      songs.push(normalized);
    }
  }

  return {
    schemaVersion: 1,
    version:
      typeof obj.version === 'number' && Number.isInteger(obj.version) && obj.version >= 0
        ? obj.version
        : 0,
    usbId: typeof obj.usbId === 'string' ? obj.usbId.trim().slice(0, 80) : '',
    usbLabel:
      typeof obj.usbLabel === 'string' && obj.usbLabel.trim()
        ? obj.usbLabel.trim().slice(0, 80)
        : '广场舞 U 盘 (E:\\)',
    lastSyncedAt:
      typeof obj.lastSyncedAt === 'string' && obj.lastSyncedAt.trim() ? obj.lastSyncedAt : null,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt : now,
    songs,
  };
}

export function countPendingOps(songs: UsbSongItem[]): number {
  return songs.filter(
    (s) =>
      s.syncStatus === 'pending_add' ||
      s.syncStatus === 'pending_rename' ||
      s.syncStatus === 'pending_delete'
  ).length;
}

/**
 * 三路对账核心算法：对比「云端曲库账本（含离线待同步操作）」与「U 盘当前真实文件扫描结果」
 */
export function computeUsbSyncPlan(
  catalog: UsbCatalogDocument,
  scannedFiles: ScannedUsbFile[]
): UsbSyncPlan {
  const scannedMap = new Map<string, ScannedUsbFile>();
  for (const f of scannedFiles) {
    const cleanFile: ScannedUsbFile = {
      fileName: f.fileName.trim(),
      relativeDir: normalizeRelativeDir(f.relativeDir),
      size: Math.max(0, Number(f.size) || 0),
      lastModified: f.lastModified || new Date().toISOString(),
    };
    scannedMap.set(buildSongPathKey(cleanFile.relativeDir, cleanFile.fileName), cleanFile);
  }

  const matchedScannedKeys = new Set<string>();
  const pushDeletes: UsbSyncDeleteOp[] = [];
  const pushRenames: UsbSyncRenameOp[] = [];
  const pushAdds: UsbSyncAddOp[] = [];
  const alreadyDeletedSongIds: string[] = [];
  const matchedManualSongIds: Array<{ songId: string; file: ScannedUsbFile }> = [];
  const pullRemovedCandidates: UsbSongItem[] = [];
  const conflicts: UsbSyncConflict[] = [];
  let unchangedCount = 0;

  for (const song of catalog.songs) {
    const pathKey = buildSongPathKey(song.relativeDir, song.fileName);
    const physical = scannedMap.get(pathKey);

    if (song.syncStatus === 'pending_delete') {
      if (physical) {
        matchedScannedKeys.add(pathKey);
        pushDeletes.push({
          songId: song.id,
          relativeDir: song.relativeDir,
          fileName: physical.fileName,
          songTitle: song.title,
        });
      } else {
        alreadyDeletedSongIds.push(song.id);
      }
      continue;
    }

    if (song.syncStatus === 'pending_rename' && song.pendingFileName) {
      const targetKey = buildSongPathKey(song.relativeDir, song.pendingFileName);
      if (physical) {
        matchedScannedKeys.add(pathKey);
        if (targetKey !== pathKey && scannedMap.has(targetKey)) {
          conflicts.push({
            songId: song.id,
            songTitle: song.title,
            kind: 'rename_target_exists',
            reason: `U 盘中已存在同名文件「${song.pendingFileName}」，无法将「${song.fileName}」重命名为该名称`,
          });
        } else {
          pushRenames.push({
            songId: song.id,
            relativeDir: song.relativeDir,
            oldFileName: physical.fileName,
            newFileName: song.pendingFileName,
            songTitle: song.title,
          });
        }
      } else if (scannedMap.has(targetKey)) {
        // 用户已经在 U 盘上手动改好了同样的名字
        matchedScannedKeys.add(targetKey);
        matchedManualSongIds.push({ songId: song.id, file: scannedMap.get(targetKey)! });
      } else {
        conflicts.push({
          songId: song.id,
          songTitle: song.title,
          kind: 'rename_source_missing',
          reason: `原文件「${song.fileName}」已不在 U 盘中，无法执行待改名操作`,
        });
      }
      continue;
    }

    if (song.syncStatus === 'pending_add') {
      if (physical) {
        matchedScannedKeys.add(pathKey);
        matchedManualSongIds.push({ songId: song.id, file: physical });
      } else if (song.sourceVideoKey) {
        pushAdds.push({
          songId: song.id,
          relativeDir: song.relativeDir,
          fileName: song.fileName,
          songTitle: song.title,
          sourceVideoKey: song.sourceVideoKey,
        });
      }
      continue;
    }

    if (song.syncStatus === 'manual_only') {
      if (physical) {
        matchedScannedKeys.add(pathKey);
        matchedManualSongIds.push({ songId: song.id, file: physical });
      }
      continue;
    }

    // syncStatus === 'synced'
    if (physical) {
      matchedScannedKeys.add(pathKey);
      unchangedCount += 1;
    } else {
      pullRemovedCandidates.push(song);
    }
  }

  // 未被任何现有记录匹配到的 U 盘文件
  const unmatchedPhysical: ScannedUsbFile[] = [];
  for (const [key, file] of scannedMap.entries()) {
    if (!matchedScannedKeys.has(key)) {
      unmatchedPhysical.push(file);
    }
  }

  // 智能匹配手工重命名：同目录 + 完全一致的字节大小 (>0) + 修改时间误差 <= 4 秒（兼容 FAT32 2 秒精度）
  const pullAutoRenamed: UsbSyncAutoRenamedItem[] = [];
  const usedUnmatchedIndices = new Set<number>();
  const pullRemoved: UsbSongItem[] = [];

  for (const missingSong of pullRemovedCandidates) {
    const missingMs = new Date(missingSong.lastModified).getTime();
    let matchedIdx = -1;

    if (missingSong.size > 0 && Number.isFinite(missingMs)) {
      for (let i = 0; i < unmatchedPhysical.length; i += 1) {
        if (usedUnmatchedIndices.has(i)) continue;
        const cand = unmatchedPhysical[i];
        if (
          cand.relativeDir === missingSong.relativeDir &&
          cand.size === missingSong.size &&
          Math.abs(new Date(cand.lastModified).getTime() - missingMs) <= 4000
        ) {
          matchedIdx = i;
          break;
        }
      }
    }

    if (matchedIdx !== -1) {
      usedUnmatchedIndices.add(matchedIdx);
      pullAutoRenamed.push({
        songId: missingSong.id,
        oldFileName: missingSong.fileName,
        newFile: unmatchedPhysical[matchedIdx],
      });
    } else {
      pullRemoved.push(missingSong);
    }
  }

  const pullAdded = unmatchedPhysical.filter((_, idx) => !usedUnmatchedIndices.has(idx));

  return {
    pushDeletes,
    pushRenames,
    pushAdds,
    alreadyDeletedSongIds,
    matchedManualSongIds,
    pullAdded,
    pullRemoved,
    pullAutoRenamed,
    conflicts,
    unchangedCount,
  };
}

export interface ApplySyncExecutionInput {
  catalog: UsbCatalogDocument;
  scannedFiles: ScannedUsbFile[];
  plan: UsbSyncPlan;
  executedDeleteIds: Set<string>;
  executedRenameIds: Set<string>;
  executedAddResults: Map<string, { size: number; lastModified: string }>;
  acceptPullAdded: boolean;
  acceptPullRemoved: boolean;
  acceptAutoRenamed: boolean;
  usbId?: string;
  usbLabel?: string;
}

/**
 * 将已确认执行的物理同步结果合并回曲库文档，返回最新的 songs 与同步时间
 */
export function applySyncExecutionToCatalog(
  input: ApplySyncExecutionInput
): UsbCatalogDocument {
  const now = new Date().toISOString();
  const scannedMap = new Map<string, ScannedUsbFile>();
  for (const f of input.scannedFiles) {
    scannedMap.set(buildSongPathKey(f.relativeDir, f.fileName), {
      ...f,
      relativeDir: normalizeRelativeDir(f.relativeDir),
    });
  }

  const alreadyDeletedSet = new Set(input.plan.alreadyDeletedSongIds);
  const matchedManualMap = new Map(
    input.plan.matchedManualSongIds.map((m) => [m.songId, m.file])
  );
  const autoRenamedMap = new Map(
    input.plan.pullAutoRenamed.map((r) => [r.songId, r.newFile])
  );
  const pullRemovedSet = new Set(input.plan.pullRemoved.map((s) => s.id));

  const nextSongs: UsbSongItem[] = [];

  for (const song of input.catalog.songs) {
    // 1. 已物理删除或原本就不存在的 pending_delete -> 移除记录
    if (input.executedDeleteIds.has(song.id) || alreadyDeletedSet.has(song.id)) {
      continue;
    }

    // 2. 已从 U 盘移除且用户确认同步移除
    if (input.acceptPullRemoved && pullRemovedSet.has(song.id)) {
      continue;
    }

    // 3. 已执行物理重命名
    if (input.executedRenameIds.has(song.id) && song.pendingFileName) {
      const nextTitle =
        song.title === stripFileExtension(song.fileName)
          ? stripFileExtension(song.pendingFileName)
          : song.title;
      nextSongs.push({
        ...song,
        title: nextTitle,
        fileName: song.pendingFileName,
        syncStatus: 'synced',
        pendingFileName: undefined,
        updatedAt: now,
      });
      continue;
    }

    // 4. 已从 R2 写入到 U 盘
    if (input.executedAddResults.has(song.id)) {
      const info = input.executedAddResults.get(song.id)!;
      nextSongs.push({
        ...song,
        size: info.size,
        lastModified: info.lastModified,
        syncStatus: 'synced',
        sourceVideoKey: undefined,
        updatedAt: now,
      });
      continue;
    }

    // 5. 手工条目/待改名/待添加在 U 盘中已找到对应文件
    if (matchedManualMap.has(song.id)) {
      const f = matchedManualMap.get(song.id)!;
      nextSongs.push({
        ...song,
        fileName: f.fileName,
        relativeDir: f.relativeDir,
        size: f.size,
        lastModified: f.lastModified,
        syncStatus: 'synced',
        pendingFileName: undefined,
        sourceVideoKey: undefined,
        updatedAt: now,
      });
      continue;
    }

    // 6. 自动识别为手工重命名
    if (input.acceptAutoRenamed && autoRenamedMap.has(song.id)) {
      const newFile = autoRenamedMap.get(song.id)!;
      const shouldUpdateTitle = song.title === stripFileExtension(song.fileName);
      nextSongs.push({
        ...song,
        title: shouldUpdateTitle ? stripFileExtension(newFile.fileName) : song.title,
        fileName: newFile.fileName,
        relativeDir: newFile.relativeDir,
        size: newFile.size,
        lastModified: newFile.lastModified,
        syncStatus: 'synced',
        updatedAt: now,
      });
      continue;
    }

    // 7. 普通已同步歌曲：刷新物理体积/修改时间
    const physical = scannedMap.get(buildSongPathKey(song.relativeDir, song.fileName));
    if (physical && song.syncStatus === 'synced') {
      nextSongs.push({
        ...song,
        fileName: physical.fileName,
        size: physical.size,
        lastModified: physical.lastModified,
      });
      continue;
    }

    nextSongs.push(song);
  }

  // 8. 拉取 U 盘新增歌曲
  if (input.acceptPullAdded) {
    for (const file of input.plan.pullAdded) {
      const cleanDir = normalizeRelativeDir(file.relativeDir);
      nextSongs.push({
        id: generateSongId(),
        title: stripFileExtension(file.fileName),
        fileName: file.fileName,
        relativeDir: cleanDir,
        size: file.size,
        lastModified: file.lastModified,
        tags: [],
        note: '',
        syncStatus: 'synced',
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  // 按最后修改时间倒序排列，最新歌曲排在前面
  nextSongs.sort((a, b) => {
    const tA = new Date(a.lastModified).getTime() || 0;
    const tB = new Date(b.lastModified).getTime() || 0;
    return tB - tA;
  });

  return {
    ...input.catalog,
    usbId: input.usbId || input.catalog.usbId,
    usbLabel: input.usbLabel || input.catalog.usbLabel,
    lastSyncedAt: now,
    updatedAt: now,
    songs: nextSongs,
  };
}

/**
 * 规范化歌名用于防重检索（去除前导序号如 "4."、去扩展名、去 _(2) 后缀、去标点空格）
 */
export function normalizeSongNameForMatch(raw: string): string {
  return stripFileExtension(raw)
    .replace(/^\d+[\s._、-]+/, '')
    .replace(/_\(\d+\)$/, '')
    .replace(/[\s_\-—·,，。!！?？()（）【】[\]:：/\\]+/g, '')
    .toLowerCase()
    .trim();
}

/**
 * 检索 U 盘曲库中与用户输入名称相似的已有歌曲（用于长辈上传页温和防重提示）
 */
export function findDuplicateUsbSongs(
  queryName: string,
  songs: UsbSongItem[],
  limit = 4
): UsbSongItem[] {
  const normQuery = normalizeSongNameForMatch(queryName);
  if (normQuery.length < 2) return [];

  const matches: Array<{ song: UsbSongItem; score: number }> = [];
  for (const song of songs) {
    if (song.syncStatus === 'pending_delete') continue;
    const normTitle = normalizeSongNameForMatch(song.title);
    const normFile = normalizeSongNameForMatch(song.pendingFileName || song.fileName);
    if (!normTitle && !normFile) continue;

    let score = 0;
    if (normTitle === normQuery || normFile === normQuery) {
      score = 100;
    } else if (
      (normTitle && (normTitle.includes(normQuery) || normQuery.includes(normTitle))) ||
      (normFile && (normFile.includes(normQuery) || normQuery.includes(normFile)))
    ) {
      score = 60;
    }

    if (score > 0) {
      matches.push({ song, score });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((m) => m.song);
}
