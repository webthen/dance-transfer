#!/usr/bin/env node
/**
 * 广场舞 U 盘本地双向同步 CLI 工具
 *
 * 适用场景：
 *   1. U 盘歌曲直接在盘符根目录（如 E:\），Chrome 浏览器安全策略限制根目录读写时；
 *   2. 一条命令直接把 E:\ 曲库同步到本地开发沙盒或远程 Cloudflare Pages 生产环境；
 *   3. 自动执行 Admin 页面离线排队的删除/重命名/R2视频直写 U 盘任务。
 *
 * 用法示例：
 *   npm run sync:usb -- --dir E:\ --read-only --local-sandbox
 *   npm run sync:usb -- --dir E:\ --url http://localhost:5173 --pin mom666
 *   npm run sync:usb -- --dir E:\ --url https://dance.lage.us.ci --pin mom666 --yes
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

const USB_CATALOG_OBJECT_KEY = 'catalog/usb-songs.json';
const USB_MEDIA_PREFIX = 'usb-media/';
const USB_FINGERPRINT_FILE = '.dance-usb-id.json';

const MEDIA_MIME_MAP = {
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

function guessMediaContentType(fileName) {
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot).toLowerCase() : '.mp4';
  return MEDIA_MIME_MAP[ext] || 'video/mp4';
}

function buildUsbMediaKey(songId, fileName) {
  const safeId = String(songId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || crypto.randomUUID();
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot).toLowerCase() : '.mp4';
  return `${USB_MEDIA_PREFIX}${safeId}${ext}`;
}

const SUPPORTED_EXTS = new Set([
  '.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.3gp', '.flv', '.ts',
  '.mpeg', '.mpg', '.wmv', '.mp3', '.wav', '.wma', '.flac', '.m4a', '.aac', '.ogg',
]);

const IGNORED_DIRS = new Set([
  'system volume information', '$recycle.bin', 'lost.dir', 'android',
  '.spotlight-v100', '.trashes', '.fseventsd', '__macosx',
]);

function parseArgs(argv) {
  const args = {
    dir: 'E:\\',
    url: '',
    pin: process.env.ACCESS_PIN || 'mom666',
    localSandbox: false,
    readOnly: false,
    uploadMedia: false,
    concurrency: 3,
    dryRun: false,
    yes: false,
    label: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dir' && argv[i + 1]) args.dir = argv[++i];
    else if (token === '--url' && argv[i + 1]) args.url = argv[++i].replace(/\/+$/, '');
    else if (token === '--pin' && argv[i + 1]) args.pin = argv[++i];
    else if (token === '--label' && argv[i + 1]) args.label = argv[++i];
    else if (token === '--concurrency' && argv[i + 1]) {
      args.concurrency = Math.max(1, Math.min(6, Number(argv[++i]) || 3));
    }
    else if (token === '--local-sandbox') args.localSandbox = true;
    else if (token === '--read-only' || token === '--import-only') args.readOnly = true;
    else if (token === '--upload-media') args.uploadMedia = true;
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--yes' || token === '-y') args.yes = true;
    else if (!token.startsWith('-') && i === 0) args.dir = token;
  }

  return args;
}

function isSupportedMedia(fileName) {
  if (!fileName || fileName.startsWith('.')) return false;
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return false;
  return SUPPORTED_EXTS.has(fileName.slice(dot).toLowerCase());
}

function stripExt(fileName) {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function normalizeRelDir(dir) {
  if (!dir) return '';
  return dir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function pathKey(relDir, fileName) {
  const cleanDir = normalizeRelDir(relDir);
  return (cleanDir ? `${cleanDir}/${fileName}` : fileName).toLowerCase();
}

function safeResolve(baseDir, relDir, fileName) {
  const base = path.resolve(baseDir);
  const cleanRel = normalizeRelDir(relDir);
  const target = cleanRel ? path.resolve(base, cleanRel, fileName) : path.resolve(base, fileName);
  const check = path.relative(base, target);
  if (check.startsWith('..') || path.isAbsolute(check)) {
    throw new Error(`路径越界：${fileName}`);
  }
  return target;
}

function scanUsbDir(baseDir) {
  const resolved = path.resolve(baseDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`未检测到 U 盘目录：${resolved}，请确认 U 盘已插入电脑`);
  }

  let fingerprint = null;
  const fpPath = path.join(resolved, USB_FINGERPRINT_FILE);
  if (fs.existsSync(fpPath)) {
    try {
      fingerprint = JSON.parse(fs.readFileSync(fpPath, 'utf-8'));
    } catch {
      fingerprint = null;
    }
  }

  const files = [];
  const walk = (curr, rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (lower.startsWith('.') || IGNORED_DIRS.has(lower)) continue;
        walk(full, rel ? `${rel}/${entry.name}` : entry.name);
      } else if (entry.isFile() && isSupportedMedia(entry.name)) {
        try {
          const st = fs.statSync(full);
          files.push({
            fileName: entry.name,
            relativeDir: rel,
            size: st.size,
            lastModified: st.mtime.toISOString(),
          });
        } catch {
          // 跳过不可读文件
        }
      }
    }
  };

  walk(resolved, '');
  return { dirPath: resolved, fingerprint, files };
}

function getSandboxPaths(rootDir) {
  const dir = path.join(rootDir, '.wrangler', 'local-r2-sandbox');
  const indexPath = path.join(dir, 'index.json');
  const diskFile = `${crypto.createHash('sha1').update(USB_CATALOG_OBJECT_KEY).digest('hex')}.bin`;
  return { dir, indexPath, diskFile, catalogBinPath: path.join(dir, diskFile) };
}

function loadFromLocalSandbox(rootDir) {
  const { catalogBinPath } = getSandboxPaths(rootDir);
  if (!fs.existsSync(catalogBinPath)) {
    return {
      schemaVersion: 1,
      version: 0,
      usbId: '',
      usbLabel: '广场舞 U 盘 (E:\\)',
      lastSyncedAt: null,
      updatedAt: new Date().toISOString(),
      songs: [],
    };
  }
  return JSON.parse(fs.readFileSync(catalogBinPath, 'utf-8'));
}

function saveToLocalSandbox(rootDir, catalog) {
  const { dir, indexPath, diskFile, catalogBinPath } = getSandboxPaths(rootDir);
  fs.mkdirSync(dir, { recursive: true });
  const nextCatalog = {
    ...catalog,
    schemaVersion: 1,
    version: (catalog.version || 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  const buf = Buffer.from(JSON.stringify(nextCatalog, null, 2), 'utf-8');
  fs.writeFileSync(catalogBinPath, buf);

  let items = [];
  if (fs.existsSync(indexPath)) {
    try {
      items = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    } catch {
      items = [];
    }
  }
  const hash = crypto.createHash('md5').update(buf).digest('hex');
  const meta = {
    key: USB_CATALOG_OBJECT_KEY,
    fileName: 'usb-songs.json',
    size: buf.length,
    uploadedAt: new Date().toISOString(),
    etag: `"${hash}"`,
    contentType: 'application/json; charset=utf-8',
    diskFile,
  };
  const filtered = items.filter((i) => i.key !== USB_CATALOG_OBJECT_KEY);
  filtered.push(meta);
  fs.writeFileSync(indexPath, JSON.stringify(filtered, null, 2), 'utf-8');
  return nextCatalog;
}

function saveMediaFileToLocalSandbox(rootDir, mediaKey, filePath, contentType) {
  const { dir, indexPath } = getSandboxPaths(rootDir);
  fs.mkdirSync(dir, { recursive: true });
  const diskFile = `${crypto.createHash('sha1').update(mediaKey).digest('hex')}.bin`;
  const buf = fs.readFileSync(filePath);
  fs.writeFileSync(path.join(dir, diskFile), buf);

  let items = [];
  if (fs.existsSync(indexPath)) {
    try {
      items = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    } catch {
      items = [];
    }
  }
  const hash = crypto.createHash('md5').update(buf).digest('hex');
  const filtered = items.filter((i) => i.key !== mediaKey);
  filtered.push({
    key: mediaKey,
    fileName: path.basename(mediaKey),
    size: buf.length,
    uploadedAt: new Date().toISOString(),
    etag: `"${hash}"`,
    contentType,
    diskFile,
  });
  fs.writeFileSync(indexPath, JSON.stringify(filtered, null, 2), 'utf-8');
  return buf.length;
}

async function uploadMediaFileToRemote(baseUrl, pin, song, localFilePath) {
  const st = fs.statSync(localFilePath);
  const contentType = guessMediaContentType(song.fileName);
  const initRes = await fetch(`${baseUrl}/api/usb-media/upload-url`, {
    method: 'POST',
    headers: {
      'x-access-pin': pin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      songId: song.id,
      fileName: song.fileName,
      fileSize: st.size,
      contentType,
    }),
  });
  const initCt = initRes.headers.get('content-type') || '';
  if (!initRes.ok || !initCt.includes('application/json')) {
    const text = await initRes.text();
    throw new Error(`申请媒体上传链接失败 (HTTP ${initRes.status}): ${text.slice(0, 160)}`);
  }
  const { uploadUrl, mediaKey } = await initRes.json();

  const fileBuf = fs.readFileSync(localFilePath);
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(fileBuf.length),
    },
    body: fileBuf,
  });
  if (!putRes.ok) {
    const text = await putRes.text().catch(() => '');
    throw new Error(`直传 R2 失败 (HTTP ${putRes.status}): ${text.slice(0, 160)}`);
  }

  return { mediaKey, mediaContentType: contentType, mediaUploadedSize: st.size };
}

async function fetchRemoteCatalog(baseUrl, pin) {
  const res = await fetch(`${baseUrl}/api/usb-catalog`, {
    headers: { 'x-access-pin': pin },
  });
  const ct = res.headers.get('content-type') || '';
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`拉取曲库失败 (HTTP ${res.status}): ${text}`);
  }
  if (!ct.includes('application/json')) {
    throw new Error(
      `目标站点 ${baseUrl} 尚未部署 /api/usb-catalog 接口（返回了 ${ct || '非 JSON'}），请先推送代码部署到 Cloudflare Pages 后再同步`
    );
  }
  return res.json();
}

async function saveRemoteCatalog(baseUrl, pin, catalog, expectedVersion) {
  const res = await fetch(`${baseUrl}/api/usb-catalog`, {
    method: 'PUT',
    headers: {
      'x-access-pin': pin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ...catalog, expectedVersion }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`保存曲库失败 (HTTP ${res.status}): ${text}`);
  }
  return res.json();
}

async function confirmPrompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`${question} (y/N): `, (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase() === 'y' || ans.trim().toLowerCase() === 'yes');
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rootDir = process.cwd();
  const useRemote = Boolean(args.url) && !args.localSandbox;

  console.log(`\n🔌 正在扫描 U 盘目录：${args.dir}`);
  const scanned = scanUsbDir(args.dir);
  const totalMb = (scanned.files.reduce((a, b) => a + b.size, 0) / (1024 * 1024)).toFixed(1);
  console.log(`🎵 发现 ${scanned.files.length} 个音视频文件（共 ${totalMb} MB）`);

  const catalog = useRemote
    ? await fetchRemoteCatalog(args.url, args.pin)
    : loadFromLocalSandbox(rootDir);

  if (
    catalog.usbId &&
    scanned.fingerprint?.usbId &&
    catalog.usbId !== scanned.fingerprint.usbId &&
    !args.yes
  ) {
    console.error(
      `⚠️ 安全拦截：当前 U 盘指纹 (${scanned.fingerprint.usbId}) 与云端绑定 (${catalog.usbId}) 不一致！`
    );
    console.error('请确认是否插错了其他 U 盘；如确定要切换，请加上 --yes 参数。');
    process.exit(1);
  }

  const scannedMap = new Map(scanned.files.map((f) => [pathKey(f.relativeDir, f.fileName), f]));
  const matchedKeys = new Set();
  const pushDeletes = [];
  const pushRenames = [];
  const pushAdds = [];
  const pullRemoved = [];
  const nextSongs = [];
  const now = new Date().toISOString();

  for (const song of catalog.songs || []) {
    const key = pathKey(song.relativeDir, song.fileName);
    const physical = scannedMap.get(key);

    if (song.syncStatus === 'pending_delete') {
      if (physical) {
        matchedKeys.add(key);
        pushDeletes.push(song);
      }
      continue;
    }

    if (song.syncStatus === 'pending_rename' && song.pendingFileName) {
      if (physical) {
        matchedKeys.add(key);
        pushRenames.push(song);
        continue;
      }
    }

    if (song.syncStatus === 'pending_add' && !physical && song.sourceVideoKey) {
      pushAdds.push(song);
      continue;
    }

    if (physical) {
      matchedKeys.add(key);
      nextSongs.push({
        ...song,
        fileName: physical.fileName,
        size: physical.size,
        lastModified: physical.lastModified,
        syncStatus: 'synced',
        pendingFileName: undefined,
        sourceVideoKey: undefined,
      });
    } else if (song.syncStatus === 'manual_only') {
      nextSongs.push(song);
    } else {
      pullRemoved.push(song);
    }
  }

  const pullAdded = scanned.files.filter((f) => !matchedKeys.has(pathKey(f.relativeDir, f.fileName)));

  console.log('\n📋 同步差异预览：');
  console.log(`  - U 盘新增歌曲 -> 写入 Admin：${pullAdded.length} 首`);
  console.log(`  - U 盘已消失歌曲 -> 移出 Admin：${pullRemoved.length} 首`);
  console.log(`  - Admin 待删除 -> 物理删除 U 盘文件：${pushDeletes.length} 首`);
  console.log(`  - Admin 待改名 -> 物理重命名 U 盘文件：${pushRenames.length} 首`);
  console.log(`  - Admin 待写入 -> 从云端写入 U 盘：${pushAdds.length} 首`);

  if (args.dryRun) {
    console.log('\n🧪 Dry-run 模式，未做任何写入。');
    return;
  }

  if (!args.readOnly && (pushDeletes.length > 0 || pushRenames.length > 0 || pushAdds.length > 0) && !args.yes) {
    const ok = await confirmPrompt('\n将对 U 盘执行物理文件变更，是否继续？');
    if (!ok) {
      console.log('已取消同步。');
      return;
    }
  }

  // 执行物理变更（仅在非 readOnly 模式）
  if (!args.readOnly) {
    for (const del of pushDeletes) {
      const target = safeResolve(scanned.dirPath, del.relativeDir, del.fileName);
      if (fs.existsSync(target)) {
        try {
          fs.chmodSync(target, 0o666);
        } catch {}
        fs.unlinkSync(target);
        console.log(`  🗑️ 已从 U 盘删除：${del.fileName}`);
      }
    }

    for (const ren of pushRenames) {
      const oldP = safeResolve(scanned.dirPath, ren.relativeDir, ren.fileName);
      const newP = safeResolve(scanned.dirPath, ren.relativeDir, ren.pendingFileName);
      try {
        fs.chmodSync(oldP, 0o666);
      } catch {}
      fs.renameSync(oldP, newP);
      const st = fs.statSync(newP);
      nextSongs.push({
        ...ren,
        title: ren.title === stripExt(ren.fileName) ? stripExt(ren.pendingFileName) : ren.title,
        fileName: ren.pendingFileName,
        size: st.size,
        lastModified: st.mtime.toISOString(),
        syncStatus: 'synced',
        pendingFileName: undefined,
        updatedAt: now,
      });
      console.log(`  ✏️ 已重命名：${ren.fileName} -> ${ren.pendingFileName}`);
    }

    if (useRemote) {
      for (const add of pushAdds) {
        const dlMetaRes = await fetch(
          `${args.url}/api/download-url?key=${encodeURIComponent(add.sourceVideoKey)}`,
          { headers: { 'x-access-pin': args.pin } }
        );
        if (!dlMetaRes.ok) {
          console.warn(`  ⚠️ 跳过写入「${add.fileName}」：无法获取下载链接`);
          nextSongs.push(add);
          continue;
        }
        const dlMeta = await dlMetaRes.json();
        const binRes = await fetch(dlMeta.downloadUrl);
        if (!binRes.ok) {
          console.warn(`  ⚠️ 跳过写入「${add.fileName}」：下载失败`);
          nextSongs.push(add);
          continue;
        }
        const target = safeResolve(scanned.dirPath, add.relativeDir, add.fileName);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(await binRes.arrayBuffer()));
        const st = fs.statSync(target);
        nextSongs.push({
          ...add,
          size: st.size,
          lastModified: st.mtime.toISOString(),
          syncStatus: 'synced',
          sourceVideoKey: undefined,
          updatedAt: now,
        });
        console.log(`  📥 已写入 U 盘：${add.fileName}`);
      }
    } else if (pushAdds.length > 0) {
      nextSongs.push(...pushAdds);
    }
  } else {
    // readOnly 模式保留尚未执行的待同步项
    nextSongs.push(...pushDeletes, ...pushRenames, ...pushAdds);
  }

  for (const f of pullAdded) {
    nextSongs.push({
      id: crypto.randomUUID(),
      title: stripExt(f.fileName),
      fileName: f.fileName,
      relativeDir: normalizeRelDir(f.relativeDir),
      size: f.size,
      lastModified: f.lastModified,
      tags: [],
      note: '',
      syncStatus: 'synced',
      createdAt: now,
      updatedAt: now,
    });
  }

  nextSongs.sort((a, b) => (new Date(b.lastModified).getTime() || 0) - (new Date(a.lastModified).getTime() || 0));

  const usbId = catalog.usbId || scanned.fingerprint?.usbId || crypto.randomUUID();
  const usbLabel = args.label || catalog.usbLabel || `广场舞 U 盘 (${scanned.dirPath})`;

  if (!args.readOnly) {
    try {
      fs.writeFileSync(
        path.join(scanned.dirPath, USB_FINGERPRINT_FILE),
        JSON.stringify({ usbId, usbLabel, updatedAt: now }, null, 2),
        'utf-8'
      );
    } catch {
      // 写指纹失败不阻断
    }
  }

  const nextDoc = {
    schemaVersion: 1,
    version: catalog.version || 0,
    usbId,
    usbLabel,
    lastSyncedAt: now,
    updatedAt: now,
    songs: nextSongs,
  };

  let saved = useRemote
    ? await saveRemoteCatalog(args.url, args.pin, nextDoc, catalog.version)
    : saveToLocalSandbox(rootDir, nextDoc);

  console.log(
    `\n✅ 曲库列表同步完成！当前曲库共 ${saved.songs.length} 首歌曲（版本 v${saved.version}，目标：${
      useRemote ? args.url : '本地开发沙盒'
    }）`
  );

  // 可选：增量上传 U 盘媒体文件到 R2 usb-media/ 以支持网页与小程序在线播放
  if (args.uploadMedia) {
    const toUpload = saved.songs.filter((song) => {
      if (song.syncStatus === 'pending_delete' || song.syncStatus === 'manual_only') return false;
      const localPath = safeResolve(scanned.dirPath, song.relativeDir, song.fileName);
      if (!fs.existsSync(localPath)) return false;
      const st = fs.statSync(localPath);
      if (song.mediaKey && song.mediaUploadedSize === st.size) return false;
      return true;
    });

    if (toUpload.length === 0) {
      console.log('🎬 所有歌曲媒体均已上传至云端，无需重复上传！');
      return;
    }

    const uploadTotalMb = (
      toUpload.reduce((acc, s) => acc + (s.size || 0), 0) /
      (1024 * 1024)
    ).toFixed(1);
    console.log(
      `\n⬆️ 开始增量上传 ${toUpload.length} 首可播放媒体（共 ${uploadTotalMb} MB，并发数 ${args.concurrency}）...`
    );

    const updatedMap = new Map();
    let completed = 0;
    let failedCount = 0;
    let cursorIdx = 0;

    const worker = async () => {
      while (cursorIdx < toUpload.length) {
        const idx = cursorIdx++;
        const song = toUpload[idx];
        const localPath = safeResolve(scanned.dirPath, song.relativeDir, song.fileName);
        const mb = ((song.size || 0) / (1024 * 1024)).toFixed(1);
        console.log(`  [${idx + 1}/${toUpload.length}] ⬆️ 上传中：${song.fileName} (${mb} MB)...`);
        try {
          let meta;
          if (useRemote) {
            meta = await uploadMediaFileToRemote(args.url, args.pin, song, localPath);
          } else {
            const mediaKey = buildUsbMediaKey(song.id, song.fileName);
            const contentType = guessMediaContentType(song.fileName);
            const size = saveMediaFileToLocalSandbox(rootDir, mediaKey, localPath, contentType);
            meta = { mediaKey, mediaContentType: contentType, mediaUploadedSize: size };
          }
          updatedMap.set(song.id, meta);
          completed += 1;
          console.log(`  [${idx + 1}/${toUpload.length}] ✅ 完成：${song.fileName}`);
        } catch (err) {
          failedCount += 1;
          console.error(
            `  [${idx + 1}/${toUpload.length}] ❌ 失败：${song.fileName} -> ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    };

    const workers = Array.from({ length: Math.min(args.concurrency, toUpload.length) }, () => worker());
    await Promise.all(workers);

    if (updatedMap.size > 0) {
      const mergedSongs = saved.songs.map((s) => {
        const m = updatedMap.get(s.id);
        return m ? { ...s, ...m, updatedAt: new Date().toISOString() } : s;
      });
      const updatedDoc = {
        ...saved,
        songs: mergedSongs,
        updatedAt: new Date().toISOString(),
      };
      saved = useRemote
        ? await saveRemoteCatalog(args.url, args.pin, updatedDoc, saved.version)
        : saveToLocalSandbox(rootDir, updatedDoc);

      const playableCount = saved.songs.filter((s) => Boolean(s.mediaKey)).length;
      console.log(
        `\n🎬 媒体上传完成！本次成功 ${completed} 首${failedCount > 0 ? `，失败 ${failedCount} 首` : ''}；当前共 ${playableCount}/${saved.songs.length} 首支持在线播放（版本 v${saved.version}）`
      );
    }
  }
}

main().catch((err) => {
  console.error(`\n❌ 同步失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
