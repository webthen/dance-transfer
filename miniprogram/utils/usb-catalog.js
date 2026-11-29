const QUICK_SONG_TAGS = ['常跳', '背面', '正面', '分解教学', '慢速', '热身'];

function getConfig() {
  // 延迟加载 config，保持纯工具函数零外部依赖（同时兼容微信小程 CommonJS 与 Vitest ESM）
  // eslint-disable-next-line global-require
  return require('../config');
}

function getBaseUrl() {
  const { API_BASE_URL } = getConfig();
  return String(API_BASE_URL || '').replace(/\/+$/, '');
}

function getDefaultPin() {
  const { DEFAULT_PIN } = getConfig();
  return String(DEFAULT_PIN || '').trim();
}

function sanitizeDanceName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/[/\\:*?"<>|\r\n\t\x00-\x1f]+/g, '_')
    .trim()
    .replace(/\.+$/g, '')
    .trim()
    .slice(0, 120);
}

function formatFileSizeMB(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0.0 MB';
  const mb = num / (1024 * 1024);
  if (mb < 0.1) return '0.1 MB';
  return `${mb.toFixed(1)} MB`;
}

function stripFileExtension(fileName) {
  const trimmed = String(fileName || '').trim();
  const dotIdx = trimmed.lastIndexOf('.');
  return dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed;
}

function extractMediaExtension(fileName, fallback = '.mp4') {
  const trimmed = String(fileName || '').trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
    return trimmed.slice(dotIdx).toLowerCase();
  }
  return fallback;
}

function sanitizeUsbFileName(rawTitle, fallbackExt = '.mp4') {
  const trimmed = String(rawTitle || '').trim();
  if (!trimmed) return '';
  const hasExt = /\.[a-z0-9]{2,5}$/i.test(trimmed);
  const ext = hasExt ? extractMediaExtension(trimmed, fallbackExt) : fallbackExt;
  const base = hasExt ? stripFileExtension(trimmed) : trimmed;
  const clean = sanitizeDanceName(base);
  if (!clean) return '';
  return `${clean}${ext}`;
}

function generateSongId() {
  return `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeSongNameForMatch(raw) {
  return stripFileExtension(raw)
    .replace(/^\d+[\s._、-]+/, '')
    .replace(/_\(\d+\)$/, '')
    .replace(/[\s_\-—·,，。!！?？()（）【】[\]:：/\\]+/g, '')
    .toLowerCase()
    .trim();
}

function findDuplicateUsbSongs(queryName, songs, limit = 3) {
  const normQuery = normalizeSongNameForMatch(queryName);
  if (normQuery.length < 2 || !Array.isArray(songs)) return [];

  const matches = [];
  for (let i = 0; i < songs.length; i += 1) {
    const song = songs[i];
    if (!song || song.syncStatus === 'pending_delete') continue;
    const normTitle = normalizeSongNameForMatch(song.title || '');
    const normFile = normalizeSongNameForMatch(song.pendingFileName || song.fileName || '');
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

function formatShortTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const utc8 = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const month = utc8.getUTCMonth() + 1;
  const day = utc8.getUTCDate();
  const hours = String(utc8.getUTCHours()).padStart(2, '0');
  const minutes = String(utc8.getUTCMinutes()).padStart(2, '0');
  return `${month}月${day}日 ${hours}:${minutes}`;
}

function decorateSongForView(song, idx) {
  const statusMap = {
    synced: { text: '✅ 在U盘', cls: 'badge-synced' },
    pending_rename: { text: '✏️ 待改名', cls: 'badge-pending' },
    pending_delete: { text: '🗑️ 待删除', cls: 'badge-delete' },
    pending_add: { text: '📥 待写入', cls: 'badge-add' },
    manual_only: { text: '📝 已登记', cls: 'badge-manual' },
  };
  const badge = statusMap[song.syncStatus] || statusMap.synced;
  return Object.assign({}, song, {
    indexText: String(idx + 1).padStart(2, '0'),
    sizeText: song.size > 0 ? formatFileSizeMB(song.size) : '',
    timeText: formatShortTime(song.lastModified),
    badgeText: badge.text,
    badgeClass: badge.cls,
  });
}

function fetchUsbCatalog(pin) {
  const accessPin = String(pin || getDefaultPin() || '').trim();
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${getBaseUrl()}/api/usb-catalog`,
      method: 'GET',
      timeout: 15000,
      header: {
        'x-access-pin': accessPin,
      },
      success(res) {
        if (res.statusCode === 200 && res.data && Array.isArray(res.data.songs)) {
          resolve(res.data);
          return;
        }
        reject(new Error((res.data && res.data.error) || `加载歌单失败 (${res.statusCode})`));
      },
      fail(err) {
        reject(new Error((err && err.errMsg) || '网络异常，无法读取 U 盘歌单'));
      },
    });
  });
}

function saveUsbCatalog(catalog, expectedVersion, pin) {
  const accessPin = String(pin || getDefaultPin() || '').trim();
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${getBaseUrl()}/api/usb-catalog`,
      method: 'PUT',
      timeout: 15000,
      header: {
        'x-access-pin': accessPin,
        'Content-Type': 'application/json',
      },
      data: Object.assign({}, catalog, { expectedVersion }),
      success(res) {
        if (res.statusCode === 200 && res.data) {
          resolve(res.data);
          return;
        }
        if (res.statusCode === 409 && res.data && res.data.currentCatalog) {
          const err = new Error('曲库刚被更新过，已自动刷新，请再试一次');
          err.isConflict = true;
          err.currentCatalog = res.data.currentCatalog;
          reject(err);
          return;
        }
        reject(new Error((res.data && res.data.error) || `保存失败 (${res.statusCode})`));
      },
      fail(err) {
        reject(new Error((err && err.errMsg) || '网络异常，保存失败'));
      },
    });
  });
}

function buildUsbMediaStreamUrl(mediaKey, pin) {
  if (!mediaKey) return '';
  const accessPin = String(pin || getDefaultPin() || '').trim();
  const base = getBaseUrl();
  return `${base}/api/usb-media/stream?key=${encodeURIComponent(mediaKey)}&pin=${encodeURIComponent(accessPin)}`;
}

module.exports = {
  QUICK_SONG_TAGS,
  stripFileExtension,
  extractMediaExtension,
  sanitizeUsbFileName,
  generateSongId,
  normalizeSongNameForMatch,
  findDuplicateUsbSongs,
  formatShortTime,
  decorateSongForView,
  buildUsbMediaStreamUrl,
  fetchUsbCatalog,
  saveUsbCatalog,
};
