'use strict';

/**
 * 阶段 2 设置项持久化（userData/settings.json）
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  autoPipeline: true,
  whisperModel: 'small',
  libraryPath: 'D:\\虚拟C盘\\曲库',
  separateVocals: true,
  lyricsSimilarityThreshold: 0.35,
  announceUnknownLibrary: false,
};

class SettingsStore {
  constructor(userDataDir) {
    this.filePath = path.join(userDataDir, 'settings.json');
    this.data = Object.assign({}, DEFAULTS);
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.data = Object.assign({}, DEFAULTS, parsed);
      }
    } catch (_) {
      this.data = Object.assign({}, DEFAULTS);
    }
    return this.data;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('[settings] 保存失败:', err.message);
    }
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
    return value;
  }

  toggle(key) {
    return this.set(key, !this.data[key]);
  }

  all() {
    return Object.assign({}, this.data);
  }
}

module.exports = { SettingsStore, DEFAULTS };