import { jsonResponse, type Env } from '../../../server/env';
import { guessMediaContentType, isValidUsbMediaKey } from '../../../shared/usb-catalog';

function parseByteRange(
  rangeHeader: string | null,
  totalSize: number
): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return 'invalid';

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;

  if (!rawStart) {
    // bytes=-500 (最后 N 字节)
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize) {
      return 'invalid';
    }
    end = Math.min(end, totalSize - 1);
    if (end < start) return 'invalid';
  }

  return { start, end };
}

export const onRequestHead: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';

  if (!isValidUsbMediaKey(key)) {
    return jsonResponse({ error: '非法的媒体标识 key' }, 400);
  }

  const head = await env.BUCKET.head(key);
  if (!head) {
    return new Response(null, { status: 404 });
  }

  const contentType = head.httpMetadata?.contentType || guessMediaContentType(key);
  return new Response(null, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(head.size),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      ...(head.httpEtag ? { ETag: head.httpEtag } : {}),
    },
  });
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';

  if (!isValidUsbMediaKey(key)) {
    return jsonResponse({ error: '非法的媒体标识 key' }, 400);
  }

  const head = await env.BUCKET.head(key);
  if (!head) {
    return jsonResponse({ error: '该歌曲媒体文件尚未上传或已被清理' }, 404);
  }

  const totalSize = head.size;
  const contentType = head.httpMetadata?.contentType || guessMediaContentType(key);
  const rangeHeader = request.headers.get('range');
  const parsedRange = parseByteRange(rangeHeader, totalSize);

  if (parsedRange === 'invalid') {
    return new Response('Requested Range Not Satisfiable', {
      status: 416,
      headers: {
        'Content-Range': `bytes */${totalSize}`,
      },
    });
  }

  if (parsedRange) {
    const length = parsedRange.end - parsedRange.start + 1;
    const obj = await env.BUCKET.get(key, {
      range: { offset: parsedRange.start, length },
    });
    if (!obj || !obj.body) {
      return jsonResponse({ error: '读取媒体分片失败' }, 404);
    }

    return new Response(obj.body, {
      status: 206,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(length),
        'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600',
        ...(head.httpEtag ? { ETag: head.httpEtag } : {}),
      },
    });
  }

  const fullObj = await env.BUCKET.get(key);
  if (!fullObj || !fullObj.body) {
    return jsonResponse({ error: '读取媒体文件失败' }, 404);
  }

  return new Response(fullObj.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(totalSize),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      ...(head.httpEtag ? { ETag: head.httpEtag } : {}),
    },
  });
};
