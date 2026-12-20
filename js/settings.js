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
  // v1.5：自动更新检测。updateCheckEnabled=启动时是否检查更新（默认开启）；
  // updateSourceUrl=更新源地址（指向 version.json 的 http/https 地址，空串表示未配置，不检查）
  updateCheckEnabled: true,
  updateSourceUrl: '',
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

/**
 * v1.5：归一化「自动更新检查」开关。
 * 只有显式 false（含字符串 'false'、0）才算关闭；缺失、脏值一律按开启处理，保证旧配置行为连续。
 */
function normalizeUpdateCheckEnabled(value) {
  if (value === false || value === 0 || value === 'false') return false;
  return true;
}

/**
 * v1.5：归一化「更新源地址」。
 * 仅接受 http/https 绝对地址；以目录结尾时自动补 version.json；
 * 空值或非法值一律回退空串（视为未配置，检查流程直接静默跳过），不抛错、不影响现有用户。
 */
function normalizeUpdateSourceUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (!raw.startsWith('http://') && !raw.startsWith('https://')) return '';
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    return '';
  }
  if (!url.hostname) return '';
  let pathname = url.pathname;
  if (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  if (!pathname.toLowerCase().endsWith('/version.json')) pathname = pathname + '/version.json';
  url.pathname = pathname;
  return url.toString();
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
    // v1.5：更新检查相关字段同样读取时归一化
    if (key === 'updateCheckEnabled') {
      return normalizeUpdateCheckEnabled(this.data[key]);
    }
    if (key === 'updateSourceUrl') {
      return normalizeUpdateSourceUrl(this.data[key]);
    }
    return this.data[key];
  }

  set(key, value) {
    let next = value;
    if (key === 'closeWindowAction') next = normalizeCloseWindowAction(value);
    else if (key === 'updateCheckEnabled') next = normalizeUpdateCheckEnabled(value);
    else if (key === 'updateSourceUrl') next = normalizeUpdateSourceUrl(value);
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

module.exports = {
  SettingsStore,
  DEFAULTS,
  CLOSE_ACTIONS,
  normalizeCloseWindowAction,
  normalizeUpdateCheckEnabled,
  normalizeUpdateSourceUrl,
};