import {
  USB_FINGERPRINT_FILE,
  isIgnoredUsbDirectory,
  isSupportedMediaFileName,
  normalizeRelativeDir,
  type ScannedUsbFile,
  type UsbFingerprint,
} from '../../shared/usb-catalog';

const IDB_NAME = 'mom_dance_usb_handles';
const IDB_STORE = 'handles';
const LAST_HANDLE_KEY = 'last_usb_directory';

export interface DirectoryHandleLike {
  name: string;
  kind: 'directory';
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  queryPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
}

export interface FileHandleLike {
  name: string;
  kind: 'file';
  getFile(): Promise<File>;
  createWritable(): Promise<FileSystemWritableFileStream>;
  move?(newName: string): Promise<void>;
}

export function isFileSystemAccessSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('无法打开 IndexedDB'));
  });
}

export async function saveLastDirectoryHandle(handle: DirectoryHandleLike): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(handle, LAST_HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // IndexedDB 不可用时静默忽略
  }
}

export async function loadLastDirectoryHandle(): Promise<DirectoryHandleLike | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await openHandleDb();
    const result = await new Promise<DirectoryHandleLike | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(LAST_HANDLE_KEY);
      req.onsuccess = () => resolve((req.result as DirectoryHandleLike) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

export async function ensureReadWritePermission(handle: DirectoryHandleLike): Promise<boolean> {
  if (typeof handle.queryPermission === 'function') {
    const current = await handle.queryPermission({ mode: 'readwrite' });
    if (current === 'granted') return true;
  }
  if (typeof handle.requestPermission === 'function') {
    const granted = await handle.requestPermission({ mode: 'readwrite' });
    return granted === 'granted';
  }
  return true;
}

export async function pickUsbDirectory(): Promise<DirectoryHandleLike> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<DirectoryHandleLike>;
    }
  ).showDirectoryPicker;

  if (!picker) {
    throw new Error('当前浏览器不支持直接连接 U 盘文件夹，请使用桌面版 Chrome/Edge，或使用下方「选择文件导入」');
  }

  try {
    const handle = await picker({ mode: 'readwrite', id: 'mom-dance-usb' });
    await saveLastDirectoryHandle(handle);
    return handle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('CANCELLED');
    }
    if (err instanceof DOMException && err.name === 'SecurityError') {
      throw new Error(
        '浏览器安全限制无法直接授权整个盘符根目录（如 E:\\）。建议：① 在本机开发环境点「直读 E:\\」；② 或点「选择文件导入」进 E:\\ 按 Ctrl+A 全选；③ 或在 U 盘建一个子文件夹（如 E:\\广场舞）后再选。'
      );
    }
    throw err;
  }
}

export async function readUsbFingerprintFromHandle(
  rootHandle: DirectoryHandleLike
): Promise<UsbFingerprint | null> {
  try {
    const fileHandle = await rootHandle.getFileHandle(USB_FINGERPRINT_FILE);
    const file = await fileHandle.getFile();
    const text = await file.text();
    const parsed = JSON.parse(text) as Partial<UsbFingerprint>;
    if (parsed && typeof parsed.usbId === 'string' && parsed.usbId.trim()) {
      return {
        usbId: parsed.usbId.trim(),
        usbLabel: typeof parsed.usbLabel === 'string' ? parsed.usbLabel : rootHandle.name,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeUsbFingerprintToHandle(
  rootHandle: DirectoryHandleLike,
  fingerprint: UsbFingerprint
): Promise<void> {
  try {
    const fileHandle = await rootHandle.getFileHandle(USB_FINGERPRINT_FILE, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify(fingerprint, null, 2));
    await writable.close();
  } catch {
    // 写指纹失败不阻塞主流程
  }
}

export async function scanDirectoryHandle(
  rootHandle: DirectoryHandleLike
): Promise<ScannedUsbFile[]> {
  const results: ScannedUsbFile[] = [];

  const walk = async (dirHandle: DirectoryHandleLike, relDir: string) => {
    for await (const [name, entry] of dirHandle.entries()) {
      if (entry.kind === 'directory') {
        if (isIgnoredUsbDirectory(name)) continue;
        const nextRel = relDir ? `${relDir}/${name}` : name;
        await walk(entry as unknown as DirectoryHandleLike, nextRel);
      } else if (entry.kind === 'file') {
        if (!isSupportedMediaFileName(name)) continue;
        try {
          const file = await (entry as unknown as FileHandleLike).getFile();
          results.push({
            fileName: file.name,
            relativeDir: relDir,
            size: file.size,
            lastModified: new Date(file.lastModified).toISOString(),
          });
        } catch {
          // 跳过不可读文件
        }
      }
    }
  };

  await walk(rootHandle, '');
  return results;
}

/**
 * 兜底扫描：支持 <input type="file" multiple> 或 <input type="file" webkitdirectory>
 */
export function scanBrowserFileList(fileList: FileList | File[]): ScannedUsbFile[] {
  const files = Array.from(fileList);
  const results: ScannedUsbFile[] = [];

  for (const file of files) {
    if (!isSupportedMediaFileName(file.name)) continue;
    const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    let relativeDir = '';
    if (rawRel && rawRel.includes('/')) {
      const parts = rawRel.split('/').filter(Boolean);
      // 去掉最外层选中目录名和末尾文件名
      if (parts.length > 2) {
        const innerDirs = parts.slice(1, -1);
        if (innerDirs.some((d) => isIgnoredUsbDirectory(d))) continue;
        relativeDir = normalizeRelativeDir(innerDirs.join('/'));
      }
    }
    results.push({
      fileName: file.name,
      relativeDir,
      size: file.size,
      lastModified: new Date(file.lastModified || Date.now()).toISOString(),
    });
  }

  return results;
}

async function resolveSubDirectory(
  rootHandle: DirectoryHandleLike,
  relativeDir: string,
  create = false
): Promise<DirectoryHandleLike> {
  const cleanDir = normalizeRelativeDir(relativeDir);
  if (!cleanDir) return rootHandle;
  let curr = rootHandle;
  for (const seg of cleanDir.split('/')) {
    curr = await curr.getDirectoryHandle(seg, { create });
  }
  return curr;
}

export async function deleteFileInDirectory(
  rootHandle: DirectoryHandleLike,
  relativeDir: string,
  fileName: string
): Promise<void> {
  const targetDir = await resolveSubDirectory(rootHandle, relativeDir, false);
  await targetDir.removeEntry(fileName);
}

export async function renameFileInDirectory(
  rootHandle: DirectoryHandleLike,
  relativeDir: string,
  oldFileName: string,
  newFileName: string
): Promise<void> {
  const targetDir = await resolveSubDirectory(rootHandle, relativeDir, false);
  const fileHandle = await targetDir.getFileHandle(oldFileName);

  if (typeof fileHandle.move === 'function') {
    await fileHandle.move(newFileName);
    return;
  }

  // 降级：流式复制 + 大小校验 + 删除旧文件
  const oldFile = await fileHandle.getFile();
  const newHandle = await targetDir.getFileHandle(newFileName, { create: true });
  const writable = await newHandle.createWritable();
  await oldFile.stream().pipeTo(writable);
  const verifyFile = await newHandle.getFile();
  if (verifyFile.size !== oldFile.size) {
    throw new Error(`重命名校验失败（复制后大小不一致），已保留原文件「${oldFileName}」`);
  }
  await targetDir.removeEntry(oldFileName);
}

export async function writeUrlFileToDirectory(
  rootHandle: DirectoryHandleLike,
  relativeDir: string,
  fileName: string,
  downloadUrl: string
): Promise<{ size: number; lastModified: string }> {
  const res = await fetch(downloadUrl);
  if (!res.ok) {
    throw new Error(`下载云端视频失败 (HTTP ${res.status})`);
  }
  const targetDir = await resolveSubDirectory(rootHandle, relativeDir, true);
  const fileHandle = await targetDir.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();

  if (res.body) {
    await res.body.pipeTo(writable);
  } else {
    const buf = await res.arrayBuffer();
    await writable.write(buf);
    await writable.close();
  }

  const savedFile = await fileHandle.getFile();
  return {
    size: savedFile.size,
    lastModified: new Date(savedFile.lastModified || Date.now()).toISOString(),
  };
}
