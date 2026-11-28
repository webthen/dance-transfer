import { jsonResponse, type Env } from '../../server/env';
import {
  USB_CATALOG_OBJECT_KEY,
  createEmptyUsbCatalog,
  normalizeCatalogDocument,
  type UsbCatalogDocument,
} from '../../shared/usb-catalog';

async function loadCatalogFromBucket(bucket: R2Bucket): Promise<UsbCatalogDocument> {
  if (!bucket) {
    throw new Error('服务端未绑定 R2 存储桶 (BUCKET)');
  }
  const obj = await bucket.get(USB_CATALOG_OBJECT_KEY);
  if (!obj) {
    return createEmptyUsbCatalog();
  }
  try {
    const text = await obj.text();
    const parsed = JSON.parse(text) as unknown;
    return normalizeCatalogDocument(parsed);
  } catch {
    return createEmptyUsbCatalog();
  }
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { env } = context;
  const catalog = await loadCatalogFromBucket(env.BUCKET);
  return jsonResponse(catalog, 200);
};

export const onRequestPut: PagesFunction<Env> = async (context) => {
  const { request, env } = context;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: '请求体格式不正确（需为 JSON）' }, 400);
  }

  const current = await loadCatalogFromBucket(env.BUCKET);
  const expectedVersion =
    typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined;

  if (expectedVersion !== undefined && expectedVersion !== current.version) {
    return jsonResponse(
      {
        error: '曲库已被其他设备更新，请先刷新后再保存',
        code: 'VERSION_CONFLICT',
        currentCatalog: current,
      },
      409
    );
  }

  const incoming = normalizeCatalogDocument(body);
  const now = new Date().toISOString();
  const nextCatalog: UsbCatalogDocument = {
    ...incoming,
    schemaVersion: 1,
    version: current.version + 1,
    updatedAt: now,
  };

  const payloadBytes = new TextEncoder().encode(JSON.stringify(nextCatalog, null, 2));
  await env.BUCKET.put(USB_CATALOG_OBJECT_KEY, payloadBytes, {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
    },
  });

  return jsonResponse(nextCatalog, 200);
};
