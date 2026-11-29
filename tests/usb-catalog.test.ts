import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createServer } from 'vite';
import {
  USB_CATALOG_OBJECT_KEY,
  applySyncExecutionToCatalog,
  computeUsbSyncPlan,
  createEmptyUsbCatalog,
  findDuplicateUsbSongs,
  isIgnoredUsbDirectory,
  isSupportedMediaFileName,
  sanitizeUsbFileName,
  type ScannedUsbFile,
  type UsbCatalogDocument,
  type UsbSongItem,
} from '../shared/usb-catalog';
import {
  onRequestGet as usbCatalogGet,
  onRequestPut as usbCatalogPut,
} from '../functions/api/usb-catalog';
import { onRequestGet as videosGet } from '../functions/api/videos';
import type { Env } from '../server/env';

class FakeR2WithBody {
  public store = new Map<string, { body: Uint8Array; uploaded: Date; etag: string }>();

  async get(key: string) {
    const item = this.store.get(key);
    if (!item) return null;
    const text = new TextDecoder().decode(item.body);
    return {
      key,
      size: item.body.byteLength,
      uploaded: item.uploaded,
      etag: item.etag,
      httpEtag: `"${item.etag}"`,
      async text() {
        return text;
      },
      async arrayBuffer() {
        return item.body.buffer.slice(item.body.byteOffset, item.body.byteOffset + item.body.byteLength);
      },
    };
  }

  async put(key: string, value: string | ArrayBuffer | ArrayBufferView) {
    const bytes =
      typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    this.store.set(key, {
      body: bytes,
      uploaded: new Date(),
      etag: `etag-${bytes.byteLength}`,
    });
  }

  async list(options?: { prefix?: string }) {
    const prefix = options?.prefix || '';
    const objects = Array.from(this.store.entries())
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({
        key,
        size: v.body.byteLength,
        uploaded: v.uploaded,
        etag: v.etag,
        httpEtag: `"${v.etag}"`,
      }));
    return { objects, truncated: false, delimitedPrefixes: [] };
  }
}

function makeEnv(bucket: FakeR2WithBody): Env {
  return {
    BUCKET: bucket as unknown as R2Bucket,
    ACCESS_PIN: 'mom666',
    R2_ACCOUNT_ID: 'acc',
    R2_ACCESS_KEY_ID: 'ak',
    R2_SECRET_ACCESS_KEY: 'sk',
    R2_BUCKET_NAME: 'mom-dance-videos',
  };
}

function makeCtx(request: Request, env: Env) {
  return { request, env } as unknown as Parameters<typeof usbCatalogGet>[0];
}

function makeSong(partial: Partial<UsbSongItem> & { id: string; title: string; fileName: string }): UsbSongItem {
  const now = '2026-11-28T10:00:00.000Z';
  return {
    relativeDir: '',
    size: 20_000_000,
    lastModified: now,
    tags: [],
    note: '',
    syncStatus: 'synced',
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

describe('shared/usb-catalog utilities & sync diff engine', () => {
  it('filters supported media files and system directories accurately', () => {
    expect(isSupportedMediaFileName('归零重新开始_(2).mp4')).toBe(true);
    expect(isSupportedMediaFileName('山火谣 -双人.MP4')).toBe(true);
    expect(isSupportedMediaFileName('广场舞伴奏.mp3')).toBe(true);
    expect(isSupportedMediaFileName('ud_video.bin')).toBe(false);
    expect(isSupportedMediaFileName('.nomedia')).toBe(false);
    expect(isSupportedMediaFileName('._苹果香.mp4')).toBe(false);

    expect(isIgnoredUsbDirectory('System Volume Information')).toBe(true);
    expect(isIgnoredUsbDirectory('LOST.DIR')).toBe(true);
    expect(isIgnoredUsbDirectory('Android')).toBe(true);
    expect(isIgnoredUsbDirectory('广场舞')).toBe(false);
  });

  it('sanitizes USB filenames while preserving or attaching extension', () => {
    expect(sanitizeUsbFileName('苹果香:背面')).toBe('苹果香_背面.mp4');
    expect(sanitizeUsbFileName('4.小村烟火.mp4')).toBe('4.小村烟火.mp4');
    expect(sanitizeUsbFileName('  未命名  ', '.mov')).toBe('未命名.mov');
  });

  it('computes 3-way sync plan including push ops, pull ops, auto-rename and conflicts', () => {
    const catalog: UsbCatalogDocument = {
      ...createEmptyUsbCatalog('老妈U盘'),
      songs: [
        makeSong({ id: 's1', title: '一剪梅', fileName: '一剪梅.mp4', size: 61089938 }),
        makeSong({
          id: 's2',
          title: '未命名',
          fileName: '未命名.mp4',
          pendingFileName: '苹果香_背面.mp4',
          syncStatus: 'pending_rename',
        }),
        makeSong({
          id: 's3',
          title: '旧歌待删',
          fileName: '旧歌待删.mp4',
          syncStatus: 'pending_delete',
        }),
        makeSong({
          id: 's4',
          title: '早安隆回',
          fileName: '早安隆回.mp4',
          syncStatus: 'pending_add',
          sourceVideoKey: 'videos/2026-11-28/早安隆回.mp4',
        }),
        makeSong({
          id: 's5',
          title: '2',
          fileName: '2.mp4',
          size: 18052721,
          lastModified: '2026-04-15T12:33:00.000Z',
          tags: ['常跳'],
          note: '老妈最爱',
        }),
        makeSong({
          id: 's6',
          title: '已拔除老歌',
          fileName: '已拔除老歌.mp4',
          size: 999999,
        }),
        makeSong({
          id: 's7',
          title: '冲突歌',
          fileName: '不存在的原名.mp4',
          pendingFileName: '新名.mp4',
          syncStatus: 'pending_rename',
        }),
      ],
    };

    const scanned: ScannedUsbFile[] = [
      { fileName: '一剪梅.mp4', relativeDir: '', size: 61089938, lastModified: '2026-07-09T08:06:54.000Z' },
      { fileName: '未命名.mp4', relativeDir: '', size: 39998832, lastModified: '2026-10-28T13:14:18.000Z' },
      { fileName: '旧歌待删.mp4', relativeDir: '', size: 11111, lastModified: '2026-01-01T00:00:00.000Z' },
      // s5 在 U 盘里被手工重命名为 草原夜色美.mp4（大小和 mtime 一致）
      { fileName: '草原夜色美.mp4', relativeDir: '', size: 18052721, lastModified: '2026-04-15T12:33:01.000Z' },
      // 全新拷入的歌
      { fileName: '归零重新开始.mp4', relativeDir: '', size: 16073295, lastModified: '2026-11-27T10:48:34.000Z' },
    ];

    const plan = computeUsbSyncPlan(catalog, scanned);
    expect(plan.unchangedCount).toBe(1);
    expect(plan.pushRenames).toHaveLength(1);
    expect(plan.pushRenames[0].newFileName).toBe('苹果香_背面.mp4');
    expect(plan.pushDeletes).toHaveLength(1);
    expect(plan.pushDeletes[0].fileName).toBe('旧歌待删.mp4');
    expect(plan.pushAdds).toHaveLength(1);
    expect(plan.pushAdds[0].sourceVideoKey).toBe('videos/2026-11-28/早安隆回.mp4');
    expect(plan.pullAutoRenamed).toHaveLength(1);
    expect(plan.pullAutoRenamed[0].songId).toBe('s5');
    expect(plan.pullRemoved.map((s) => s.id)).toEqual(['s6']);
    expect(plan.pullAdded.map((f) => f.fileName)).toEqual(['归零重新开始.mp4']);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0].kind).toBe('rename_source_missing');

    const merged = applySyncExecutionToCatalog({
      catalog,
      scannedFiles: scanned,
      plan,
      executedDeleteIds: new Set(['s3']),
      executedRenameIds: new Set(['s2']),
      executedAddResults: new Map([['s4', { size: 123456, lastModified: '2026-11-28T12:00:00.000Z' }]]),
      acceptPullAdded: true,
      acceptPullRemoved: true,
      acceptAutoRenamed: true,
      usbId: 'usb-001',
    });

    const byId = new Map(merged.songs.map((s) => [s.id, s]));
    expect(byId.has('s3')).toBe(false);
    expect(byId.has('s6')).toBe(false);
    expect(byId.get('s2')?.fileName).toBe('苹果香_背面.mp4');
    expect(byId.get('s2')?.syncStatus).toBe('synced');
    expect(byId.get('s4')?.syncStatus).toBe('synced');
    expect(byId.get('s4')?.size).toBe(123456);
    // 手工重命名保留了 tags 和 note
    expect(byId.get('s5')?.fileName).toBe('草原夜色美.mp4');
    expect(byId.get('s5')?.tags).toEqual(['常跳']);
    expect(byId.get('s5')?.note).toBe('老妈最爱');
    expect(merged.songs.some((s) => s.fileName === '归零重新开始.mp4')).toBe(true);
  });

  it('finds fuzzy duplicate songs on USB for upload page hint', () => {
    const songs = [
      makeSong({ id: '1', title: '4.小村烟火', fileName: '4.小村烟火.mp4' }),
      makeSong({ id: '2', title: '山火谣', fileName: '山火谣.mp4' }),
      makeSong({ id: '3', title: '山火谣 -双人', fileName: '山火谣 -双人.mp4' }),
      makeSong({ id: '4', title: '归零重新开始_(2)', fileName: '归零重新开始_(2).mp4' }),
      makeSong({ id: '5', title: '待删歌曲', fileName: '待删歌曲.mp4', syncStatus: 'pending_delete' }),
    ];

    expect(findDuplicateUsbSongs('小村烟火', songs).map((s) => s.id)).toEqual(['1']);
    expect(findDuplicateUsbSongs('山火谣', songs).map((s) => s.id)).toEqual(['2', '3']);
    expect(findDuplicateUsbSongs('归零重新开始', songs).map((s) => s.id)).toEqual(['4']);
    expect(findDuplicateUsbSongs('待删歌曲', songs)).toHaveLength(0);
  });
});

describe('Cloudflare Pages Function /api/usb-catalog', () => {
  it('supports GET, PUT with optimistic locking, and stays isolated from videos/', async () => {
    const bucket = new FakeR2WithBody();
    const env = makeEnv(bucket);

    // 初始读取为空曲库
    const res0 = await usbCatalogGet(makeCtx(new Request('https://x.test/api/usb-catalog'), env));
    expect(res0.status).toBe(200);
    const doc0 = (await res0.json()) as UsbCatalogDocument;
    expect(doc0.version).toBe(0);
    expect(doc0.songs).toEqual([]);

    // 首次保存 version 0 -> 1
    const put1 = await usbCatalogPut(
      makeCtx(
        new Request('https://x.test/api/usb-catalog', {
          method: 'PUT',
          body: JSON.stringify({
            ...doc0,
            expectedVersion: 0,
            usbLabel: 'E盘广场舞',
            songs: [makeSong({ id: 'a1', title: '一路花开', fileName: '一路花开.mp4' })],
          }),
        }),
        env
      )
    );
    expect(put1.status).toBe(200);
    const doc1 = (await put1.json()) as UsbCatalogDocument;
    expect(doc1.version).toBe(1);
    expect(doc1.songs).toHaveLength(1);
    expect(bucket.store.has(USB_CATALOG_OBJECT_KEY)).toBe(true);

    // 确认 catalog/usb-songs.json 不会污染 /api/videos 列表
    const vRes = await videosGet(makeCtx(new Request('https://x.test/api/videos'), env));
    expect((await vRes.json()) as unknown[]).toHaveLength(0);

    // 用过期 expectedVersion = 0 保存应返回 409 Conflict
    const conflictRes = await usbCatalogPut(
      makeCtx(
        new Request('https://x.test/api/usb-catalog', {
          method: 'PUT',
          body: JSON.stringify({ ...doc1, expectedVersion: 0 }),
        }),
        env
      )
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { code: string; currentCatalog: UsbCatalogDocument };
    expect(conflictBody.code).toBe('VERSION_CONFLICT');
    expect(conflictBody.currentCatalog.version).toBe(1);
  });
});

describe('Local Dev Server USB Bridge E2E', () => {
  it('scans a local USB directory and applies rename + delete cleanly (including read-only files)', async () => {
    const tmpUsbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dance-usb-test-'));
    const server = await createServer({
      cacheDir: path.join(tmpUsbDir, '.vite-cache'),
      optimizeDeps: { noDiscovery: true },
      server: { host: '127.0.0.1', port: 5199, strictPort: true },
      logLevel: 'silent',
    });
    await server.listen();
    const base = 'http://127.0.0.1:5199';
    const headers = {
      'x-access-pin': 'mom666',
      'Content-Type': 'application/json',
    };

    try {
      // 创建模拟 U 盘文件（含系统忽略目录和只读属性文件）
      fs.writeFileSync(path.join(tmpUsbDir, '未命名.mp4'), 'video-content-1');
      fs.writeFileSync(path.join(tmpUsbDir, '旧歌.mp4'), 'video-content-2');
      fs.writeFileSync(path.join(tmpUsbDir, 'ud_video.bin'), 'ignored-bin');
      fs.mkdirSync(path.join(tmpUsbDir, 'LOST.DIR'));
      fs.writeFileSync(path.join(tmpUsbDir, 'LOST.DIR', 'ghost.mp4'), 'ignored');
      // 设为只读，验证 Windows 只读文件也能正常改名
      fs.chmodSync(path.join(tmpUsbDir, '未命名.mp4'), 0o444);

      // 1. 扫描模拟 U 盘
      const scanRes = await fetch(`${base}/api/local-usb/scan`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ dirPath: tmpUsbDir }),
      });
      expect(scanRes.status).toBe(200);
      const scanData = (await scanRes.json()) as { files: ScannedUsbFile[] };
      expect(scanData.files.map((f) => f.fileName).sort()).toEqual(['未命名.mp4', '旧歌.mp4'].sort());

      // 2. 应用重命名与删除
      const applyRes = await fetch(`${base}/api/local-usb/apply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          dirPath: tmpUsbDir,
          renames: [{ songId: 'r1', relativeDir: '', oldFileName: '未命名.mp4', newFileName: '苹果香.mp4' }],
          deletes: [{ songId: 'd1', relativeDir: '', fileName: '旧歌.mp4' }],
          adds: [],
        }),
      });
      expect(applyRes.status).toBe(200);
      const applyData = (await applyRes.json()) as {
        executedRenameIds: string[];
        executedDeleteIds: string[];
        errors: string[];
      };
      expect(applyData.errors).toEqual([]);
      expect(applyData.executedRenameIds).toEqual(['r1']);
      expect(applyData.executedDeleteIds).toEqual(['d1']);
      expect(fs.existsSync(path.join(tmpUsbDir, '苹果香.mp4'))).toBe(true);
      expect(fs.existsSync(path.join(tmpUsbDir, '旧歌.mp4'))).toBe(false);

      // 3. 媒体上传 + HTTP Range 206 流式播放 + 权限校验 + 删除清理闭环
      const upUrlRes = await fetch(`${base}/api/usb-media/upload-url`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          songId: 'test-play-01',
          fileName: '苹果香.mp4',
          fileSize: 20,
          contentType: 'video/mp4',
        }),
      });
      expect(upUrlRes.status).toBe(200);
      const upMeta = (await upUrlRes.json()) as { uploadUrl: string; mediaKey: string };
      expect(upMeta.mediaKey).toBe('usb-media/test-play-01.mp4');

      const putMediaRes = await fetch(upMeta.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4' },
        body: '0123456789abcdefghij',
      });
      expect(putMediaRes.status).toBe(200);

      // 3a. 无口令访问播放流返回 401
      const noAuthStream = await fetch(
        `${base}/api/usb-media/stream?key=${encodeURIComponent(upMeta.mediaKey)}`
      );
      await noAuthStream.text();
      expect(noAuthStream.status).toBe(401);

      // 3b. 携带 ?pin= + Range: bytes=4-9 返回 206 Partial Content 及精准切片
      const rangeRes = await fetch(
        `${base}/api/usb-media/stream?key=${encodeURIComponent(upMeta.mediaKey)}&pin=mom666`,
        { headers: { Range: 'bytes=4-9' } }
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toBe('bytes 4-9/20');
      expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
      expect(await rangeRes.text()).toBe('456789');

      // 3c. 删除云端媒体清理空间
      const delMediaRes = await fetch(`${base}/api/usb-media/objects`, {
        method: 'DELETE',
        headers,
        body: JSON.stringify({ keys: [upMeta.mediaKey] }),
      });
      expect(delMediaRes.status).toBe(200);
    } finally {
      await server.close();
      fs.rmSync(tmpUsbDir, { recursive: true, force: true });
    }
  }, 30000);
});

describe('MiniProgram USB Catalog Utils Parity', () => {
  it('matches duplicate songs and sanitizes filenames identically in miniprogram utils', async () => {
    const mpUsb = await import('../miniprogram/utils/usb-catalog.js');
    expect(mpUsb.sanitizeUsbFileName('  苹果香/背面  ')).toBe('苹果香_背面.mp4');
    const songs = [
      { id: '1', title: '4.小村烟火', fileName: '4.小村烟火.mp4', syncStatus: 'synced' },
      { id: '2', title: '山火谣 -双人', fileName: '山火谣 -双人.mp4', syncStatus: 'synced' },
      { id: '3', title: '已删曲', fileName: '已删曲.mp4', syncStatus: 'pending_delete' },
    ];
    expect(mpUsb.findDuplicateUsbSongs('小村烟火', songs).map((s: { id: string }) => s.id)).toEqual(['1']);
    expect(mpUsb.findDuplicateUsbSongs('山火谣', songs).map((s: { id: string }) => s.id)).toEqual(['2']);
    expect(mpUsb.findDuplicateUsbSongs('已删曲', songs)).toHaveLength(0);
  });
});
