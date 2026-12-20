'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const handler = (_event, data) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('lyricsAPI', {
  /**
   * 播放状态（SMTC）
   */
  onState(callback) {
    return subscribe('player:state', callback);
  },

  /**
   * 对齐后的歌词单元
   */
  onLyrics(callback) {
    return subscribe('lyrics:update', callback);
  },

  /**
   * 流水线状态
   */
  onPipeline(callback) {
    return subscribe('pipeline:status', callback);
  },

  /**
   * 阶段 3-3：缓存相关轻量提示（缓存异常 / 保存失败 / 权限不足）
   */
  onNotice(callback) {
    return subscribe('notice:show', callback);
  },

  /**
   * 隐藏悬浮窗（回到托盘）
   */
  hideWindow() {
    ipcRenderer.send('window:hide');
  },

  /**
   * 手动为当前歌曲触发识别（对应悬浮窗「识别」按钮）
   */
  triggerRecognize() {
    // 改为 invoke 以便拿到触发结果（未播放 / 曲库未配置 / 未命中 / 忙 等），供渲染层做失败兜底
    return ipcRenderer.invoke('pipeline:trigger');
  },

  /**
   * 曲库路径可视化选择：唤起系统原生文件夹选择对话框
   * @returns {Promise<string|null>} 选定目录路径；用户取消返回 null；校验/保存失败时 reject（附带原因）
   */
  selectLibraryPath() {
    return ipcRenderer.invoke('settings:select-library').then((res) => {
      if (res && res.ok && res.path) return res.path;
      if (res && res.canceled) return null;
      const message = (res && res.message) || '选择曲库目录失败';
      throw new Error(message);
    });
  },

  /**
   * v1.4：应用设置（当前仅「关闭窗口行为」tray / exitApp）
   */
  settings: {
    getCloseAction() {
      return ipcRenderer.invoke('settings:close-action');
    },
    setCloseAction(value) {
      return ipcRenderer.invoke('settings:close-action', value);
    },
    // v1.4：订阅「关闭窗口行为」变更，悬浮窗据此实时切换关闭按钮提示文案
    onChanged(callback) {
      return subscribe('settings:changed', callback);
    },
    // v1.5：自动更新检查开关与更新源地址
    getUpdateConfig() {
      return ipcRenderer.invoke('settings:update-config');
    },
    setUpdateConfig(payload) {
      return ipcRenderer.invoke('settings:update-config', payload);
    },
  },

  // v1.4：设置窗口自身控制
  settingsWindow: {
    close() {
      ipcRenderer.send('settings:close');
    },
  },

  /**
   * 弹窗窗口 API（确认 / 手动导入）
   */
  prompt: {
    onData(callback) {
      return subscribe('prompt:data', callback);
    },
    onImportResult(callback) {
      return subscribe('prompt:import-result', callback);
    },
    ready() {
      ipcRenderer.send('prompt:ready');
    },
    confirm(mode) {
      const value = typeof mode === 'string' ? mode : mode ? 'full' : 'no';
      ipcRenderer.send('prompt:confirm', value);
    },
    submitImport(text) {
      ipcRenderer.send('prompt:submit-import', String(text || ''));
    },
    close() {
      ipcRenderer.send('prompt:close');
    },
  },

  /**
   * 阶段 4-1：本地歌词缓存查询（列表页）
   */
  cache: {
    list() {
      return ipcRenderer.invoke('cache:list');
    },
    // 阶段 4：查询当前歌曲是否存在有效本地缓存（控制悬浮窗【修改】按钮显隐）
    has(track) {
      return ipcRenderer.invoke('cache:has', track);
    },
    // 阶段 4：打开当前歌曲缓存歌词编辑窗口（独立单栏窗口）
    openEdit() {
      ipcRenderer.send('cache:open-edit');
    },
    close() {
      ipcRenderer.send('cache:close');
    },
  },

  // 阶段 4：缓存歌词编辑窗口（独立单栏）
  cacheEdit: {
    onData(callback) {
      return subscribe('cache-edit:data', callback);
    },
    onSaveResult(callback) {
      return subscribe('cache-edit:save-result', callback);
    },
    ready() {
      ipcRenderer.send('cache-edit:ready');
    },
    save(text) {
      ipcRenderer.send('cache-edit:save', String(text || ''));
    },
    close() {
      ipcRenderer.send('cache-edit:close');
    },
  },

  // v1.2：本地简易更新（检查 / 复制校验 / 准备安装 / 选择更新源）
  update: {
    // 读取当前版本、运行形态、更新源目录
    source() {
      return ipcRenderer.invoke('update:source');
    },
    // 检查更新（只读，不下载）
    check() {
      return ipcRenderer.invoke('update:check');
    },
    // 立即更新：复制安装包到临时目录并校验 SHA-256，成功后准备安装
    apply() {
      return ipcRenderer.invoke('update:apply');
    },
    // 选择本地 / 局域网更新源目录
    chooseSource() {
      return ipcRenderer.invoke('update:choose-source');
    },
    // 安装准备阶段的状态（如启动安装程序失败）
    onStatus(callback) {
      return subscribe('update:status', callback);
    },
    // 以后再说 / 关闭更新窗口
    dismiss() {
      ipcRenderer.send('update:dismiss');
    },
    close() {
      ipcRenderer.send('update:close');
    },
  },
});