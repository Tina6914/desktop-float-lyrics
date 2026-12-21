'use strict';

/**
 * 布局测试专用 preload：提供与真实 preload 兼容的 window.lyricsAPI，
 * 并允许测试主进程通过 IPC（test:state / test:lyrics / test:pipeline）注入数据，
 * 不影响真实业务逻辑，仅用于渲染层布局校验。
 */

const { contextBridge, ipcRenderer } = require('electron');

const listeners = { state: [], lyrics: [], pipeline: [], notice: [] };

function register(channel, key) {
  ipcRenderer.on(channel, (_event, data) => {
    for (const cb of listeners[key]) {
      try {
        cb(data);
      } catch (_) {
        /* ignore */
      }
    }
  });
}

register('test:state', 'state');
register('test:lyrics', 'lyrics');
register('test:pipeline', 'pipeline');
register('test:notice', 'notice');

contextBridge.exposeInMainWorld('lyricsAPI', {
  onState(cb) {
    listeners.state.push(cb);
  },
  onLyrics(cb) {
    listeners.lyrics.push(cb);
  },
  onPipeline(cb) {
    listeners.pipeline.push(cb);
  },
  onNotice(cb) {
    listeners.notice.push(cb);
  },
  hideWindow() {},
  triggerRecognize() {
    return Promise.resolve({ ok: true, reason: '' });
  },
  selectLibraryPath() {
    return Promise.resolve(null);
  },
  cache: {
    has() {
      return Promise.resolve({ ok: true, has: false });
    },
    list() {
      return Promise.resolve({ ok: true, entries: [] });
    },
    openEdit() {},
    close() {},
  },
  cacheEdit: {
    onData() {},
    onSaveResult() {},
    ready() {},
    save() {},
    close() {},
  },
  update: {
    source() {
      return Promise.resolve({ ok: true, currentVersion: '1.2.0', mode: 'installer', sourceDir: 'x' });
    },
    check() {
      return Promise.resolve({ ok: true, hasUpdate: false, currentVersion: '1.2.0' });
    },
    apply() {
      return Promise.resolve({ ok: false, reason: 'no-update' });
    },
    // v1.5.8 纠偏（r92）：chooseSource（选本地更新源）已随该能力从 preload 移除
    openSettings() {
      return Promise.resolve({ ok: true });
    },
    onStatus() {},
    dismiss() {},
    close() {},
  },
});