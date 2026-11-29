import { jsonResponse, type Env } from '../../../server/env';
import { isValidUsbMediaKey } from '../../../shared/usb-catalog';

export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const { request, env } = context;

  let body: { keys?: unknown };
  try {
    body = (await request.json()) as { keys?: unknown };
  } catch {
    return jsonResponse({ error: '请求体格式不正确（需为 JSON）' }, 400);
  }

  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    return jsonResponse({ error: '请提供要删除的媒体 keys 数组' }, 400);
  }

  const validKeys: string[] = [];
  for (const key of body.keys) {
    if (!isValidUsbMediaKey(key)) {
      return jsonResponse({ error: '仅允许删除 usb-media/ 目录下的媒体文件' }, 400);
    }
    validKeys.push(key);
  }

  const CHUNK_SIZE = 1000;
  for (let i = 0; i < validKeys.length; i += CHUNK_SIZE) {
    await env.BUCKET.delete(validKeys.slice(i, i + CHUNK_SIZE));
  }

  return jsonResponse({
    success: true,
    deletedCount: validKeys.length,
  });
};
