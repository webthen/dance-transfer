const {
  MAX_FILE_SIZE_BYTES,
  OVERSIZE_ERROR_MESSAGE,
  QUICK_SUFFIXES,
  DEFAULT_PIN,
} = require('../../config');
const {
  sanitizeDanceName,
  appendDanceSuffix,
  formatFileSizeMB,
} = require('../../utils/dance');
const { uploadVideoToCloud } = require('../../utils/uploader');
const {
  QUICK_SONG_TAGS,
  stripFileExtension,
  extractMediaExtension,
  sanitizeUsbFileName,
  generateSongId,
  findDuplicateUsbSongs,
  formatShortTime,
  decorateSongForView,
  buildUsbMediaStreamUrl,
  fetchUsbCatalog,
  saveUsbCatalog,
} = require('../../utils/usb-catalog');

let activeUploadAbort = null;
let privacyResolvers = new Set();

function safeVibrate(type) {
  try {
    wx.vibrateShort({ type: type || 'medium' });
  } catch (e) {
    // 忽略部分静音/不支持设备异常
  }
}

function setScreenKeepAwake(keepAwake) {
  try {
    wx.setKeepScreenOn({ keepScreenOn: Boolean(keepAwake) });
  } catch (e) {
    // 忽略异常
  }
}

Page({
  data: {
    // 顶部 Tab：upload | usb
    activeTab: 'upload',

    // 上传表单状态
    quickSuffixes: QUICK_SUFFIXES,
    danceNameInput: '',
    sanitizedName: '',
    duplicateUsbTitles: '',
    nameErrorActive: false,
    shakeActive: false,
    focusNameInput: false,

    // U 盘歌曲库状态
    usbCatalog: null,
    usbSongsCount: 0,
    usbPendingCount: 0,
    usbLastSyncedText: '',
    usbLoading: false,
    usbSaving: false,
    usbSearchQuery: '',
    usbFilterMode: 'all',
    filteredUsbSongs: [],

    // U 盘新增/编辑弹窗
    quickSongTags: QUICK_SONG_TAGS,
    usbModalVisible: false,
    usbModalMode: 'add', // add | edit
    usbModalSongId: '',
    usbModalTitle: '',
    usbModalNote: '',
    usbModalTags: [],
    usbModalTagsMap: {},

    // U 盘视频播放弹窗
    playerVisible: false,
    playingSongId: '',
    playingSongTitle: '',
    playingSongUrl: '',
    playingSongIndexText: '',

    // 流程阶段：idle | uploading | success | error
    stage: 'idle',
    uploadingTitle: '',
    uploadPercent: 0,
    uploadedMBText: '0.0 MB',
    totalMBText: '0.0 MB',
    partNumber: 1,
    totalParts: 1,

    succeededDanceTitle: '',
    succeededFileName: '',
    errorMessage: '',
    hasPendingRetry: false,

    // 大字提示弹窗
    alertVisible: false,
    alertTitle: '温馨提示',
    alertMessage: '',
    alertIcon: '🎬',
    alertAction: '',

    // 微信官方隐私保护指引授权弹窗
    showPrivacyModal: false,
    privacyContractName: '《小程序隐私保护指引》',
  },

  pendingRetryFile: null,

  onLoad() {
    this.loadUsbCatalog(true);
    // 兼容微信隐私保护协议按需弹窗（保障真机 wx.chooseMedia 100% 可用且合规过审）
    if (typeof wx.onNeedPrivacyAuthorization === 'function') {
      wx.onNeedPrivacyAuthorization((resolve) => {
        privacyResolvers.add(resolve);
        if (typeof wx.getPrivacySetting === 'function') {
          wx.getPrivacySetting({
            success: (res) => {
              this.setData({
                privacyContractName: res.privacyContractName || '《小程序隐私保护指引》',
                showPrivacyModal: true,
              });
            },
            fail: () => {
              this.setData({ showPrivacyModal: true });
            },
          });
        } else {
          this.setData({ showPrivacyModal: true });
        }
      });
    }

    // 静默拉取云端 U 盘曲库（用于歌单浏览和上传防重提醒）
    this.loadUsbCatalog(true);
  },

  onUnload() {
    if (activeUploadAbort) {
      activeUploadAbort();
      activeUploadAbort = null;
    }
    setScreenKeepAwake(false);
    privacyResolvers.clear();
  },

  // 支持微信右上角及底部按钮一键转发
  onShareAppMessage() {
    return {
      title: '广场舞视频传送站 · 填写名称一键直传云端',
      path: '/pages/index/index',
    };
  },

  // ================== 隐私保护弹窗逻辑 ==================

  handleOpenPrivacyContract() {
    if (typeof wx.openPrivacyContract === 'function') {
      wx.openPrivacyContract({});
    }
  },

  handleAgreePrivacy() {
    this.setData({ showPrivacyModal: false });
    privacyResolvers.forEach((resolve) => {
      resolve({ buttonId: 'agree-privacy-btn', event: 'agree' });
    });
    privacyResolvers.clear();
  },

  handleDisagreePrivacy() {
    this.setData({ showPrivacyModal: false });
    privacyResolvers.forEach((resolve) => {
      resolve({ event: 'disagree' });
    });
    privacyResolvers.clear();
  },

  // ================== 表单与快捷标签逻辑 ==================

  showLargeAlert(title, message, options = {}) {
    this.setData({
      alertVisible: true,
      alertTitle: title || '温馨提示',
      alertMessage: message || '',
      alertIcon: options.icon || '🎬',
      alertAction: options.action || '',
    });
  },

  closeLargeAlert() {
    this.setData({
      alertVisible: false,
      alertAction: '',
    });
  },

  handleOpenSetting() {
    this.setData({ alertVisible: false, alertAction: '' });
    if (typeof wx.openSetting === 'function') {
      wx.openSetting({
        fail(err) {
          console.warn('[openSetting fail]', err);
        },
      });
    }
  },

  onDanceNameInput(e) {
    const val = e.detail.value || '';
    const clean = sanitizeDanceName(val);
    this.setData({
      danceNameInput: val,
      sanitizedName: clean,
      duplicateUsbTitles: this.computeDuplicateTitles(clean),
      nameErrorActive: clean ? false : this.data.nameErrorActive,
    });
  },

  handleClearName() {
    this.setData({
      danceNameInput: '',
      sanitizedName: '',
      duplicateUsbTitles: '',
      focusNameInput: true,
    });
  },

  handleAppendSuffix(e) {
    const suffix = e.currentTarget.dataset.suffix || '';
    const updated = appendDanceSuffix(this.data.danceNameInput, suffix);
    const clean = sanitizeDanceName(updated);
    safeVibrate('light');
    this.setData({
      danceNameInput: updated,
      sanitizedName: clean,
      duplicateUsbTitles: this.computeDuplicateTitles(clean),
      nameErrorActive: false,
    });
  },

  // ================== U 盘歌曲库逻辑（浏览 / 搜索 / 增删改查） ==================

  computeDuplicateTitles(cleanName) {
    const songs = (this.data.usbCatalog && this.data.usbCatalog.songs) || [];
    const matches = findDuplicateUsbSongs(cleanName, songs, 3);
    if (!matches.length) return '';
    return matches.map((s) => `《${s.title}》`).join('、');
  },

  applyUsbCatalogToView(catalog) {
    const safeCatalog = catalog || {
      schemaVersion: 1,
      version: 0,
      usbId: '',
      usbLabel: '广场舞 U 盘',
      lastSyncedAt: null,
      updatedAt: new Date().toISOString(),
      songs: [],
    };
    const songs = Array.isArray(safeCatalog.songs) ? safeCatalog.songs : [];
    const pendingCount = songs.filter(
      (s) =>
        s.syncStatus === 'pending_add' ||
        s.syncStatus === 'pending_rename' ||
        s.syncStatus === 'pending_delete'
    ).length;

    const query = String(this.data.usbSearchQuery || '').trim().toLowerCase();
    const filterMode = this.data.usbFilterMode || 'all';
    const filtered = songs
      .filter((s) => {
        if (
          filterMode === 'pending' &&
          s.syncStatus !== 'pending_add' &&
          s.syncStatus !== 'pending_rename' &&
          s.syncStatus !== 'pending_delete'
        ) {
          return false;
        }
        if (!query) return true;
        const inTags = Array.isArray(s.tags) && s.tags.some((t) => String(t).toLowerCase().includes(query));
        return (
          String(s.title || '').toLowerCase().includes(query) ||
          String(s.fileName || '').toLowerCase().includes(query) ||
          String(s.pendingFileName || '').toLowerCase().includes(query) ||
          String(s.note || '').toLowerCase().includes(query) ||
          inTags
        );
      })
      .map((s, idx) => decorateSongForView(s, idx));

    this.setData({
      usbCatalog: safeCatalog,
      usbSongsCount: songs.length,
      usbPendingCount: pendingCount,
      usbLastSyncedText: formatShortTime(safeCatalog.lastSyncedAt),
      filteredUsbSongs: filtered,
      duplicateUsbTitles: this.computeDuplicateTitles(this.data.sanitizedName),
    });
  },

  async loadUsbCatalog(silent = false) {
    this.setData({ usbLoading: true });
    try {
      const catalog = await fetchUsbCatalog(DEFAULT_PIN);
      this.applyUsbCatalogToView(catalog);
    } catch (err) {
      if (!silent) {
        wx.showToast({
          title: (err && err.message) || '加载歌单失败',
          icon: 'none',
        });
      }
    } finally {
      this.setData({ usbLoading: false });
    }
  },

  handleSwitchTab(e) {
    const tab = e.currentTarget.dataset.tab || 'upload';
    this.setData({ activeTab: tab });
    if (tab === 'usb' && !this.data.usbCatalog) {
      this.loadUsbCatalog(false);
    }
  },

  handleRefreshUsbCatalog() {
    this.loadUsbCatalog(false);
  },

  onUsbSearchInput(e) {
    const val = e.detail.value || '';
    this.setData({ usbSearchQuery: val }, () => {
      this.applyUsbCatalogToView(this.data.usbCatalog);
    });
  },

  handleClearUsbSearch() {
    this.setData({ usbSearchQuery: '' }, () => {
      this.applyUsbCatalogToView(this.data.usbCatalog);
    });
  },

  handleChangeUsbFilter(e) {
    const mode = e.currentTarget.dataset.mode || 'all';
    this.setData({ usbFilterMode: mode }, () => {
      this.applyUsbCatalogToView(this.data.usbCatalog);
    });
  },

  buildTagsMap(tags) {
    const map = {};
    (tags || []).forEach((t) => {
      map[t] = true;
    });
    return map;
  },

  openUsbAddModal() {
    this.setData({
      usbModalVisible: true,
      usbModalMode: 'add',
      usbModalSongId: '',
      usbModalTitle: '',
      usbModalNote: '',
      usbModalTags: [],
      usbModalTagsMap: {},
    });
  },

  openUsbEditModal(e) {
    const id = e.currentTarget.dataset.id;
    const songs = (this.data.usbCatalog && this.data.usbCatalog.songs) || [];
    const target = songs.find((s) => s.id === id);
    if (!target) return;
    const tags = Array.isArray(target.tags) ? target.tags.slice() : [];
    this.setData({
      usbModalVisible: true,
      usbModalMode: 'edit',
      usbModalSongId: target.id,
      usbModalTitle: target.pendingFileName ? stripFileExtension(target.pendingFileName) : target.title,
      usbModalNote: target.note || '',
      usbModalTags: tags,
      usbModalTagsMap: this.buildTagsMap(tags),
    });
  },

  closeUsbModal() {
    this.setData({ usbModalVisible: false });
  },

  onUsbModalTitleInput(e) {
    this.setData({ usbModalTitle: e.detail.value || '' });
  },

  onUsbModalNoteInput(e) {
    this.setData({ usbModalNote: e.detail.value || '' });
  },

  handleToggleUsbModalTag(e) {
    const tag = e.currentTarget.dataset.tag;
    if (!tag) return;
    const next = (this.data.usbModalTags || []).slice();
    const idx = next.indexOf(tag);
    if (idx >= 0) next.splice(idx, 1);
    else if (next.length < 8) next.push(tag);
    this.setData({
      usbModalTags: next,
      usbModalTagsMap: this.buildTagsMap(next),
    });
  },

  async persistUsbCatalog(nextDoc, successTitle) {
    const current = this.data.usbCatalog || { version: 0 };
    this.setData({ usbSaving: true });
    try {
      const saved = await saveUsbCatalog(nextDoc, current.version || 0, DEFAULT_PIN);
      this.applyUsbCatalogToView(saved);
      wx.showToast({ title: successTitle || '已保存', icon: 'success' });
      return true;
    } catch (err) {
      if (err && err.isConflict && err.currentCatalog) {
        this.applyUsbCatalogToView(err.currentCatalog);
      }
      wx.showToast({ title: (err && err.message) || '保存失败', icon: 'none' });
      return false;
    } finally {
      this.setData({ usbSaving: false });
    }
  },

  async handleSubmitUsbModal() {
    const catalog = this.data.usbCatalog || {
      schemaVersion: 1,
      version: 0,
      usbId: '',
      usbLabel: '广场舞 U 盘',
      lastSyncedAt: null,
      updatedAt: new Date().toISOString(),
      songs: [],
    };
    const now = new Date().toISOString();
    const rawTitle = String(this.data.usbModalTitle || '').trim();
    const note = String(this.data.usbModalNote || '').trim();
    const tags = (this.data.usbModalTags || []).slice();

    if (this.data.usbModalMode === 'add') {
      const cleanFileName = sanitizeUsbFileName(rawTitle, '.mp4');
      if (!cleanFileName) {
        wx.showToast({ title: '请先输入歌曲名字', icon: 'none' });
        return;
      }
      const dup = (catalog.songs || []).some(
        (s) =>
          s.syncStatus !== 'pending_delete' &&
          String(s.pendingFileName || s.fileName || '').toLowerCase() === cleanFileName.toLowerCase()
      );
      if (dup) {
        wx.showToast({ title: '歌单里已有同名歌曲', icon: 'none' });
        return;
      }
      const newSong = {
        id: generateSongId(),
        title: stripFileExtension(cleanFileName),
        fileName: cleanFileName,
        relativeDir: '',
        size: 0,
        lastModified: now,
        tags,
        note,
        syncStatus: 'manual_only',
        createdAt: now,
        updatedAt: now,
      };
      const ok = await this.persistUsbCatalog(
        Object.assign({}, catalog, { songs: [newSong].concat(catalog.songs || []) }),
        '已登记新歌'
      );
      if (ok) this.setData({ usbModalVisible: false });
      return;
    }

    const target = (catalog.songs || []).find((s) => s.id === this.data.usbModalSongId);
    if (!target) return;
    const ext = extractMediaExtension(target.fileName, '.mp4');
    const nextFileName = sanitizeUsbFileName(rawTitle, ext);
    if (!nextFileName) {
      wx.showToast({ title: '歌曲名字不能为空', icon: 'none' });
      return;
    }

    const conflict = (catalog.songs || []).some(
      (s) =>
        s.id !== target.id &&
        s.syncStatus !== 'pending_delete' &&
        String(s.pendingFileName || s.fileName || '').toLowerCase() === nextFileName.toLowerCase()
    );
    if (conflict) {
      wx.showToast({ title: '已有同名歌曲', icon: 'none' });
      return;
    }

    const nameChanged = nextFileName !== target.fileName;
    const updated = Object.assign({}, target, {
      title: stripFileExtension(nextFileName),
      tags,
      note,
      updatedAt: now,
    });
    if (target.syncStatus === 'manual_only' || target.syncStatus === 'pending_add') {
      updated.fileName = nextFileName;
    } else if (nameChanged) {
      updated.syncStatus = 'pending_rename';
      updated.pendingFileName = nextFileName;
    } else if (target.syncStatus === 'pending_rename') {
      updated.syncStatus = 'synced';
      delete updated.pendingFileName;
    }

    const nextSongs = (catalog.songs || []).map((s) => (s.id === target.id ? updated : s));
    const ok = await this.persistUsbCatalog(
      Object.assign({}, catalog, { songs: nextSongs }),
      nameChanged ? '已记为待改名' : '修改已保存'
    );
    if (ok) this.setData({ usbModalVisible: false });
  },

  async handleRevertUsbSong(e) {
    const id = e.currentTarget.dataset.id;
    const catalog = this.data.usbCatalog;
    if (!catalog) return;
    const now = new Date().toISOString();
    const nextSongs = (catalog.songs || []).map((s) => {
      if (s.id !== id) return s;
      const copy = Object.assign({}, s, {
        title: stripFileExtension(s.fileName),
        syncStatus: 'synced',
        updatedAt: now,
      });
      delete copy.pendingFileName;
      return copy;
    });
    await this.persistUsbCatalog(Object.assign({}, catalog, { songs: nextSongs }), '已撤销更改');
  },

  getPlayableUsbSongs() {
    return (this.data.filteredUsbSongs || []).filter(
      (s) => Boolean(s.mediaKey) && s.syncStatus !== 'pending_delete'
    );
  },

  handlePlayUsbSong(e) {
    const id = e.currentTarget.dataset.id;
    const list = this.getPlayableUsbSongs();
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) {
      wx.showToast({ title: '该歌曲暂未上传可播视频', icon: 'none' });
      return;
    }
    const target = list[idx];
    this.setData({
      playerVisible: true,
      playingSongId: target.id,
      playingSongTitle: target.title,
      playingSongUrl: buildUsbMediaStreamUrl(target.mediaKey, DEFAULT_PIN),
      playingSongIndexText: `${idx + 1}/${list.length}`,
    });
  },

  handlePlayPrevNext(e) {
    const step = Number(e.currentTarget.dataset.step) || 1;
    const list = this.getPlayableUsbSongs();
    if (list.length <= 1) return;
    const curIdx = list.findIndex((s) => s.id === this.data.playingSongId);
    const nextIdx = (curIdx + step + list.length) % list.length;
    const target = list[nextIdx];
    this.setData({
      playingSongId: target.id,
      playingSongTitle: target.title,
      playingSongUrl: buildUsbMediaStreamUrl(target.mediaKey, DEFAULT_PIN),
      playingSongIndexText: `${nextIdx + 1}/${list.length}`,
    });
  },

  handleVideoEnded() {
    const list = this.getPlayableUsbSongs();
    if (list.length <= 1) return;
    this.handlePlayPrevNext({ currentTarget: { dataset: { step: 1 } } });
  },

  handleClosePlayer() {
    this.setData({
      playerVisible: false,
      playingSongUrl: '',
    });
  },

  handleDeleteUsbSong(e) {
    const id = e.currentTarget.dataset.id;
    const catalog = this.data.usbCatalog;
    if (!catalog) return;
    const target = (catalog.songs || []).find((s) => s.id === id);
    if (!target) return;

    const isVirtual = target.syncStatus === 'manual_only' || target.syncStatus === 'pending_add';
    wx.showModal({
      title: `删除《${target.title}》`,
      content: isVirtual
        ? '这首歌还未写进 U 盘，确定直接从歌单移除吗？'
        : '会先标记为「待删除」，下次插 U 盘同步时才真正删除，期间随时可撤销。',
      confirmText: '确认删除',
      confirmColor: '#dc2626',
      success: async (res) => {
        if (!res.confirm) return;
        const now = new Date().toISOString();
        const nextSongs = isVirtual
          ? (catalog.songs || []).filter((s) => s.id !== id)
          : (catalog.songs || []).map((s) => {
              if (s.id !== id) return s;
              const copy = Object.assign({}, s, {
                syncStatus: 'pending_delete',
                updatedAt: now,
              });
              delete copy.pendingFileName;
              return copy;
            });
        await this.persistUsbCatalog(
          Object.assign({}, catalog, { songs: nextSongs }),
          isVirtual ? '已移除' : '已标为待删除'
        );
      },
    });
  },

  triggerNameRequiredFeedback() {
    safeVibrate('heavy');
    this.setData(
      {
        nameErrorActive: true,
        shakeActive: false,
      },
      () => {
        setTimeout(() => {
          this.setData({
            shakeActive: true,
            focusNameInput: true,
          });
        }, 30);
      }
    );
  },

  // ================== 选视频与分片上传逻辑 ==================

  pickAlbumVideoOriginal() {
    return new Promise(async (resolve, reject) => {
      // 1. 若支持微信官方隐私协议鉴权，先主动触发合规检测
      if (typeof wx.requirePrivacyAuthorize === 'function') {
        await new Promise((res) => {
          wx.requirePrivacyAuthorize({
            success: () => res(true),
            fail: (err) => {
              console.warn('[requirePrivacyAuthorize fail]', err);
              res(false);
            },
          });
        });
      }

      // 2. 调用官方选取媒体接口
      if (typeof wx.chooseMedia === 'function') {
        wx.chooseMedia({
          count: 1,
          mediaType: ['video'],
          sourceType: ['album'], // 仅拉起手机相册，避免误触打开相机
          sizeType: ['original'], // 强制原画直传，跳过微信耗时压缩并保留高清画质
          success(res) {
            const item = res.tempFiles && res.tempFiles[0];
            if (!item || !item.tempFilePath) {
              reject(new Error('未获取到所选视频文件'));
              return;
            }
            resolve({
              tempFilePath: item.tempFilePath,
              size: Number(item.size) || 0,
            });
          },
          fail(err) {
            console.error('[chooseMedia fail]', err);
            reject(err);
          },
        });
      } else {
        wx.chooseVideo({
          sourceType: ['album'],
          compressed: false,
          success(res) {
            resolve({
              tempFilePath: res.tempFilePath,
              size: Number(res.size) || 0,
            });
          },
          fail(err) {
            console.error('[chooseVideo fail]', err);
            reject(err);
          },
        });
      }
    });
  },

  async handleSelectAndUpload() {
    const cleanName = sanitizeDanceName(this.data.danceNameInput);
    if (!cleanName) {
      this.triggerNameRequiredFeedback();
      return;
    }

    let picked;
    try {
      picked = await this.pickAlbumVideoOriginal();
    } catch (err) {
      const msg = (err && err.errMsg) || (typeof err === 'string' ? err : '');
      console.warn('[handleSelectAndUpload catch]', err);

      if (msg.includes('cancel')) {
        return; // 用户主动取消选视频，静默返回
      }

      // 微信隐私指引在腾讯后台尚未审核完成或未生效
      if (
        msg.includes('api scope is not declared in the privacy agreement') ||
        (msg.includes('privacy') && msg.includes('declared'))
      ) {
        this.showLargeAlert(
          '微信隐私指引生效中',
          '后台刚提交的《用户隐私保护指引》需微信官方审核数分钟。审核通过后，请下拉微信聊天界面删除本小程序并重新扫码进入。',
          { icon: '⏳' }
        );
        return;
      }

      // 系统相册访问权限被拒绝（iOS / Android 系统权限）
      if (msg.includes('auth deny') || msg.includes('authorize:fail')) {
        this.showLargeAlert(
          '需要相册访问权限',
          '小程序相册权限未开启。请点击下方按钮前往设置页面开启相册权限。',
          { action: 'openSetting', icon: '🔒' }
        );
        return;
      }

      if (msg.includes('privacy') || msg.includes('authorize')) {
        this.showLargeAlert(
          '需要相册访问权限',
          '请允许小程序读取手机相册以便选择要上传的视频。若刚在后台更新了隐私协议，请稍候几分钟微信后台生效。',
          { icon: '🛡️' }
        );
        return;
      }

      this.showLargeAlert('选取视频未成功', msg || '无法读取相册视频，请重试');
      return;
    }

    if (!picked.size || picked.size <= 0) {
      this.showLargeAlert('视频文件无效', '所选视频文件大小为 0，请重新选择其他视频');
      return;
    }

    if (picked.size > MAX_FILE_SIZE_BYTES) {
      safeVibrate('heavy');
      this.showLargeAlert('视频文件过大', OVERSIZE_ERROR_MESSAGE);
      return;
    }

    await this.startUploadProcess(picked, cleanName);
  },

  async startUploadProcess(videoFile, cleanDanceName) {
    this.pendingRetryFile = videoFile;
    setScreenKeepAwake(true);

    this.setData({
      stage: 'uploading',
      uploadingTitle: cleanDanceName,
      uploadPercent: 0,
      uploadedMBText: '0.0 MB',
      totalMBText: formatFileSizeMB(videoFile.size),
      partNumber: 1,
      totalParts: Math.max(1, Math.ceil(videoFile.size / (8 * 1024 * 1024))),
      errorMessage: '',
      hasPendingRetry: true,
    });

    const { promise, abort } = uploadVideoToCloud({
      filePath: videoFile.tempFilePath,
      fileSize: videoFile.size,
      danceName: cleanDanceName,
      pin: DEFAULT_PIN || 'DancerAt654321',
      onProgress: ({ loaded, total, percent, partNumber, totalParts }) => {
        this.setData({
          uploadPercent: percent,
          uploadedMBText: formatFileSizeMB(loaded),
          totalMBText: formatFileSizeMB(total),
          partNumber: partNumber || 1,
          totalParts: totalParts || 1,
        });
      },
    });

    activeUploadAbort = abort;

    try {
      const result = await promise;
      activeUploadAbort = null;
      this.pendingRetryFile = null;
      safeVibrate('light');
      this.setData({
        stage: 'success',
        uploadPercent: 100,
        succeededDanceTitle: result.danceTitle,
        succeededFileName: result.fileName,
        hasPendingRetry: false,
      });
    } catch (err) {
      activeUploadAbort = null;
      if (err && err.isCancelled) {
        this.setData({
          stage: 'idle',
          uploadPercent: 0,
        });
        return;
      }

      safeVibrate('heavy');
      this.setData({
        stage: 'error',
        errorMessage: (err && err.message) || '上传过程中连接中断，请点击重试',
        hasPendingRetry: Boolean(this.pendingRetryFile),
      });
    } finally {
      setScreenKeepAwake(false);
    }
  },

  handleCancelUploading() {
    if (activeUploadAbort) {
      activeUploadAbort();
      activeUploadAbort = null;
    }
    setScreenKeepAwake(false);
    this.setData({
      stage: 'idle',
      uploadPercent: 0,
    });
  },

  async handleRetryUpload() {
    const cleanName = sanitizeDanceName(this.data.danceNameInput);
    if (!this.pendingRetryFile || !cleanName) {
      this.setData({ stage: 'idle' });
      return;
    }
    await this.startUploadProcess(this.pendingRetryFile, cleanName);
  },

  handleBackToEdit() {
    this.setData({
      stage: 'idle',
      errorMessage: '',
    });
  },

  handleResetForNext() {
    this.pendingRetryFile = null;
    this.setData({
      danceNameInput: '',
      sanitizedName: '',
      nameErrorActive: false,
      shakeActive: false,
      stage: 'idle',
      uploadPercent: 0,
      succeededDanceTitle: '',
      succeededFileName: '',
      errorMessage: '',
      hasPendingRetry: false,
    });
  },
});
