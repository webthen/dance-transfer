import { jsonResponse, type Env } from '../../../server/env';
import { createPresignedUploadUrl, listAllObjectsByPrefix } from '../../../server/r2';
import { MAX_FILE_SIZE_BYTES, OVERSIZE_ERROR_MESSAGE, VIDEO_PREFIX } from '../../../shared/dance';
import {
  USB_MEDIA_PREFIX,
  buildUsbMediaKey,
  guessMediaContentType,
} from '../../../shared/usb-catalog';

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context;

  let body: {
    songId?: unknown;
    fileName?: unknown;
    fileSize?: unknown;
    contentType?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonResponse({ error: '请求体格式不正确（需为 JSON）' }, 400);
  }

  const songId = typeof body.songId === 'string' ? body.songId.trim() : '';
  const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
  const fileSize = Number(body.fileSize);

  if (!songId || !fileName) {
    return jsonResponse({ error: '缺少必要参数 songId 或 fileName' }, 400);
  }
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return jsonResponse({ error: '媒体文件大小无效' }, 400);
  }
  if (fileSize > MAX_FILE_SIZE_BYTES) {
    return jsonResponse({ error: OVERSIZE_ERROR_MESSAGE }, 400);
  }

  const contentType =
    typeof body.contentType === 'string' && body.contentType.trim()
      ? body.contentType.trim()
      : guessMediaContentType(fileName);

  const mediaKey = buildUsbMediaKey(songId, fileName);

  // 统计全桶（videos/ + usb-media/）占用，严格保护 7GB 安全硬上限
  const [videoObjs, mediaObjs] = await Promise.all([
    listAllObjectsByPrefix(env.BUCKET, VIDEO_PREFIX),
    listAllObjectsByPrefix(env.BUCKET, USB_MEDIA_PREFIX),
  ]);
  const existingTarget = mediaObjs.find((o) => o.key === mediaKey);
  const currentTotalBytes =
    videoObjs.reduce((acc, o) => acc + (o.size || 0), 0) +
    mediaObjs.reduce((acc, o) => acc + (o.size || 0), 0) -
    (existingTarget?.size || 0);

  const maxStorageGb =
    Number(env.MAX_TOTAL_STORAGE_GB) > 0 ? Number(env.MAX_TOTAL_STORAGE_GB) : 7.0;
  const maxStorageBytes = maxStorageGb * 1024 * 1024 * 1024;

  if (currentTotalBytes + fileSize > maxStorageBytes) {
    const usedGb = (currentTotalBytes / (1024 * 1024 * 1024)).toFixed(2);
    return jsonResponse(
      {
        error: `云端存储空间接近上限（当前已用 ${usedGb}GB / ${maxStorageGb}GB 安全限额），请先清理旧文件后再上传`,
      },
      400
    );
  }

  const uploadUrl = await createPresignedUploadUrl(env, mediaKey, contentType);

  return jsonResponse({
    uploadUrl,
    mediaKey,
    contentType,
  });
};
