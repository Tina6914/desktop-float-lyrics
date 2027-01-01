'use strict';

/**
 * 阶段 2 设置项持久化（userData/settings.json）
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * v1.5.8：内置写死的官方默认更新源。
 * 用 `releases/latest` 形式，GitHub 会自动重定向到最新发布版的同名资产，
 * 因此以后发新版无需改客户端代码，普通用户开箱即可检查更新。
 */
const DEFAULT_UPDATE_SOURCE_URL =
  'https://github.com/Tina6914/desktop-float-lyrics/releases/latest/download/version.json';

/**
 * v1.5.8 修订：官方发布页地址。检查或下载失败时给用户一条能自己走通的路
 * （打开发布页手动下载安装包），不再让「连接更新源超时」变成死胡同。
 * 与内置更新源同源，发新版不需要改两处。
 */
const DEFAULT_RELEASES_PAGE_URL =
  'https://github.com/Tina6914/desktop-float-lyrics/releases/latest';

const DEFAULTS = {
  autoPipeline: true,
  whisperModel: 'small',
  libraryPath: '',
  separateVocals: true,
  // v2.1.0：识别逻辑改为歌词库驱动，原「ASR 文本相似度准入门槛」已废弃，
  // 该字段不再出现在 DEFAULTS；旧配置中的残留值在 load/save 时清理（不回写用户数据以外的内容）
  announceUnknownLibrary: false,
  // v1.4：关闭窗口行为。tray=最小化到托盘（默认，保持原有逻辑），exitApp=完全退出程序
  closeWindowAction: 'tray',
  // v1.5：自动更新检测。updateCheckEnabled=启动时是否检查更新（默认开启）。
  // v1.5.8 纠偏（用户裁定 r92）：**取消更新源配置能力** —— 新版本统一从内置官方网络地址
  // （DEFAULT_UPDATE_SOURCE_URL，GitHub Releases）拉取 version.json 并下载安装包，
  // 用户不再需要、也不允许指定任何地址或本地文件夹；旧配置遗留的 updateSourceUrl /
  // updateSourceDir 读取时一律忽略（见 SettingsStore.get），避免把客户端钉在历史版本清单上。
  updateCheckEnabled: true,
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

/** 是否为 http/https 开头的远程地址 */
function isRemoteSource(value) {
  const raw = String(value == null ? '' : value).trim();
  return raw.startsWith('http://') || raw.startsWith('https://');
}

/**
 * v1.5.8 纠偏（r92）：是否为开发者调试用的本地更新源目录（仅环境变量 UPDATE_SOURCE_DIR 传入）。
 * 面向真实用户的界面与配置里已不存在任何本地目录入口。
 */
function looksLikeLocalPath(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return false;
  if (/^[a-zA-Z]:[\\/]/.test(raw)) return true;
  if (raw.startsWith('\\\\')) return true;
  if (raw.startsWith('/')) return true;
  return /[\\/]/.test(raw);
}

/**
 * v1.5.8 纠偏（r92）：更新源固定为网络地址，本函数只用于规范化「远程清单地址」
 * （内置官方源与环境变量 UPDATE_SOURCE_URL 调试通道共用）：
 * 以 http:// 或 https:// 开头时补全 version.json 文件名；其余（含一切本地路径写法）返回空串。
 */
function normalizeUpdateSourceUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || !isRemoteSource(raw)) return '';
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
        // v1.8.8（N4）：两个已废弃的更新源死字段不再允许驻留（旧版本写进过用户配置）
        delete this.data.updateSourceUrl;
        delete this.data.updateSourceDir;
        // v2.1.0：歌词库驱动识别逻辑不再使用 ASR 文本相似度阈值（配置迁移）
        delete this.data.lyricsSimilarityThreshold;
      }
    } catch (_) {
      this.data = Object.assign({}, DEFAULTS);
    }
    return this.data;
  }

save() {
    try {
      // v1.8.8（N4）：写盘前兜底剔除两个废弃更新源字段，避免旧字段永久驻留
      delete this.data.updateSourceUrl;
      delete this.data.updateSourceDir;
      // v2.1.0：写盘前同样剔除已废弃的相似度阈值字段
      delete this.data.lyricsSimilarityThreshold;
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
    // v1.5：更新检查开关读取时归一化
    if (key === 'updateCheckEnabled') {
      return normalizeUpdateCheckEnabled(this.data[key]);
    }
    // v1.5.8 纠偏（r93）：更新源不再可配置。历史版本写进用户配置文件的
    // updateSourceUrl / updateSourceDir（本机实测现值为 v1.5.7 清单地址）一律按空值忽略，
    // 使客户端固定走内置官方源；此处只忽略、不回写用户配置文件，不改动用户其它数据。
    if (key === 'updateSourceUrl' || key === 'updateSourceDir') {
      return '';
    }
    return this.data[key];
  }

  set(key, value) {
    let next = value;
    // v1.5.8 纠偏（r92）：更新源已从可写配置中移除，写入请求直接忽略（不落盘、不改用户文件）
    if (key === 'updateSourceUrl' || key === 'updateSourceDir') return '';
    // v2.1.0：ASR 相似度阈值已废弃，写入请求同样忽略
    if (key === 'lyricsSimilarityThreshold') return '';
    if (key === 'closeWindowAction') next = normalizeCloseWindowAction(value);
    else if (key === 'updateCheckEnabled') next = normalizeUpdateCheckEnabled(value);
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
  // v1.5.8：内置官方默认更新源与远程源识别
  DEFAULT_UPDATE_SOURCE_URL,
  // v1.5.8 修订：官方发布页（检查/下载失败时的手动兜底入口）
  DEFAULT_RELEASES_PAGE_URL,
  isRemoteSource,
  looksLikeLocalPath,
  normalizeCloseWindowAction,
  normalizeUpdateCheckEnabled,
  normalizeUpdateSourceUrl,
};