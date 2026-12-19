'use strict';

/**
 * 阶段 2 设置项持久化（userData/settings.json）
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  autoPipeline: true,
  whisperModel: 'small',
  libraryPath: '',
  separateVocals: true,
  lyricsSimilarityThreshold: 0.35,
  announceUnknownLibrary: false,
  // v1.4：关闭窗口行为。tray=最小化到托盘（默认，保持原有逻辑），exitApp=完全退出程序
  closeWindowAction: 'tray',
};

// v1.4：合法取值白名单，其余一律回退默认值
const CLOSE_ACTIONS = ['tray', 'exitApp'];

/**
 * v1.4：归一化「关闭窗口行为」。
 * 旧版本没有该字段、字段值非法（含配置损坏产生的脏值）时一律回退 tray，不抛错、不影响现有用户。
 */
function normalizeCloseWindowAction(value) {
  return CLOSE_ACTIONS.indexOf(value) !== -1 ? value : 'tray';
}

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
    // v1.4：读取时归一化；内存中修正非法值，但不主动重写用户配置文件
    if (key === 'closeWindowAction') {
      return normalizeCloseWindowAction(this.data[key]);
    }
    return this.data[key];
  }

  set(key, value) {
    const next = key === 'closeWindowAction' ? normalizeCloseWindowAction(value) : value;
    this.data[key] = next;
    this.save();
    return next;
  }

  toggle(key) {
    return this.set(key, !this.data[key]);
  }

  all() {
    return Object.assign({}, this.data);
  }
}

module.exports = { SettingsStore, DEFAULTS, CLOSE_ACTIONS, normalizeCloseWindowAction };