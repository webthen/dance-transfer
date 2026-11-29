import type {
  DownloadUrlResponse,
  UploadUrlRequest,
  UploadUrlResponse,
  VideoItem,
} from '../../shared/dance';
import type {
  ScannedUsbFile,
  UsbCatalogDocument,
  UsbFingerprint,
} from '../../shared/usb-catalog';
import { promptForAccessPin } from './auth-modal';
import { getStoredPin } from './storage';
import { ref } from 'vue';

export const storageLimitGbRef = ref<number>(7.0);
export const usbMediaTotalBytesRef = ref<number>(0);

export class PinCancelledError extends Error {
  constructor(message = '未输入访问口令') {
    super(message);
    this.name = 'PinCancelledError';
  }
}

export class CatalogConflictError extends Error {
  public currentCatalog: UsbCatalogDocument;

  constructor(message: string, currentCatalog: UsbCatalogDocument) {
    super(message);
    this.name = 'CatalogConflictError';
    this.currentCatalog = currentCatalog;
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  let pin = getStoredPin();

  if (!pin) {
    const entered = await promptForAccessPin('');
    if (!entered) {
      throw new PinCancelledError();
    }
    pin = entered;
  }

  // 当后端返回 401 Unauthorized 时，弹窗提示重新输入口令并自动重试请求
  while (true) {
    const headers = new Headers(init.headers || {});
    headers.set('x-access-pin', pin);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await fetch(path, {
      ...init,
      headers,
    });

    if (response.status === 401) {
      const nextPin = await promptForAccessPin('口令不正确，请重新输入正确的访问口令');
      if (!nextPin) {
        throw new PinCancelledError();
      }
      pin = nextPin;
      continue;
    }

    const limitHeader = response.headers.get('x-storage-limit-gb');
    if (limitHeader) {
      const parsed = parseFloat(limitHeader);
      if (Number.isFinite(parsed) && parsed > 0) {
        storageLimitGbRef.value = parsed;
      }
    }

    const usbMediaBytesHeader = response.headers.get('x-usb-media-bytes');
    if (usbMediaBytesHeader !== null) {
      const parsedBytes = Number(usbMediaBytesHeader);
      if (Number.isFinite(parsedBytes) && parsedBytes >= 0) {
        usbMediaTotalBytesRef.value = parsedBytes;
      }
    }

    let payload: unknown = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      payload = await response.json();
    } else {
      const text = await response.text();
      payload = text ? { error: text } : null;
    }

    if (!response.ok) {
      if (
        response.status === 409 &&
        payload &&
        typeof payload === 'object' &&
        'code' in payload &&
        payload.code === 'VERSION_CONFLICT' &&
        'currentCatalog' in payload
      ) {
        const msg =
          'error' in payload && typeof payload.error === 'string'
            ? payload.error
            : '曲库已被其他设备更新，请刷新后再试';
        throw new CatalogConflictError(msg, payload.currentCatalog as UsbCatalogDocument);
      }

      const errMsg =
        payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
          ? payload.error
          : `请求失败 (HTTP ${response.status})`;
      throw new Error(errMsg);
    }

    return payload as T;
  }
}

export function requestUploadUrl(data: UploadUrlRequest): Promise<UploadUrlResponse> {
  return apiFetch<UploadUrlResponse>('/api/upload-url', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export function fetchVideoList(): Promise<VideoItem[]> {
  return apiFetch<VideoItem[]>('/api/videos', {
    method: 'GET',
  });
}

export function requestDownloadUrl(key: string): Promise<DownloadUrlResponse> {
  const params = new URLSearchParams({ key });
  return apiFetch<DownloadUrlResponse>(`/api/download-url?${params.toString()}`, {
    method: 'GET',
  });
}

export function deleteVideos(keys: string[]): Promise<{ success: boolean; deletedCount: number }> {
  return apiFetch<{ success: boolean; deletedCount: number }>('/api/videos', {
    method: 'DELETE',
    body: JSON.stringify({ keys }),
  });
}

export function fetchUsbCatalog(): Promise<UsbCatalogDocument> {
  return apiFetch<UsbCatalogDocument>('/api/usb-catalog', {
    method: 'GET',
  });
}

export function saveUsbCatalog(
  catalog: UsbCatalogDocument,
  expectedVersion: number
): Promise<UsbCatalogDocument> {
  return apiFetch<UsbCatalogDocument>('/api/usb-catalog', {
    method: 'PUT',
    body: JSON.stringify({
      ...catalog,
      expectedVersion,
    }),
  });
}

export interface LocalUsbStatusResponse {
  available: boolean;
  defaultDir: string;
  defaultDirExists: boolean;
}

export interface LocalUsbScanResponse {
  exists: boolean;
  dirPath: string;
  fingerprint: UsbFingerprint | null;
  files: ScannedUsbFile[];
}

export interface LocalUsbApplyResponse {
  executedDeleteIds: string[];
  executedRenameIds: string[];
  executedAdds: Array<{ songId: string; size: number; lastModified: string }>;
  errors: string[];
}

export async function fetchLocalUsbStatus(): Promise<LocalUsbStatusResponse | null> {
  try {
    return await apiFetch<LocalUsbStatusResponse>('/api/local-usb/status', {
      method: 'GET',
    });
  } catch {
    return null;
  }
}

export function scanLocalUsb(dirPath: string): Promise<LocalUsbScanResponse> {
  return apiFetch<LocalUsbScanResponse>('/api/local-usb/scan', {
    method: 'POST',
    body: JSON.stringify({ dirPath }),
  });
}

export function applyLocalUsbSync(payload: {
  dirPath: string;
  deletes: Array<{ songId: string; relativeDir: string; fileName: string }>;
  renames: Array<{ songId: string; relativeDir: string; oldFileName: string; newFileName: string }>;
  adds: Array<{ songId: string; relativeDir: string; fileName: string; sourceVideoKey: string }>;
  fingerprint?: UsbFingerprint;
}): Promise<LocalUsbApplyResponse> {
  return apiFetch<LocalUsbApplyResponse>('/api/local-usb/apply', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export interface UsbMediaUploadUrlResponse {
  uploadUrl: string;
  mediaKey: string;
  contentType: string;
}

export function requestUsbMediaUploadUrl(payload: {
  songId: string;
  fileName: string;
  fileSize: number;
  contentType?: string;
}): Promise<UsbMediaUploadUrlResponse> {
  return apiFetch<UsbMediaUploadUrlResponse>('/api/usb-media/upload-url', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function deleteUsbMediaObjects(
  keys: string[]
): Promise<{ success: boolean; deletedCount: number }> {
  return apiFetch<{ success: boolean; deletedCount: number }>('/api/usb-media/objects', {
    method: 'DELETE',
    body: JSON.stringify({ keys }),
  });
}

export function buildUsbMediaStreamUrl(mediaKey: string): string {
  const pin = getStoredPin() || '';
  const params = new URLSearchParams({ key: mediaKey });
  if (pin) params.set('pin', pin);
  return `/api/usb-media/stream?${params.toString()}`;
}

/**
 * 使用 XMLHttpRequest 直传文件到 Cloudflare R2 Presigned PUT URL，并实时回调上传进度
 */
export function uploadVideoDirectToR2(options: {
  uploadUrl: string;
  file: File;
  contentType: string;
  onProgress: (percent: number, loadedBytes: number, totalBytes: number) => void;
}): { promise: Promise<void>; abort: () => void } {
  const xhr = new XMLHttpRequest();

  const promise = new Promise<void>((resolve, reject) => {
    xhr.open('PUT', options.uploadUrl, true);
    xhr.setRequestHeader('Content-Type', options.contentType);

    xhr.upload.onprogress = (event: ProgressEvent) => {
      if (event.lengthComputable && event.total > 0) {
        const percent = Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100)));
        options.onProgress(percent, event.loaded, event.total);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        options.onProgress(100, options.file.size, options.file.size);
        resolve();
      } else {
        reject(new Error(`视频上传未成功（存储返回码 ${xhr.status}），请点击重试`));
      }
    };

    xhr.onerror = () => {
      reject(new Error('网络信号不稳定或连接中断，请检查网络后点击重试'));
    };

    xhr.onabort = () => {
      reject(new Error('上传已取消'));
    };

    xhr.send(options.file);
  });

  return {
    promise,
    abort: () => xhr.abort(),
  };
}
