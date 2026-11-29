import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { onRequest as authMiddleware } from '../functions/api/_middleware';
import { onRequestPost as uploadUrlPost } from '../functions/api/upload-url';
import { onRequestPost as mpInitPost } from '../functions/api/mp/init';
import { onRequestPut as mpPartPut } from '../functions/api/mp/part';
import { onRequestPost as mpCompletePost } from '../functions/api/mp/complete';
import { onRequestPost as mpAbortPost } from '../functions/api/mp/abort';
import {
  onRequestDelete as videosDelete,
  onRequestGet as videosGet,
} from '../functions/api/videos';
import { onRequestGet as downloadUrlGet } from '../functions/api/download-url';
import {
  onRequestGet as usbCatalogGet,
  onRequestPut as usbCatalogPut,
} from '../functions/api/usb-catalog';
import { onRequestPost as usbMediaUploadUrlPost } from '../functions/api/usb-media/upload-url';
import {
  onRequestGet as usbMediaStreamGet,
  onRequestHead as usbMediaStreamHead,
} from '../functions/api/usb-media/stream';
import { onRequestDelete as usbMediaObjectsDelete } from '../functions/api/usb-media/objects';
import type { Env } from '../server/env';
import { createR2S3Client, getBucketName } from '../server/r2';
import {
  MAX_FILE_SIZE_BYTES,
  OVERSIZE_ERROR_MESSAGE,
  VIDEO_PREFIX,
  buildContentDisposition,
  extractFileNameFromKey,
  getBeijingDateString,
  isValidVideoObjectKey,
  normalizeFileExt,
  resolveUniqueSameDayObject,
  sanitizeDanceName,
} from '../shared/dance';
import {
  USB_FINGERPRINT_FILE,
  USB_MEDIA_PREFIX,
  buildUsbMediaKey,
  guessMediaContentType,
  isIgnoredUsbDirectory,
  isSupportedMediaFileName,
  isValidUsbMediaKey,
  normalizeRelativeDir,
  type ScannedUsbFile,
  type UsbFingerprint,
} from '../shared/usb-catalog';

function parseDevVars(rootDir: string): Record<string, string> {
  const varsPath = path.join(rootDir, '.dev.vars');
  const result: Record<string, string> = {};
  if (!fs.existsSync(varsPath)) return result;

  const content = fs.readFileSync(varsPath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line
      .slice(eqIdx + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    result[key] = val;
  }
  return result;
}

function hasRealR2Credentials(vars: Record<string, string>): boolean {
  const acc = vars.R2_ACCOUNT_ID || '';
  const ak = vars.R2_ACCESS_KEY_ID || '';
  const sk = vars.R2_SECRET_ACCESS_KEY || '';
  return Boolean(
    acc &&
      ak &&
      sk &&
      !acc.startsWith('your_') &&
      !ak.startsWith('your_') &&
      !sk.startsWith('your_')
  );
}

/**
 * 基于真实 S3 API 模拟 Cloudflare Pages R2Bucket 绑定（供本地 Vite 直连远程真实 R2 存储桶调试）
 */
function createRemoteS3R2BucketAdapter(env: Env) {
  const s3 = createR2S3Client(env);
  const bucketName = getBucketName(env);

  return {
    async list(options?: { prefix?: string; cursor?: string }) {
      const res = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucketName,
          Prefix: options?.prefix,
          ContinuationToken: options?.cursor,
        })
      );
      const objects = (res.Contents || []).map((item) => ({
        key: item.Key || '',
        size: item.Size || 0,
        uploaded: item.LastModified || new Date(),
        etag: (item.ETag || '').replace(/"/g, ''),
        httpEtag: item.ETag || '',
      }));
      return {
        objects,
        truncated: Boolean(res.IsTruncated),
        cursor: res.NextContinuationToken,
        delimitedPrefixes: [],
      };
    },
    async head(key: string) {
      try {
        const res = await s3.send(
          new HeadObjectCommand({
            Bucket: bucketName,
            Key: key,
          })
        );
        return {
          key,
          size: res.ContentLength || 0,
          uploaded: res.LastModified || new Date(),
          etag: (res.ETag || '').replace(/"/g, ''),
          httpEtag: res.ETag || '',
          httpMetadata: { contentType: res.ContentType },
          customMetadata: res.Metadata,
        };
      } catch {
        return null;
      }
    },
    async get(key: string, options?: { range?: { offset?: number; length?: number } }) {
      try {
        let rangeParam: string | undefined;
        if (options?.range && typeof options.range.offset === 'number') {
          const start = options.range.offset;
          const end =
            typeof options.range.length === 'number' ? start + options.range.length - 1 : '';
          rangeParam = `bytes=${start}-${end}`;
        }
        const res = await s3.send(
          new GetObjectCommand({
            Bucket: bucketName,
            Key: key,
            ...(rangeParam ? { Range: rangeParam } : {}),
          })
        );
        const bytes = res.Body ? await res.Body.transformToByteArray() : new Uint8Array(0);
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
        return {
          key,
          size: bytes.byteLength,
          uploaded: res.LastModified || new Date(),
          etag: (res.ETag || '').replace(/"/g, ''),
          httpEtag: res.ETag || '',
          httpMetadata: { contentType: res.ContentType },
          customMetadata: res.Metadata,
          body: bodyStream,
          async text() {
            return new TextDecoder().decode(bytes);
          },
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          },
          async json<T = unknown>() {
            return JSON.parse(new TextDecoder().decode(bytes)) as T;
          },
        };
      } catch {
        return null;
      }
    },
    async delete(keys: string | string[]) {
      const arr = Array.isArray(keys) ? keys : [keys];
      if (arr.length === 0) return;
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: {
            Objects: arr.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
    },
    async put(
      key: string,
      value: string | ArrayBuffer | ArrayBufferView,
      options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
    ) {
      const body =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const res = await s3.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: key,
          Body: body,
          ContentType: options?.httpMetadata?.contentType,
          Metadata: options?.customMetadata,
        })
      );
      return {
        key,
        size: body.byteLength,
        uploaded: new Date(),
        etag: (res.ETag || '').replace(/"/g, ''),
        httpEtag: res.ETag || '',
      };
    },
    async createMultipartUpload(
      key: string,
      options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
    ) {
      const res = await s3.send(
        new CreateMultipartUploadCommand({
          Bucket: bucketName,
          Key: key,
          ContentType: options?.httpMetadata?.contentType,
          Metadata: options?.customMetadata,
        })
      );
      const uploadId = res.UploadId || '';
      return this.resumeMultipartUpload(key, uploadId);
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return {
        key,
        uploadId,
        async uploadPart(partNumber: number, value: ArrayBuffer | ArrayBufferView) {
          const body =
            value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          const res = await s3.send(
            new UploadPartCommand({
              Bucket: bucketName,
              Key: key,
              UploadId: uploadId,
              PartNumber: partNumber,
              Body: body,
            })
          );
          return {
            partNumber,
            etag: res.ETag || '',
          };
        },
        async complete(parts: { partNumber: number; etag: string }[]) {
          const res = await s3.send(
            new CompleteMultipartUploadCommand({
              Bucket: bucketName,
              Key: key,
              UploadId: uploadId,
              MultipartUpload: {
                Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
              },
            })
          );
          const headRes = await s3.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
          return {
            key,
            size: headRes.ContentLength || 0,
            uploaded: headRes.LastModified || new Date(),
            etag: (res.ETag || '').replace(/"/g, ''),
            httpEtag: res.ETag || '',
          };
        },
        async abort() {
          await s3.send(
            new AbortMultipartUploadCommand({
              Bucket: bucketName,
              Key: key,
              UploadId: uploadId,
            })
          );
        },
      };
    },
  };
}

interface LocalObjectMeta {
  key: string;
  fileName: string;
  size: number;
  uploadedAt: string;
  etag: string;
  contentType: string;
  diskFile: string;
}

/**
 * 零配置本地磁盘 R2 沙盒（未配置真实 R2 凭证时开箱即用，完整验证 XHR 进度条与中文名下载）
 */
class LocalDiskSandbox {
  private dir: string;
  private metaPath: string;
  public items = new Map<string, LocalObjectMeta>();
  private multiparts = new Map<
    string,
    { key: string; contentType: string; parts: Map<number, { buf: Buffer; etag: string }> }
  >();

  constructor(rootDir: string) {
    this.dir = path.join(rootDir, '.wrangler', 'local-r2-sandbox');
    this.metaPath = path.join(this.dir, 'index.json');
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(this.metaPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.metaPath, 'utf-8')) as LocalObjectMeta[];
        for (const item of raw) {
          if (fs.existsSync(path.join(this.dir, item.diskFile))) {
            this.items.set(item.key, item);
          }
        }
      } catch {
        // 忽略旧沙盒索引异常
      }
    }
  }

  private persist() {
    fs.writeFileSync(
      this.metaPath,
      JSON.stringify(Array.from(this.items.values()), null, 2),
      'utf-8'
    );
  }

  saveBuffer(key: string, buf: Buffer, contentType: string) {
    const hash = crypto.createHash('md5').update(buf).digest('hex');
    const diskFile = `${crypto.createHash('sha1').update(key).digest('hex')}.bin`;
    fs.writeFileSync(path.join(this.dir, diskFile), buf);
    const meta: LocalObjectMeta = {
      key,
      fileName: extractFileNameFromKey(key),
      size: buf.length,
      uploadedAt: new Date().toISOString(),
      etag: `"${hash}"`,
      contentType,
      diskFile,
    };
    this.items.set(key, meta);
    this.persist();
  }

  getFilePath(key: string): { meta: LocalObjectMeta; fullPath: string } | null {
    const meta = this.items.get(key);
    if (!meta) return null;
    const fullPath = path.join(this.dir, meta.diskFile);
    if (!fs.existsSync(fullPath)) return null;
    return { meta, fullPath };
  }

  asR2Bucket() {
    const self = this;
    return {
      async list(options?: { prefix?: string }) {
        const prefix = options?.prefix || '';
        const objects = Array.from(self.items.values())
          .filter((item) => item.key.startsWith(prefix))
          .map((item) => ({
            key: item.key,
            size: item.size,
            uploaded: new Date(item.uploadedAt),
            etag: item.etag.replace(/"/g, ''),
            httpEtag: item.etag,
          }));
        return { objects, truncated: false, delimitedPrefixes: [] };
      },
      async head(key: string) {
        const item = self.items.get(key);
        if (!item) return null;
        return {
          key: item.key,
          size: item.size,
          uploaded: new Date(item.uploadedAt),
          etag: item.etag.replace(/"/g, ''),
          httpEtag: item.etag,
          httpMetadata: { contentType: item.contentType },
        };
      },
      async get(key: string, options?: { range?: { offset?: number; length?: number } }) {
        const found = self.getFilePath(key);
        if (!found) return null;
        const fullBuf = fs.readFileSync(found.fullPath);
        let sliceBuf = fullBuf;
        if (options?.range && typeof options.range.offset === 'number') {
          const start = Math.max(0, options.range.offset);
          const end =
            typeof options.range.length === 'number'
              ? Math.min(fullBuf.length, start + options.range.length)
              : fullBuf.length;
          sliceBuf = fullBuf.subarray(start, end);
        }
        const uint8 = new Uint8Array(sliceBuf.buffer, sliceBuf.byteOffset, sliceBuf.byteLength);
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(uint8);
            controller.close();
          },
        });
        return {
          key: found.meta.key,
          size: sliceBuf.byteLength,
          uploaded: new Date(found.meta.uploadedAt),
          etag: found.meta.etag.replace(/"/g, ''),
          httpEtag: found.meta.etag,
          httpMetadata: { contentType: found.meta.contentType },
          body: bodyStream,
          async text() {
            return sliceBuf.toString('utf-8');
          },
          async arrayBuffer() {
            return sliceBuf.buffer.slice(sliceBuf.byteOffset, sliceBuf.byteOffset + sliceBuf.byteLength);
          },
          async json<T = unknown>() {
            return JSON.parse(sliceBuf.toString('utf-8')) as T;
          },
        };
      },
      async delete(keys: string | string[]) {
        const arr = Array.isArray(keys) ? keys : [keys];
        for (const k of arr) {
          const item = self.items.get(k);
          if (item) {
            const p = path.join(self.dir, item.diskFile);
            if (fs.existsSync(p)) fs.unlinkSync(p);
            self.items.delete(k);
          }
        }
        self.persist();
      },
      async put(
        key: string,
        value: string | ArrayBuffer | ArrayBufferView,
        options?: { httpMetadata?: { contentType?: string } }
      ) {
        const buf =
          typeof value === 'string'
            ? Buffer.from(value, 'utf-8')
            : value instanceof ArrayBuffer
            ? Buffer.from(value)
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        const ct = options?.httpMetadata?.contentType || 'video/mp4';
        self.saveBuffer(key, buf, ct);
        const item = self.items.get(key)!;
        return {
          key,
          size: item.size,
          uploaded: new Date(item.uploadedAt),
          etag: item.etag.replace(/"/g, ''),
          httpEtag: item.etag,
        };
      },
      async createMultipartUpload(
        key: string,
        options?: { httpMetadata?: { contentType?: string } }
      ) {
        const uploadId = crypto.randomUUID();
        const ct = options?.httpMetadata?.contentType || 'video/mp4';
        self.multiparts.set(uploadId, {
          key,
          contentType: ct,
          parts: new Map(),
        });
        return this.resumeMultipartUpload(key, uploadId);
      },
      resumeMultipartUpload(key: string, uploadId: string) {
        return {
          key,
          uploadId,
          async uploadPart(partNumber: number, value: ArrayBuffer | ArrayBufferView) {
            const session = self.multiparts.get(uploadId);
            if (!session || session.key !== key) {
              throw new Error('分段上传会话不存在或已过期');
            }
            const buf =
              value instanceof ArrayBuffer
                ? Buffer.from(value)
                : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            const etag = `"${crypto.createHash('md5').update(buf).digest('hex')}"`;
            session.parts.set(partNumber, { buf, etag });
            return { partNumber, etag };
          },
          async complete(parts: { partNumber: number; etag: string }[]) {
            const session = self.multiparts.get(uploadId);
            if (!session || session.key !== key) {
              throw new Error('分段上传会话不存在或已过期');
            }
            const orderedBuffers: Buffer[] = [];
            for (const p of parts) {
              const saved = session.parts.get(p.partNumber);
              if (!saved || saved.etag !== p.etag) {
                throw new Error(`分片 #${p.partNumber} 校验失败`);
              }
              orderedBuffers.push(saved.buf);
            }
            const merged = Buffer.concat(orderedBuffers);
            self.saveBuffer(key, merged, session.contentType);
            self.multiparts.delete(uploadId);
            const item = self.items.get(key)!;
            return {
              key,
              size: item.size,
              uploaded: new Date(item.uploadedAt),
              etag: item.etag.replace(/"/g, ''),
              httpEtag: item.etag,
            };
          },
          async abort() {
            self.multiparts.delete(uploadId);
          },
        };
      },
    };
  }
}

function safeResolveInsideDir(baseDir: string, relativeDir: string, fileName: string): string {
  const cleanFile = fileName.trim();
  if (
    !cleanFile ||
    cleanFile.includes('/') ||
    cleanFile.includes('\\') ||
    cleanFile.includes('..') ||
    cleanFile.includes('\0')
  ) {
    throw new Error(`非法文件名：${fileName}`);
  }
  const cleanRel = normalizeRelativeDir(relativeDir);
  const resolvedBase = path.resolve(baseDir);
  const target = cleanRel
    ? path.resolve(resolvedBase, cleanRel, cleanFile)
    : path.resolve(resolvedBase, cleanFile);
  const relCheck = path.relative(resolvedBase, target);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('目标路径越界，已拒绝操作');
  }
  return target;
}

function scanLocalUsbDirectory(baseDir: string): {
  exists: boolean;
  dirPath: string;
  fingerprint: UsbFingerprint | null;
  files: ScannedUsbFile[];
} {
  const normalizedBase = path.resolve(baseDir);
  if (!fs.existsSync(normalizedBase)) {
    return { exists: false, dirPath: normalizedBase, fingerprint: null, files: [] };
  }
  const stat = fs.statSync(normalizedBase);
  if (!stat.isDirectory()) {
    return { exists: false, dirPath: normalizedBase, fingerprint: null, files: [] };
  }

  let fingerprint: UsbFingerprint | null = null;
  const fpPath = path.join(normalizedBase, USB_FINGERPRINT_FILE);
  if (fs.existsSync(fpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fpPath, 'utf-8')) as Partial<UsbFingerprint>;
      if (parsed && typeof parsed.usbId === 'string' && parsed.usbId.trim()) {
        fingerprint = {
          usbId: parsed.usbId.trim(),
          usbLabel: typeof parsed.usbLabel === 'string' ? parsed.usbLabel : `U 盘 (${normalizedBase})`,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        };
      }
    } catch {
      // 忽略损坏的指纹文件
    }
  }

  const files: ScannedUsbFile[] = [];
  const walk = (currentDir: string, relDir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (isIgnoredUsbDirectory(entry.name)) continue;
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        walk(fullPath, nextRel);
      } else if (entry.isFile()) {
        if (!isSupportedMediaFileName(entry.name)) continue;
        try {
          const st = fs.statSync(fullPath);
          files.push({
            fileName: entry.name,
            relativeDir: relDir,
            size: st.size,
            lastModified: st.mtime.toISOString(),
          });
        } catch {
          // 跳过不可读文件
        }
      }
    }
  };

  walk(normalizedBase, '');
  return { exists: true, dirPath: normalizedBase, fingerprint, files };
}

function readNodeRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function sendWebResponseToNode(webRes: Response, res: ServerResponse) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const arrayBuf = await webRes.arrayBuffer();
  res.end(Buffer.from(arrayBuf));
}

export function momDanceLocalApiPlugin(): Plugin {
  return {
    name: 'mom-dance-local-pages-functions',
    configureServer(server) {
      const rootDir = server.config.root;
      const sandbox = new LocalDiskSandbox(rootDir);

      server.middlewares.use(async (req, res, next) => {
        const reqUrl = req.url || '';

        // 本地沙盒直传 PUT 与附件下载 GET 模拟端点
        if (reqUrl.startsWith('/__local-r2/put')) {
          const parsed = new URL(reqUrl, `http://${req.headers.host || 'localhost:5173'}`);
          const key = parsed.searchParams.get('key') || '';
          if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.end();
            return;
          }
          if (req.method !== 'PUT' || (!isValidVideoObjectKey(key) && !isValidUsbMediaKey(key))) {
            res.statusCode = 400;
            res.end('Invalid local R2 PUT request');
            return;
          }
          const buf = await readNodeRequestBody(req);
          if (buf.length > MAX_FILE_SIZE_BYTES) {
            res.statusCode = 413;
            res.end(OVERSIZE_ERROR_MESSAGE);
            return;
          }
          const ct = String(req.headers['content-type'] || 'video/mp4');
          sandbox.saveBuffer(key, buf, ct);
          res.statusCode = 200;
          res.setHeader('ETag', `"local-${buf.length}"`);
          res.end();
          return;
        }

        if (reqUrl.startsWith('/__local-r2/get')) {
          const parsed = new URL(reqUrl, `http://${req.headers.host || 'localhost:5173'}`);
          const key = parsed.searchParams.get('key') || '';
          const found = sandbox.getFilePath(key);
          if (!found) {
            res.statusCode = 404;
            res.end('Not Found');
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', found.meta.contentType);
          res.setHeader('Content-Length', String(found.meta.size));
          res.setHeader('Content-Disposition', buildContentDisposition(found.meta.fileName));
          fs.createReadStream(found.fullPath).pipe(res);
          return;
        }

        if (!reqUrl.startsWith('/api/')) {
          next();
          return;
        }

        const devVars = parseDevVars(rootDir);
        const useRealR2 = hasRealR2Credentials(devVars);
        const origin = `http://${req.headers.host || 'localhost:5173'}`;
        const fullUrl = new URL(reqUrl, origin);

        const env: Env = {
          ACCESS_PIN: devVars.ACCESS_PIN || process.env.ACCESS_PIN || 'mom666',
          R2_ACCOUNT_ID: devVars.R2_ACCOUNT_ID || process.env.R2_ACCOUNT_ID || '',
          R2_ACCESS_KEY_ID: devVars.R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID || '',
          R2_SECRET_ACCESS_KEY:
            devVars.R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY || '',
          R2_BUCKET_NAME:
            devVars.R2_BUCKET_NAME || process.env.R2_BUCKET_NAME || 'mom-dance-videos',
          BUCKET: undefined as unknown as R2Bucket,
        };

        env.BUCKET = (
          useRealR2 ? createRemoteS3R2BucketAdapter(env) : sandbox.asR2Bucket()
        ) as unknown as R2Bucket;

        const method = (req.method || 'GET').toUpperCase();
        const rawBody =
          method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
            ? undefined
            : await readNodeRequestBody(req);

        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) headers.set(k, v.join(', '));
          else if (typeof v === 'string') headers.set(k, v);
        }

        const webReq = new Request(fullUrl.toString(), {
          method,
          headers,
          body: rawBody ? new Uint8Array(rawBody) : undefined,
        });

        const dispatchRoute = async (): Promise<Response> => {
          const pathname = fullUrl.pathname;

          if (pathname === '/api/upload-url' && method === 'POST') {
            if (useRealR2) {
              return uploadUrlPost({ request: webReq, env } as never);
            }
            // 本地沙盒模式：复用完全一致的校验与重名 _(2) 处理，返回本地直传 URL
            const body = (await webReq.json().catch(() => ({}))) as Record<string, unknown>;
            const cleanDanceName = sanitizeDanceName(String(body.danceName || ''));
            if (!cleanDanceName) {
              return Response.json({ error: '请先填写舞蹈名字' }, { status: 400 });
            }
            const fileSize = Number(body.fileSize);
            if (!Number.isFinite(fileSize) || fileSize <= 0) {
              return Response.json({ error: '视频文件大小无效' }, { status: 400 });
            }
            if (fileSize > MAX_FILE_SIZE_BYTES) {
              return Response.json({ error: OVERSIZE_ERROR_MESSAGE }, { status: 400 });
            }
            const contentType =
              typeof body.contentType === 'string' && body.contentType.trim()
                ? body.contentType.trim()
                : 'video/mp4';
            const cleanExt = normalizeFileExt(String(body.fileExt || ''), contentType);
            const today = getBeijingDateString();
            const todayPrefix = `${VIDEO_PREFIX}${today}/`;

            const listed = await env.BUCKET.list({ prefix: VIDEO_PREFIX });
            const currentTotalBytes = listed.objects.reduce((acc, obj) => acc + (obj.size || 0), 0);
            const maxStorageGb = Number(env.MAX_TOTAL_STORAGE_GB) > 0 ? Number(env.MAX_TOTAL_STORAGE_GB) : 7.0;
            const maxStorageBytes = maxStorageGb * 1024 * 1024 * 1024;

            if (currentTotalBytes + fileSize > maxStorageBytes) {
              const usedGb = (currentTotalBytes / (1024 * 1024 * 1024)).toFixed(2);
              return Response.json(
                {
                  error: `云端存储空间已满（已用 ${usedGb}GB / 7.0GB 安全限额），请先在管理端清理已下载的视频`,
                },
                { status: 400 }
              );
            }

            const existingKeys = new Set(
              listed.objects.filter((o) => o.key.startsWith(todayPrefix)).map((o) => o.key)
            );
            const resolved = resolveUniqueSameDayObject(
              cleanDanceName,
              cleanExt,
              today,
              existingKeys
            );
            return Response.json({
              uploadUrl: `${origin}/__local-r2/put?key=${encodeURIComponent(resolved.objectKey)}`,
              objectKey: resolved.objectKey,
              fileName: resolved.fileName,
              danceTitle: resolved.danceTitle,
              contentType,
            });
          }

          if (pathname === '/api/mp/init' && method === 'POST') {
            return mpInitPost({ request: webReq, env } as never);
          }

          if (pathname === '/api/mp/part' && method === 'PUT') {
            return mpPartPut({ request: webReq, env } as never);
          }

          if (pathname === '/api/mp/complete' && method === 'POST') {
            return mpCompletePost({ request: webReq, env } as never);
          }

          if (pathname === '/api/mp/abort' && method === 'POST') {
            return mpAbortPost({ request: webReq, env } as never);
          }

          if (pathname === '/api/videos' && method === 'GET') {
            return videosGet({ request: webReq, env } as never);
          }

          if (pathname === '/api/videos' && method === 'DELETE') {
            return videosDelete({ request: webReq, env } as never);
          }

          if (pathname === '/api/usb-catalog' && method === 'GET') {
            return usbCatalogGet({ request: webReq, env } as never);
          }

          if (pathname === '/api/usb-catalog' && method === 'PUT') {
            return usbCatalogPut({ request: webReq, env } as never);
          }

          if (pathname === '/api/usb-media/upload-url' && method === 'POST') {
            if (useRealR2) {
              return usbMediaUploadUrlPost({ request: webReq, env } as never);
            }
            const body = (await webReq.json().catch(() => ({}))) as Record<string, unknown>;
            const songId = typeof body.songId === 'string' ? body.songId.trim() : '';
            const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
            const fileSize = Number(body.fileSize);
            if (!songId || !fileName) {
              return Response.json({ error: '缺少必要参数 songId 或 fileName' }, { status: 400 });
            }
            if (!Number.isFinite(fileSize) || fileSize <= 0) {
              return Response.json({ error: '媒体文件大小无效' }, { status: 400 });
            }
            if (fileSize > MAX_FILE_SIZE_BYTES) {
              return Response.json({ error: OVERSIZE_ERROR_MESSAGE }, { status: 400 });
            }
            const contentType =
              typeof body.contentType === 'string' && body.contentType.trim()
                ? body.contentType.trim()
                : guessMediaContentType(fileName);
            const mediaKey = buildUsbMediaKey(songId, fileName);

            const [videoListed, mediaListed] = await Promise.all([
              env.BUCKET.list({ prefix: VIDEO_PREFIX }),
              env.BUCKET.list({ prefix: USB_MEDIA_PREFIX }),
            ]);
            const existing = mediaListed.objects.find((o) => o.key === mediaKey);
            const totalBytes =
              videoListed.objects.reduce((a, o) => a + (o.size || 0), 0) +
              mediaListed.objects.reduce((a, o) => a + (o.size || 0), 0) -
              (existing?.size || 0);
            const maxStorageGb =
              Number(env.MAX_TOTAL_STORAGE_GB) > 0 ? Number(env.MAX_TOTAL_STORAGE_GB) : 7.0;
            if (totalBytes + fileSize > maxStorageGb * 1024 * 1024 * 1024) {
              return Response.json({ error: '云端存储空间接近上限，请先清理旧文件' }, { status: 400 });
            }

            return Response.json({
              uploadUrl: `${origin}/__local-r2/put?key=${encodeURIComponent(mediaKey)}`,
              mediaKey,
              contentType,
            });
          }

          if (pathname === '/api/usb-media/stream' && method === 'GET') {
            return usbMediaStreamGet({ request: webReq, env } as never);
          }

          if (pathname === '/api/usb-media/stream' && method === 'HEAD') {
            return usbMediaStreamHead({ request: webReq, env } as never);
          }

          if (pathname === '/api/usb-media/objects' && method === 'DELETE') {
            return usbMediaObjectsDelete({ request: webReq, env } as never);
          }

          // 仅本地开发环境提供：直连物理 U 盘（解决 Windows Chrome 禁用 E:\ 盘符根目录选择器的问题）
          if (pathname === '/api/local-usb/status' && method === 'GET') {
            const defaultDir = 'E:\\';
            return Response.json({
              available: true,
              defaultDir,
              defaultDirExists: fs.existsSync(defaultDir),
            });
          }

          if (pathname === '/api/local-usb/scan' && method === 'POST') {
            const body = (await webReq.json().catch(() => ({}))) as { dirPath?: string };
            const dirPath = typeof body.dirPath === 'string' && body.dirPath.trim() ? body.dirPath.trim() : 'E:\\';
            const result = scanLocalUsbDirectory(dirPath);
            if (!result.exists) {
              return Response.json(
                { error: `未检测到目录「${dirPath}」，请确认 U 盘已插入电脑并检查盘符` },
                { status: 404 }
              );
            }
            return Response.json(result);
          }

          if (pathname === '/api/local-usb/apply' && method === 'POST') {
            const body = (await webReq.json().catch(() => ({}))) as {
              dirPath?: string;
              deletes?: Array<{ songId: string; relativeDir: string; fileName: string }>;
              renames?: Array<{
                songId: string;
                relativeDir: string;
                oldFileName: string;
                newFileName: string;
              }>;
              adds?: Array<{
                songId: string;
                relativeDir: string;
                fileName: string;
                sourceVideoKey: string;
              }>;
              fingerprint?: UsbFingerprint;
            };
            const dirPath = typeof body.dirPath === 'string' && body.dirPath.trim() ? body.dirPath.trim() : 'E:\\';
            if (!fs.existsSync(dirPath)) {
              return Response.json({ error: `未检测到 U 盘目录「${dirPath}」` }, { status: 404 });
            }

            const executedDeleteIds: string[] = [];
            const executedRenameIds: string[] = [];
            const executedAdds: Array<{ songId: string; size: number; lastModified: string }> = [];
            const errors: string[] = [];

            for (const del of body.deletes || []) {
              try {
                const target = safeResolveInsideDir(dirPath, del.relativeDir, del.fileName);
                if (fs.existsSync(target)) {
                  try {
                    fs.chmodSync(target, 0o666);
                  } catch {
                    // 忽略只读权限清除异常
                  }
                  fs.unlinkSync(target);
                }
                executedDeleteIds.push(del.songId);
              } catch (err) {
                errors.push(`删除「${del.fileName}」失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }

            for (const ren of body.renames || []) {
              try {
                const oldPath = safeResolveInsideDir(dirPath, ren.relativeDir, ren.oldFileName);
                const newPath = safeResolveInsideDir(dirPath, ren.relativeDir, ren.newFileName);
                if (!fs.existsSync(oldPath)) {
                  errors.push(`重命名失败：原文件「${ren.oldFileName}」不存在`);
                  continue;
                }
                if (oldPath.toLowerCase() !== newPath.toLowerCase() && fs.existsSync(newPath)) {
                  errors.push(`重命名失败：目标文件「${ren.newFileName}」已存在`);
                  continue;
                }
                try {
                  fs.chmodSync(oldPath, 0o666);
                } catch {
                  // 忽略只读权限清除异常
                }
                fs.renameSync(oldPath, newPath);
                executedRenameIds.push(ren.songId);
              } catch (err) {
                errors.push(`重命名「${ren.oldFileName}」失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }

            for (const add of body.adds || []) {
              try {
                if (!isValidVideoObjectKey(add.sourceVideoKey)) {
                  errors.push(`写入「${add.fileName}」失败：非法的云端视频 key`);
                  continue;
                }
                const obj = await env.BUCKET.get(add.sourceVideoKey);
                if (!obj) {
                  errors.push(`写入「${add.fileName}」失败：云端视频不存在或已清理`);
                  continue;
                }
                const target = safeResolveInsideDir(dirPath, add.relativeDir, add.fileName);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                const arrBuf = await obj.arrayBuffer();
                fs.writeFileSync(target, Buffer.from(arrBuf));
                const st = fs.statSync(target);
                executedAdds.push({
                  songId: add.songId,
                  size: st.size,
                  lastModified: st.mtime.toISOString(),
                });
              } catch (err) {
                errors.push(`写入「${add.fileName}」失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }

            if (body.fingerprint && body.fingerprint.usbId) {
              try {
                const fpPath = path.join(path.resolve(dirPath), USB_FINGERPRINT_FILE);
                fs.writeFileSync(fpPath, JSON.stringify(body.fingerprint, null, 2), 'utf-8');
              } catch {
                // 写指纹失败不阻塞主同步流程
              }
            }

            return Response.json({
              executedDeleteIds,
              executedRenameIds,
              executedAdds,
              errors,
            });
          }

          if (pathname === '/api/download-url' && method === 'GET') {
            if (useRealR2) {
              return downloadUrlGet({ request: webReq, env } as never);
            }
            const key = fullUrl.searchParams.get('key') || '';
            if (!isValidVideoObjectKey(key)) {
              return Response.json({ error: '非法的视频标识 key' }, { status: 400 });
            }
            const headObj = await env.BUCKET.head(key);
            if (!headObj) {
              return Response.json({ error: '该视频不存在或已被清理' }, { status: 404 });
            }
            const fileName = extractFileNameFromKey(key);
            return Response.json({
              downloadUrl: `${origin}/__local-r2/get?key=${encodeURIComponent(key)}`,
              fileName,
              key,
            });
          }

          return Response.json({ error: 'Not Found' }, { status: 404 });
        };

        const finalWebRes = await authMiddleware({
          request: webReq,
          env,
          params: {},
          data: {},
          functionPath: '',
          waitUntil: () => {},
          passThroughOnException: () => {},
          next: dispatchRoute,
        } as never);

        await sendWebResponseToNode(finalWebRes, res);
      });
    },
  };
}
