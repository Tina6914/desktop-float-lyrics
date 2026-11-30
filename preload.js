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
    ipcRenderer.send('pipeline:trigger');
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
});