'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, screen, ipcMain, shell, dialog, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const { SettingsStore, DEFAULT_RELEASES_PAGE_URL } = require('./js/settings');
// v1.8.7 M15：发布页地址按「本次生效源」派生（更新源模块只提供纯函数）
const releaseUrlHelper = require('./js/update-sources');
const { LibraryIndex } = require('./js/library');
const { PipelineManager } = require('./js/pipeline');
const { LyricsCache } = require('./js/lyrics-cache');
const { Updater, UPDATE_INTENT_TTL_MS } = require('./js/updater');
// v1.8.1：增量回退时把「为什么」带出界面，便于用户截图回传与日志对账
const { deltaReasonText } = require('./js/delta-diag');
// v1.9.5（F10）：装后自检要 stat 的是 `resources/app.asar` 本体——Electron 主进程的 fs 被 asar
// 补丁接管，会把它当「目录」响应（stat 成功但 size 恒为 0），必须用 original-fs 才看得到真实字节数。
const fsx = require('./js/fsx');

process.on('uncaughtException', (err) => {
  const text = `[${new Date().toISOString()}] uncaughtException: ${err && err.stack ? err.stack : String(err)}\n`;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'crash.log'), text, 'utf8');
  } catch (_) {
    /* ignore */
  }
  console.error(text);
});

const WINDOW_WIDTH = 430;
const WINDOW_HEIGHT = 190;

// v1.1.2：调试预览入口仅在开发构建（未打包）生效，正式包内忽略 PREVIEW_* 环境变量
const DEV_PREVIEW_PROMPT = !app.isPackaged && !!process.env.PREVIEW_PROMPT;
const DEV_PREVIEW_LYRICS = !app.isPackaged && !!process.env.PREVIEW_LYRICS_FILE;

const PROMPT_SIZE = {
  confirm: { width: 540, height: 250 },
  // 阶段 4-1：双栏编辑器需要更宽的窗口（左预览 + 右导入 + 行编辑 + 5 个操作按钮）
  import: { width: 1080, height: 700 },
};

let mainWindow = null;
let promptWindow = null;
let cacheWindow = null;
let cacheEditWindow = null;
let pendingPrompt = null;
let pendingCacheEdit = null;
let tray = null;
let bridge = null;
let bridgeReader = null;
let isQuitting = false;
let restartTimer = null;
let trayBusy = null;

let settings = null;
let library = null;
let pipeline = null;
let currentLyrics = null;
// 阶段 4-1：缓存实例提升为模块级，供缓存列表 IPC 复用（原先为 whenReady 内局部变量）
let lyricsCache = null;
// v1.2：本地简易更新
let updater = null;
let updateWindow = null;
// v1.5.8：更新任务状态（下载阶段与安装准备阶段严格分离）
// { state:'downloading'|'verified'|'failed', kind, info, staged, abortBox, lastStatus, result }
let updateTask = null;
// v1.6.6：增量失败的版本记在这里——同版本后续重试直接走全量，省掉一次必然失败的增量请求
let deltaBlockedVersion = '';
// v1.8.5：只有「重试也不会变好」的确定性失败才在本会话禁用增量；网络/超时类下次重试仍试增量
const DELTA_BLOCKING_REASONS = new Set(['pack-extract-failed', 'pack-hash-mismatch', 'pack-content-mismatch', 'runtime-changed', 'full-only']);
// v1.4：设置窗口（关闭窗口行为）
let settingsWindow = null;

let currentTrackKey = '';
let state = emptyState('none');

function emptyState(status) {
  return {
    hasSession: false,
    title: '',
    artist: '',
    album: '',
    status: status,
    positionMs: 0,
    durationMs: 0,
    sampleTime: Date.now(),
    errorMessage: '',
  };
}

function sanitizeMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function normalizeStatus(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'playing') return 'playing';
  if (s === 'paused') return 'paused';
  if (s === 'stopped' || s === 'closed') return 'stopped';
  return 'paused';
}

function broadcast() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('player:state', Object.assign({}, state));
}

function sendLyrics(lyrics) {
  currentLyrics = lyrics;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lyrics:update', lyrics);
  }
}

function sendPipelineStatus(status) {
  updateTrayBusy(status);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('pipeline:status', status);
  }
}

// 阶段 3-3：缓存异常 / 保存失败 / 权限不足的轻量提示，转发到悬浮窗提示条
function sendNotice(notice) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('notice:show', notice);
  }
}

/* -------- v1.9.3（F6/P1/P2/P3）：自动检查兜底、升级备份回滚、安装后自检、安装位置回填 -------- */

/** v1.9.3（F6）：启动自动检查失败只轻提示一次——网络抖动不该让用户以为「本来就没更新」 */
let autoCheckFailureNotified = false;
const AUTO_CHECK_REASON_HUMAN = {
  'remote-timeout': '连接超时',
  'remote-dns': '域名解析失败',
  'remote-refused': '连接被拒绝',
  'remote-aborted': '连接被中断',
  'remote-network': '网络不可达',
  'remote-json': '更新清单格式异常',
  'remote-http-404': '更新清单不存在',
};

function notifyAutoCheckFailed(reason) {
  if (autoCheckFailureNotified) return;
  autoCheckFailureNotified = true;
  const code = String(reason || '').trim();
  const why = AUTO_CHECK_REASON_HUMAN[code] || (code || '网络异常');
  sendNotice({ kind: 'warn', text: '自动检查更新没成功（' + why + '），可在更新窗手动点【检查更新】' });
}

/** v1.9.3（P1）：升级前把当前安装目录整份备份；失败可回滚。旧版 NSIS 会先卸载清空目录。 */
function backupInstallDir(installDir) {
  const root = (updater && updater.tempRoot) || app.getPath('temp');
  const dest = path.join(root, 'dfl-backup-' + normalizeVersionText(app.getVersion()) + '-' + Date.now());
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(installDir, dest, { recursive: true, force: true });
  pruneInstallBackups(root, dest);
  return dest;
}

/** 只保留最新一份备份，避免每次升级在临时目录堆 270 MB */
function pruneInstallBackups(root, keep) {
  try {
    for (const n of fs.readdirSync(root)) {
      if (n.indexOf('dfl-backup-') !== 0) continue;
      const p = path.join(root, n);
      if (p === keep) continue;
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch (_) {
        /* ignore */
      }
    }
  } catch (_) {
    /* ignore */
  }
}

function cleanupInstallBackup(intent) {
  const backup = String((intent && intent.backupPath) || '');
  if (!backup) return;
  try {
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
}

/** v1.9.3（P1）：把备份盖回安装目录（只补文件，不删用户后来新增的东西） */
function restoreInstallDir(intent) {
  const backup = String((intent && intent.backupPath) || '');
  const installDir = String((intent && intent.installDir) || '');
  if (!backup || !installDir) return { ok: false, reason: 'no-backup' };
  try {
    if (!fs.existsSync(backup)) return { ok: false, reason: 'backup-missing' };
    fs.cpSync(backup, installDir, { recursive: true, force: true });
    return { ok: true, backup };
  } catch (err) {
    return { ok: false, reason: 'restore-failed', message: (err && err.message) || String(err) };
  }
}

/**
 * v1.9.3（P2）：安装版启动时补写注册表 InstallLocation——安装器不写这项时，
 * 「应用和功能」里查不到安装位置。幂等、失败静默，便携版不写。
 */
function ensureInstallLocation() {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_FILE) return;
  const installDir = path.dirname(app.getPath('exe'));
  const version = String(app.getVersion() || '');
  const escapedDir = installDir.replace(/'/g, "''");
  const escapedVer = version.replace(/'/g, "''");
  const script =
    "$keys=Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue;" +
    "foreach($k in $keys){$p=Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue;" +
    "if($p.DisplayName -like '*桌面悬浮歌词*'){Set-ItemProperty -Path $k.PSPath -Name InstallLocation -Value '" +
    escapedDir +
    "' -ErrorAction SilentlyContinue;" +
    "if('" +
    escapedVer +
    "'){Set-ItemProperty -Path $k.PSPath -Name DisplayVersion -Value '" +
    escapedVer +
    "' -ErrorAction SilentlyContinue;" +
    // v1.9.6（F11）：卸载项名字里的版本号也一并刷新——安装器把它写成「桌面悬浮歌词 1.9.0」这种
    // 「前缀 + 版本号」形态，增量热更不经过安装器就会一直停在旧号码。只替换尾部版本段，前缀原样保留。
    // v1.9.7（F14）：上面开的是 4 层块（foreach / -like / if(版本非空) / if(-match 版本段)），
    // 收尾就必须是 4 个 `}`。1.9.6 这里少写了一个，PowerShell 直接 ParserError
    // （Missing closing '}' in statement block），整段启动补写一句都没执行——连 DisplayVersion /
    // InstallLocation 的启动自愈也一起空转。改动这段请顺手跑 scripts/verify-update-196.js 的 A9。
    "if([string]$p.DisplayName -match '[0-9]+([.][0-9]+)+$'){Set-ItemProperty -Path $k.PSPath -Name DisplayName -Value ($p.DisplayName -replace '[0-9]+([.][0-9]+)+$', '" +
    escapedVer +
    "') -ErrorAction SilentlyContinue}}}}";
  try {
    // v1.9.4（F9）：1.9.3 里这段从没生效过——实测两处都栽了：
    //   ① 中文走命令行参数：Node spawn 的 `-Command` 到 PowerShell 匹配不到「桌面悬浮歌词」；
    //   ② detached:true（DETACHED_PROCESS）下 PowerShell 根本没执行（探针文件没生成）。
    // 改为 -EncodedCommand（UTF-16LE base64，绕开命令行编码）且不再 detached，并顺带同步 DisplayVersion。
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    require('child_process')
      .spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: 'ignore',
      })
      .unref();
  } catch (_) {
    /* 写不进去不影响使用 */
  }
}

/* ---------------- SMTC 桥接子进程 ---------------- */

function resolveBridgeScript() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'scripts', 'smtc-bridge.ps1');
  }
  return path.join(__dirname, 'scripts', 'smtc-bridge.ps1');
}

function resolveAsset(name) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', name);
  }
  return path.join(__dirname, 'assets', name);
}

function handleBridgeMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.event === 'none') {
    currentTrackKey = '';
    state = emptyState('none');
    broadcast();
    return;
  }

  if (msg.event === 'error') {
    const prevError = state.errorMessage;
    state = emptyState('error');
    state.errorMessage = msg.message || 'SMTC 桥接异常';
    if (state.errorMessage !== prevError) broadcast();
    return;
  }

  if (msg.event === 'track') {
    const key = `${msg.aumid || ''}\u0001${msg.title || ''}\u0001${msg.artist || ''}`;
    const isNewTrack = key !== currentTrackKey;
    if (isNewTrack) {
      currentTrackKey = key;
      // 切歌：先清空原有状态与旧歌词，再写入新状态
      state = emptyState('loading');
      currentLyrics = null;
      sendLyrics(null);
      broadcast();
      if (pipeline && !DEV_PREVIEW_PROMPT) {
        pipeline.handleTrack({
          title: msg.title || '',
          artist: msg.artist || '',
          durationMs: sanitizeMs(msg.durationMs),
          key: key,
        });
      }
    }
    state = {
      hasSession: true,
      title: msg.title || '',
      artist: msg.artist || '',
      album: msg.album || '',
      status: normalizeStatus(msg.status),
      positionMs: sanitizeMs(msg.positionMs),
      durationMs: sanitizeMs(msg.durationMs),
      sampleTime: Date.now(),
      errorMessage: '',
    };
    broadcast();
    return;
  }

  if (msg.event === 'tick') {
    if (!state.hasSession) return;
    state.positionMs = sanitizeMs(msg.positionMs);
    state.sampleTime = Date.now();
    broadcast();
  }
}

function teardownBridge() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (bridgeReader) {
    bridgeReader.close();
    bridgeReader = null;
  }
  if (bridge) {
    const proc = bridge;
    bridge = null;
    proc.removeAllListeners();
    try {
      proc.kill();
    } catch (_) {
      /* ignore */
    }
  }
}

function scheduleRestart() {
  if (isQuitting || restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (!isQuitting) startBridge();
  }, 3000);
}

function startBridge() {
  teardownBridge();

  const script = resolveBridgeScript();
  if (!fs.existsSync(script)) {
    state = emptyState('error');
    state.errorMessage = '未找到 SMTC 桥接脚本';
    broadcast();
    return;
  }

  bridge = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  bridgeReader = readline.createInterface({ input: bridge.stdout, crlfDelay: Infinity });
  bridgeReader.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    try {
      handleBridgeMessage(JSON.parse(text));
    } catch (_) {
      console.error('[bridge] 无法解析输出:', text);
    }
  });

  bridge.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.error('[bridge][stderr]', text);
  });

  bridge.on('error', (err) => {
    console.error('[bridge] 启动失败:', err.message);
    state = emptyState('error');
    state.errorMessage = 'SMTC 桥接启动失败';
    broadcast();
    scheduleRestart();
  });

  bridge.on('exit', (code, signal) => {
    if (isQuitting) return;
    console.error(`[bridge] 退出 code=${code} signal=${signal}`);
    state = emptyState('error');
    state.errorMessage = 'SMTC 监听已断开，正在重连…';
    broadcast();
    scheduleRestart();
  });
}

/* ---------------- v1.4 关闭窗口行为 ---------------- */

/**
 * 读取「关闭窗口行为」配置。配置未就绪、读取异常或值非法时一律按 tray 处理，
 * 保证旧版本 settings.json（无该字段）与损坏配置都不报错、行为不变。
 */
function resolveCloseWindowAction() {
  if (!settings || typeof settings.get !== 'function') return 'tray';
  try {
    return settings.get('closeWindowAction') === 'exitApp' ? 'exitApp' : 'tray';
  } catch (_) {
    return 'tray';
  }
}

/**
 * 完全退出程序：先关闭其余窗口并移除托盘图标，再走 app.quit()。
 * 流水线收尾与 SMTC 桥子进程终止仍由既有 before-quit 统一处理，不重复实现。
 */
function quitApp() {
  isQuitting = true;
  // v1.5.8：用户主动退出 App 才终止进行中的下载（关更新窗不终止）
  abortActiveDownload();
  if (promptWindow && !promptWindow.isDestroyed()) promptWindow.destroy();
  if (cacheWindow && !cacheWindow.isDestroyed()) cacheWindow.destroy();
  if (cacheEditWindow && !cacheEditWindow.isDestroyed()) cacheEditWindow.destroy();
  if (updateWindow && !updateWindow.isDestroyed()) updateWindow.destroy();
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.destroy();
  if (tray) {
    try {
      tray.destroy();
    } catch (_) {
      /* ignore */
    }
    tray = null;
  }
  app.quit();
}

/* ---------------- 悬浮窗 ---------------- */

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const x = Math.round(workArea.x + workArea.width - WINDOW_WIDTH - 24);
  const y = Math.round(workArea.y + workArea.height - WINDOW_HEIGHT - 24);

  mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    title: '桌面悬浮歌词',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    broadcast();
    if (currentLyrics) sendLyrics(currentLyrics);
    if (pipeline) sendPipelineStatus(pipeline.snapshot());

  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    console.error('[renderer] 加载失败', code, description);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[renderer] 渲染进程退出', JSON.stringify(details));
  });


  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    // v1.4：按设置分支——exitApp 走完整退出流程；tray 保持原有「隐藏到托盘」逻辑
    if (resolveCloseWindowAction() === 'exitApp') {
      quitApp();
      return;
    }
    mainWindow.hide();
  });
}

function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    broadcast();
    if (currentLyrics) sendLyrics(currentLyrics);
    if (pipeline) sendPipelineStatus(pipeline.snapshot());
  }
}

/* ---------------- 弹窗 ---------------- */

function ensurePromptWindow() {
  if (promptWindow && !promptWindow.isDestroyed()) return promptWindow;

  promptWindow = new BrowserWindow({
    width: PROMPT_SIZE.confirm.width,
    height: PROMPT_SIZE.confirm.height,
    show: false,
    frame: false,
    transparent: false,
resizable: false,
    maximizable: false,
    // v1.8.0：新增标题栏「–」普通最小化
    minimizable: true,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#151a23',
    title: '对齐歌词',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  promptWindow.setAlwaysOnTop(true, 'screen-saver');
  promptWindow.loadFile(path.join(__dirname, 'renderer', 'prompt.html'));

// v1.8.0：最小化期间临时放开任务栏（常态 skipTaskbar:true 不占任务栏），还原后收回
  promptWindow.on('minimize', () => {
    if (promptWindow && !promptWindow.isDestroyed()) promptWindow.setSkipTaskbar(false);
  });
  promptWindow.on('restore', () => {
    if (promptWindow && !promptWindow.isDestroyed()) promptWindow.setSkipTaskbar(true);
  });

  promptWindow.on('closed', () => {
    promptWindow = null;
    pendingPrompt = null;
    if (pipeline) pipeline.handlePromptClosed();
  });

  return promptWindow;
}

function positionPromptWindow(win, size) {
  const { workArea } = screen.getPrimaryDisplay();
  let x = Math.round(workArea.x + (workArea.width - size.width) / 2);
  let y = Math.round(workArea.y + (workArea.height - size.height) / 2);

  if (mainWindow && !mainWindow.isDestroyed()) {
    const mb = mainWindow.getBounds();
    x = Math.round(mb.x + (mb.width - size.width) / 2);
    y = mb.y - size.height - 12;
  }

  x = Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - size.width - 8));
  y = Math.max(workArea.y + 8, Math.min(y, workArea.y + workArea.height - size.height - 8));
  win.setPosition(x, y);
}

function openPrompt(mode, data) {
  const win = ensurePromptWindow();
  const size = PROMPT_SIZE[mode] || PROMPT_SIZE.confirm;
  pendingPrompt = Object.assign({ mode }, data);
  win.setContentSize(size.width, size.height);
  positionPromptWindow(win, size);

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', () => {
      if (promptWindow && pendingPrompt) promptWindow.webContents.send('prompt:data', pendingPrompt);
    });
  } else {
    win.webContents.send('prompt:data', pendingPrompt);
  }

  win.show();
  win.focus();
}

function closePrompt() {
  if (promptWindow && !promptWindow.isDestroyed()) {
    const win = promptWindow;
    promptWindow = null;
    pendingPrompt = null;
    win.destroy();
  }
}

/* ---------------- 缓存列表窗口（阶段 4-1） ---------------- */

function openCacheWindow() {
  if (cacheWindow && !cacheWindow.isDestroyed()) {
    cacheWindow.show();
    cacheWindow.focus();
    return;
  }

  cacheWindow = new BrowserWindow({
    width: 840,
    height: 580,
    show: false,
    frame: false,
    transparent: false,
    resizable: true,
    maximizable: false,
    minimizable: true,
    fullscreenable: false,
    alwaysOnTop: false,
    skipTaskbar: false,
    backgroundColor: '#151a23',
    title: '歌词缓存列表',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  cacheWindow.loadFile(path.join(__dirname, 'renderer', 'cache.html'));
  cacheWindow.once('ready-to-show', () => {
    cacheWindow.show();
    cacheWindow.focus();
  });
  cacheWindow.on('closed', () => {
    cacheWindow = null;
  });
}

function closeCacheWindow() {
  if (cacheWindow && !cacheWindow.isDestroyed()) {
    const win = cacheWindow;
    cacheWindow = null;
    win.destroy();
  }
}

/* ---------------- 缓存歌词编辑窗口（独立单栏） ---------------- */

function openCacheEditWindow(data) {
  pendingCacheEdit = data;
  if (cacheEditWindow && !cacheEditWindow.isDestroyed()) {
    cacheEditWindow.webContents.send('cache-edit:data', data);
    cacheEditWindow.show();
    cacheEditWindow.focus();
    return;
  }

cacheEditWindow = new BrowserWindow({
    width: 560,
    // v1.8.0：底部新增「导入 / 修正片段」区，加高避免列表可视区过窄（列表仍滚动）
    height: 720,
    show: false,
    frame: false,
    transparent: false,
    resizable: true,
    maximizable: false,
    minimizable: true,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    backgroundColor: '#151a23',
    title: '缓存歌词编辑',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  cacheEditWindow.loadFile(path.join(__dirname, 'renderer', 'cache-edit.html'));
  cacheEditWindow.once('ready-to-show', () => {
    cacheEditWindow.show();
    cacheEditWindow.focus();
  });
  cacheEditWindow.on('closed', () => {
    cacheEditWindow = null;
    pendingCacheEdit = null;
  });
}

function closeCacheEditWindow() {
  if (cacheEditWindow && !cacheEditWindow.isDestroyed()) {
    const win = cacheEditWindow;
    cacheEditWindow = null;
    pendingCacheEdit = null;
    win.destroy();
  }
}

/* ---------------- 更新窗口（v1.2 本地简易更新） ---------------- */

function openUpdateWindow() {
  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindow.show();
    updateWindow.focus();
    return;
  }

  updateWindow = new BrowserWindow({
    width: 580,
    height: 480,
    show: false,
    frame: false,
    transparent: false,
    resizable: false,
    maximizable: false,
    minimizable: true,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    backgroundColor: '#10141c',
    title: '检查更新',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  updateWindow.loadFile(path.join(__dirname, 'renderer', 'update.html'));
  updateWindow.once('ready-to-show', () => {
    if (updateWindow && !updateWindow.isDestroyed()) {
      updateWindow.show();
      updateWindow.focus();
    }
  });
  updateWindow.on('closed', () => {
    updateWindow = null;
  });
}

function closeUpdateWindow() {
  if (updateWindow && !updateWindow.isDestroyed()) {
    const win = updateWindow;
    updateWindow = null;
    win.destroy();
  }
}

/** v1.9.1（F5）：本进程是否已为「上次没下完的安装包」自动开过窗——避免反复弹 */
let pendingPromptShown = false;

/**
 * v1.9.1（F5）：启动时若发现上次退出留下的半截安装包，直接打开更新窗。
 * 窗内 restoreState() 会优先落到「上次下载未完成，已下 XX MB」+【继续下载】，
 * 不用等用户自己去更新窗点【检查更新】。
 */
function promptPendingResume() {
  if (pendingPromptShown || !updater || typeof updater.findPendingResume !== 'function') return;
  let pend = null;
  try {
    pend = updater.findPendingResume(app.getVersion());
  } catch (_) {
    pend = null;
  }
  if (!pend || !pend.ok || !(Number(pend.loaded) > 0)) return;
  pendingPromptShown = true;
  openUpdateWindow();
}

/**
 * 启动后延迟异步检查：发现新版本才弹窗，不阻塞主界面、不静默下载。
 * v1.5：设置页可关闭自动检查；配置了更新源地址则走远程清单，
 * 地址未配置 / 网络不通 / 清单非法一律静默终止，不弹任何报错、不影响正常使用。
 */
function autoCheckForUpdate() {
  if (!updater) return;
  try {
    if (!updater.isAutoCheckEnabled()) return;
    const manifestUrl = updater.resolveManifestUrl();
    if (manifestUrl) {
      Promise.resolve()
        .then(() => updater.checkRemote(manifestUrl))
        .then((info) => {
          if (info && info.ok && info.hasUpdate) openUpdateWindow();
          // v1.9.3（F6）：静默失败会让用户以为「没有新版本」，给一次轻提示
          else if (!info || !info.ok) notifyAutoCheckFailed(info && info.reason);
        })
        .catch((err) => {
          console.error('[update] 自动检查更新失败:', err && err.message);
          notifyAutoCheckFailed(err && err.code);
        });
      return;
    }
  } catch (err) {
    console.error('[update] 自动检查更新失败:', err && err.message);
    notifyAutoCheckFailed(err && err.code);
    return;
  }
  let info;
  try {
    info = updater.check();
  } catch (err) {
    console.error('[update] 自动检查更新失败:', err && err.message);
    return;
  }
  if (info && info.ok && info.hasUpdate) openUpdateWindow();
}

/**
 * 安装后启动健康检查：确认曲库路径与歌词缓存是否仍存在 / 可读。
 * 只做提示，绝不自动删除、清空、迁移或重建用户数据。
 */
function postUpdateHealthCheck() {
  try {
    const libPath = settings ? settings.get('libraryPath') : '';
    if (libPath) {
      let ok = false;
      try {
        ok = fs.statSync(libPath).isDirectory();
      } catch (_) {
        ok = false;
      }
      if (!ok) sendNotice({ kind: 'warn', text: '安装后检测：曲库路径不可用，请重新设置曲库路径' });
    }
    if (lyricsCache) {
      let res = null;
      try {
        res = lyricsCache.list();
      } catch (err) {
        sendNotice({ kind: 'warn', text: '安装后检测：读取歌词缓存失败，请检查缓存目录权限' });
        return;
      }
      if (res && res.ok === false) {
        sendNotice({ kind: 'warn', text: '安装后检测：歌词缓存读取异常，请检查缓存目录' });
      }
    }
  } catch (err) {
    console.error('[update] 安装后健康检查异常:', err && err.message);
  }
}

// v1.5.8 纠偏（r92）：原 chooseUpdateSource()「选择本地 / 局域网更新源目录」已删除。
// 真实用户机上不存在开发者准备的新版数据，本地目录更新源不成立；新版本一律由内置官方
// 网络源（GitHub Releases）拉清单与下载安装包，界面不再提供任何更新源配置入口。


/* ---------------- v1.5.8：更新时序（下载阶段 / 安装准备阶段严格分离） ---------------- */

/**
 * 推送一条更新状态到更新窗。窗口被关掉时状态仍记在 updateTask.lastStatus，
 * 重开由 update:state 取回 —— 因此「下载期间关闭更新窗」既不丢进度，也不终止下载。
 */
function sendUpdateStatus(payload) {
  if (updateTask) updateTask.lastStatus = payload;
  if (updateWindow && !updateWindow.isDestroyed()) {
    try {
      updateWindow.webContents.send('update:status', payload);
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * 终止进行中的下载。只在用户真正退出 App（quitApp / before-quit）时调用，
 * 关闭更新窗不算。取消场景由 downloadFile 的 abortBox 分支删除半截件，不留残。
 */
function abortActiveDownload() {
  if (!updateTask || updateTask.state !== 'downloading') return;
  updateTask.aborted = true;
  const box = updateTask.abortBox;
  if (box && typeof box.abort === 'function') {
    try {
      box.abort();
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * 下载阶段：拉清单 → 下载安装包到系统临时目录 → 「文件完整 + 大小校验 + SHA-256 校验」。
 * 本阶段绝不关闭主程序、不弹退出提示；进行中的重复调用复用同一任务（幂等，不重复下载）。
 * @param {boolean} force 为 true 时重新开始下载（界面【重试】）
 */
async function runDownloadPhase(force) {
  if (!updater) return { ok: false, reason: 'not-ready', message: '更新服务未就绪' };

  if (!force && updateTask && updateTask.state === 'downloading') {
    return updateTask.result || { ok: true, stage: 'downloading', message: '正在下载中' };
  }
  if (!force && updateTask && updateTask.state === 'verified' && updateTask.result) {
    return updateTask.result;
  }

  let info;
  try {
    info = await updater.checkAuto();
  } catch (err) {
    return { ok: false, reason: 'error', message: err && err.message ? err.message : String(err) };
  }
  if (!info || !info.ok) {
    return { ok: false, reason: (info && info.reason) || 'error', message: (info && info.message) || '无法检查更新' };
  }
  if (!info.hasUpdate) {
    return { ok: false, reason: 'no-update', message: '当前已是最新版本' };
  }

  const kind = info.mode === 'portable' ? 'portable' : 'installer';
  const abortBox = { aborted: false };
  updateTask = { state: 'downloading', kind, info, abortBox, staged: null, lastStatus: null, result: null };
  sendUpdateStatus({ stage: 'downloading', loaded: 0, total: Number(info.fileSize) || 0, attempt: 0, maxRetries: 3, fileName: '' });

  const onProgress = (prog) => {
    if (!prog) return;
    if (prog.stage === 'retry') {
      sendUpdateStatus({
        stage: 'retry',
        attempt: prog.attempt,
        maxRetries: prog.maxRetries,
        reason: prog.reason,
        loaded: 0,
        total: prog.total,
        fileName: prog.fileName,
      });
      return;
    }
    sendUpdateStatus({
      stage: 'downloading',
      loaded: prog.loaded,
      total: prog.total,
      attempt: prog.attempt,
      maxRetries: prog.maxRetries,
      fileName: prog.fileName,
    });
  };

  // v1.6.6：优先走增量——只下载「本版业务文件小包」（几百 KB）。任一步不成立就静默回退全量，
  // 用户看到的仍是熟悉的下载/校验流程；只有全量也失败才算失败（升级不得失败）。
  let staged = null;
  const allowDelta =
    kind === 'installer' &&
    info.sourceKind === 'remote' &&
    !!info.manifest &&
    !(deltaBlockedVersion && deltaBlockedVersion === String(info.latestVersion || ''));
  if (allowDelta) {
    try {
      const installDir = path.dirname(process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe'));
      const delta = await updater.stageDelta(info.manifest, info.sourceUrl, installDir, onProgress, {
        abortBox,
        exeName: path.basename(app.getPath('exe')),
        // v1.8.6：增量包下载完不等于「已准备好」——解包、算差异都要让界面看得见，
        // 否则状态行在下载 100% 后长时间停在原处，用户以为卡住。
        onStage: (s) => {
          if (!s || s.stage !== 'staging') return;
          sendUpdateStatus({
            stage: 'staging',
            step: s.step || '',
            files: Number(s.files) || 0,
            writeFiles: Number(s.writeFiles) || 0,
            deleteFiles: Number(s.deleteFiles) || 0,
          });
        },
      });
      if (delta && delta.ok && delta.mode === 'delta' && !delta.noop) {
        staged = delta;
      } else {
        const reason = (delta && delta.reason) || 'delta-unavailable';
        // v1.8.5：确定性失败才记「这个版本别再试增量」；网络/超时类不禁用，重试仍会尝试增量
        if (DELTA_BLOCKING_REASONS.has(reason)) deltaBlockedVersion = String(info.latestVersion || '');
        sendUpdateStatus({
          stage: 'fallback-full',
          reason,
          // v1.8.1：不再只说“正在改用完整安装包”，把具体原因讲出来（同时写进 dfl-delta.log）
          message: '增量更新不可用（' + deltaReasonText(reason) + '），正在下载完整安装包…',
        });
      }
    } catch (err) {
      // v1.8.5：异常多为瞬时问题，不置禁用标记——下一次重试仍会尝试增量
      sendUpdateStatus({
        stage: 'fallback-full',
        reason: 'delta-error',
        message: '增量更新不可用（' + deltaReasonText('delta-error') + '），正在下载完整安装包…',
      });
    }
  }

  if (!staged) {
  try {
    if (info.sourceKind === 'remote') {
      if (!info.manifest) {
        staged = { ok: false, reason: 'manifest-invalid', message: '未能读取更新清单，已终止更新' };
      } else {
        // 远程：下载到系统临时目录，边下边算 SHA-256；停滞与大小不符自动重试，失败保留临时件
        staged = await updater.stageRemote(info.manifest, info.sourceUrl, kind, onProgress, { abortBox });
      }
    } else {
      const manifestResult = updater.readManifest(info.sourceDir);
      if (!manifestResult.ok) {
        staged = { ok: false, reason: manifestResult.reason, message: manifestResult.message };
      } else {
        staged = updater.stage(manifestResult.manifest, info.sourceDir, kind);
      }
    }
  } catch (err) {
    staged = { ok: false, reason: 'io', message: '下载安装包异常：' + (err && err.message ? err.message : String(err)) };
  }
  }

  // 用户退出 App 触发的取消：不算校验失败，任务作废、残件已删
  if (updateTask && updateTask.aborted) {
    updateTask = null;
    return { ok: false, reason: 'aborted', stage: 'failed', message: '下载已取消', canRetry: true };
  }

  if (!staged || !staged.ok) {
    const failed = {
      ok: false,
      stage: 'failed',
      reason: (staged && staged.reason) || 'error',
      message: (staged && staged.message) || '下载安装包失败，旧版继续运行',
      canRetry: true,
      keptPath: (staged && staged.keptPath) || '',
      attempts: (staged && staged.attempts) || 1,
      // v1.8.5：把「卡在哪一段、已经下了多少」透出界面（此前丢弃，界面只能一律显示「下载不完整」）
      phase: (staged && staged.phase) || (info.manifest ? 'download' : 'manifest'),
      loadedBytes: Number(staged && staged.loadedBytes) || 0,
    };
    updateTask = Object.assign({}, updateTask, { state: 'failed', result: failed });
    sendUpdateStatus({
      stage: 'failed',
      reason: failed.reason,
      message: failed.message,
      canRetry: true,
      keptPath: failed.keptPath,
      attempts: failed.attempts,
      phase: failed.phase,
      loadedBytes: failed.loadedBytes,
    });
    return failed;
  }

  // 三重校验全部通过才进入安装准备阶段；此处仍不退出程序，等用户在弹窗里确认
  const ready = {
    ok: true,
    stage: 'verified',
    mode: kind,
    // v1.6.6：delta = 只下差异包、按清单在安装目录内增/替/删；full = 完整安装包
    updateMode: staged.mode === 'delta' ? 'delta' : 'full',
    delta: staged.mode === 'delta' ? { stats: staged.stats || {}, exePatch: !!staged.exePatch } : null,
    tempPath: staged.tempPath,
    size: staged.size,
    attempts: staged.attempts,
    latestVersion: info.latestVersion,
    message: staged.mode === 'delta' ? '增量文件下载完成并通过 SHA-256 校验' : '下载完成，文件大小与 SHA-256 校验通过',
  };
  updateTask = Object.assign({}, updateTask, { state: 'verified', staged, result: ready });
  sendUpdateStatus({
    stage: 'verified',
    size: staged.size,
    attempts: staged.attempts,
    latestVersion: info.latestVersion,
    updateMode: ready.updateMode,
    delta: ready.delta,
  });
  return ready;
}

/**
 * 安装准备阶段第一步：弹窗告知「需要关闭桌面悬浮歌词」，用户确认后才退出并执行更新脚本。
 * 选「稍后再说」时安装包留在临时目录，可随时从更新窗直接升级。
 */
async function promptInstallCommit() {
  if (!updateTask || updateTask.state !== 'verified') {
    return { ok: false, reason: 'not-verified', message: '安装包尚未下载并校验完成，无法进入安装准备' };
  }
  const info = updateTask.info || {};
  // v1.5.8 纠偏（r83）：确认框只报「新版本号 + 简略更新内容」，不把整段更新日志塞进弹窗
  const options = {
    type: 'question',
    title: '准备安装更新',
    message: '需要关闭桌面悬浮歌词才能完成更新',
    detail:
      // v1.8.8（N7）：版本回退修正场景（mismatch）不说「新版本」，改口「版本不一致」
      (info.mismatch ? '版本不一致：远端 v' : '新版本 v') + String(info.latestVersion || '') + '：' + String(info.summary || '修复若干问题并优化使用体验') + '\n' +
      // v1.6.0：旧文案「立即重启」会被理解成重启电脑，实际只结束本程序，明确写清
      '安装包已下载并通过文件大小与 SHA-256 校验。点击「立即关闭并升级」只关闭桌面悬浮歌词（不重启电脑）并开始安装；\n' +
      '歌词缓存、曲库配置与全部设置都会被保留。点击「稍后再说」则继续使用当前版本，可随时再升级。',
    buttons: ['立即关闭并升级', '稍后再说'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  let res;
  try {
    const parent =
      updateWindow && !updateWindow.isDestroyed()
        ? updateWindow
        : mainWindow && !mainWindow.isDestroyed()
        ? mainWindow
        : null;
    res = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  } catch (err) {
    return { ok: false, reason: 'dialog-failed', message: '无法弹出安装确认框：' + (err && err.message ? err.message : String(err)) };
  }
  const choice = res && typeof res.response === 'number' ? res.response : 1;
  if (choice !== 0) {
    sendUpdateStatus({ stage: 'await-user', message: '已保留安装包，可随时点击【立即升级】' });
    return { ok: true, stage: 'deferred', message: '已取消本次升级，旧版继续运行' };
  }
  return commitUpdate();
}

/**
 * 安装准备阶段第二步：生成并拉起安装 / 替换助手脚本，随后正常退出程序。
 * 安装版走 NSIS 静默覆盖安装、便携版走文件替换，两者都等助手脚本落地后才退出；
 * 拉起失败时不退出，旧版继续运行。
 */
async function commitUpdate() {
  if (!updater || !updateTask || updateTask.state !== 'verified') {
    return { ok: false, reason: 'not-verified', message: '安装包尚未下载并校验完成，无法进入安装准备' };
  }
  const kind = updateTask.kind;
  const staged = updateTask.staged || {};
  const info = updateTask.info || {};
  const expectedVersion = String(info.latestVersion || '');
  const portable = kind === 'portable';
  const originalExe = process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe');
  const installDir = path.dirname(portable ? originalExe : app.getPath('exe'));
  const installerPath = String(staged.tempPath || '');

  // v1.9.3（P1）：安装版升级前整份备份当前安装目录（NSIS 会先静默卸载旧版）；便携版只换 exe，不需要
  let backupPath = '';
  if (!portable) {
    try {
      backupPath = backupInstallDir(installDir);
    } catch (_) {
      backupPath = '';
    }
  }

  try {
    if (settings) settings.save();
  } catch (_) {
    /* ignore */
  }

  sendUpdateStatus({ stage: 'preparing', message: '正在关闭程序并准备安装…' });

  // v1.6.0：失败一律走这里——不退出、改报「升级未完成」，并把已校验的安装包路径交给界面
  // v1.6.3：失败结果带上助手日志路径，界面可直接定位取证（日志为空即说明脚本一行未跑）
  const failCommit = (reason, message) => {
    const logPath = (helper && helper.logPath) || path.join(updater ? updater.tempRoot : app.getPath('temp'), 'dfl-update.log');
    const result = { ok: false, reason, message, canRetry: true, installerPath, logPath };
    updateTask = Object.assign({}, updateTask, { state: 'interrupted', result });
    sendUpdateStatus({ stage: 'interrupted', reason, message, installerPath, logPath });
    return { ok: false, reason, message, installerPath, logPath };
  };

  // 给界面一帧时间显示「准备中」
  await new Promise((resolve) => setTimeout(resolve, 900));

  let helper = null;
  let launchErr = null;
  try {
    const pid = process.pid;
    if (portable) {
      helper = updater.commitPortable({ tempPath: installerPath, originalExe, pid, expectedVersion });
    } else if (staged && staged.mode === 'delta' && staged.planPath) {
      // v1.6.6：增量替换——助手按 patch-plan.json 备份/覆盖/删除/落账，失败自动回滚
      helper = updater.commitDelta({
        planPath: staged.planPath,
        installDir,
        exeName: path.basename(originalExe),
        pid,
        expectedVersion,
      });
    } else {
      helper = updater.commitInstaller({ tempPath: installerPath, installDir, exeName: path.basename(originalExe), pid, expectedVersion });
    }
  } catch (err) {
    launchErr = err;
  }

  if (launchErr) {
    return failCommit('launch-failed', '启动安装程序失败：' + (launchErr.message || launchErr));
  }

  // v1.6.0：等助手自证启动（日志首行 helper start）。写不出来就说明脚本根本没跑——
  // 1.5.9 现场就是这样静默失败的：程序退了、版本没变、日志零行。
  // v1.9.0（F1）：commitInstaller 会直接判失败（例如 install-dir-space）——此时没有 started，
  // 旧写法把真实原因改写成「no-receipt」，界面只看到「安装助手没有返回启动回执」。先认 ok === false。
  const rejected = helper && helper.ok === false ? helper : null;
  const started = rejected
    ? { ok: false, reason: rejected.reason || 'helper-not-started', message: rejected.message || '安装助手未能启动' }
    : helper && helper.started
      ? await helper.started
      : { ok: false, reason: 'no-receipt', message: '安装助手没有返回启动回执' };
  if (!started.ok) {
    return failCommit(started.reason || 'helper-not-started', started.message || '安装助手未能启动');
  }

  // 记账：下次启动核对是否真的升上去了（tempRoot，不写 userData）
  try {
    updater.writeUpdateIntent({
      expectedVersion,
      installerPath,
      logPath: (helper && helper.logPath) || '',
      installDir,
      backupPath,
      mode: (staged && staged.mode) || kind,
    });
  } catch (_) {
    /* 记不下也不阻断升级：脚本已在跑 */
  }

  isQuitting = true;
  if (pipeline) {
    try {
      pipeline.shutdown();
    } catch (_) {
      /* ignore */
    }
  }
  teardownBridge();
  app.quit();

  return { ok: true, stage: 'preparing', mode: kind, message: '正在关闭程序并安装新版本…' };
}

/**
 * v1.6.0：升级没能启动时的手动兜底——把已通过三重校验的安装包另存到「下载」文件夹
 * （用户认识的位置、规范文件名），再用资源管理器选中它。
 *
 * 为什么不直接执行安装器：旧版还在跑，NSIS 覆盖安装会因文件占用失败（1.5.8 修过的老问题）。
 * 也不定位 %TEMP%：普通用户既不知道临时目录在哪，也不敢双击里面带时间戳的 exe。
 */
async function revealInstallerForManualInstall() {
  const staged = (updateTask && updateTask.staged) || {};
  const src = String(staged.tempPath || '');
  if (!src || !fs.existsSync(src)) {
    return { ok: false, reason: 'no-package', message: '安装包已不在，请重新点击【检查更新】下载' };
  }
  const version = String((updateTask && updateTask.info && updateTask.info.latestVersion) || '') || 'unknown';
  try {
    const dir = app.getPath('downloads');
    fs.mkdirSync(dir, { recursive: true });
    const targetPath = path.join(dir, '桌面悬浮歌词-' + version + '-setup.exe');

    let same = false;
    if (fs.existsSync(targetPath)) {
      try {
        const srcSize = fs.statSync(src).size;
        const dstSize = fs.statSync(targetPath).size;
        if (srcSize === dstSize) {
          const canHash = updater && typeof updater._sha256 === 'function';
          const srcHash = canHash ? updater._sha256(src) : '';
          const dstHash = canHash ? updater._sha256(targetPath) : '';
          // 同步哈希可用则按内容判重；拿不到哈希时按「同名同大小」视为同一件，避免重复复制 78 MB
          same = typeof srcHash === 'string' && typeof dstHash === 'string' && srcHash && dstHash ? srcHash === dstHash : true;
        }
      } catch (_) {
        same = false;
      }
    }

    let copied = false;
    if (!same) {
      fs.copyFileSync(src, targetPath);
      copied = true;
    }
    try {
      shell.showItemInFolder(targetPath);
    } catch (_) {
      /* 定位失败不影响复制结果，路径已回传给界面 */
    }
    return {
      ok: true,
      copied,
      path: targetPath,
      folder: dir,
      message: copied ? '安装包已放到下载文件夹' : '安装包已在下载文件夹',
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'copy-failed',
      message: '无法把安装包放到下载文件夹：' + (err && err.message ? err.message : String(err)),
      source: src,
    };
  }
}

function normalizeVersionText(v) {
  return String(v || '').split('.').slice(0, 3).join('.');
}

/** 升级成功后清掉下载文件夹里那份兜底副本，不留 78 MB 垃圾 */
function removeDownloadedInstallerCopy(intent) {
  try {
    const version = String((intent && intent.expectedVersion) || '');
    if (!version) return;
    const target = path.join(app.getPath('downloads'), '桌面悬浮歌词-' + version + '-setup.exe');
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
  } catch (_) {
    /* ignore */
  }
}

/**
 * v1.6.0：启动自检。上次点过「立即关闭并升级」就把意图记在 tempRoot，这里核实真的升上去了：
 * 版本已变 → 清意图 + 删下载目录兜底副本；
 * 未变且仍在 10 分钟窗口内 → 提示一次「升级未完成」并给【打开安装包】；
 * 过期或已提示过 → 静默处理，不长期骚扰。
 */
function verifyUpdateIntent() {
  if (!updater) return null;
  const got = updater.readUpdateIntent();
  if (!got.ok) return null;
  const intent = got.intent || {};
  const expected = String(intent.expectedVersion || '');
  const actual = String(app.getVersion() || '');

  const asarPath = path.join(path.dirname(app.getPath('exe')), 'resources', 'app.asar');
  // v1.9.4（F8）+ v1.9.5（F10）：这里只挡「空壳」。两个坑都要绕开：
  //   ① 走 fsx（Electron 下是 original-fs）——被 asar 补丁接管的 fs 把 `app.asar` 当目录响应，
  //      stat 成功但 size 恒为 0，于是 1.9.3/1.9.4 每次升级后都误判「装出空壳」并弹「升级未完成」；
  //   ② stat 偶发异常（杀软/索引器占用刚写入的文件）不能当成装坏——进程能起来、版本号读得到，
  //      本身就说明 asar 可加载。只有「stat 拿到了、且真是 0 字节」才判装坏。
  let resourcesIntact = true;
  try {
    resourcesIntact = fsx.fs.statSync(asarPath).size > 0;
  } catch (_) {
    resourcesIntact = true;
  }

  // v1.9.3（P3）：版本对上还不算完——asar 缺失/空壳说明装坏了，同样走回滚与提示
  if (normalizeVersionText(actual) === normalizeVersionText(expected) && resourcesIntact) {
    updater.clearUpdateIntent();
    removeDownloadedInstallerCopy(intent);
    cleanupInstallBackup(intent);
    return { ok: true, verified: true, expected, actual };
  }

  const age = Date.now() - Number(intent.committedAt || 0);
  if (!(age >= 0) || age > UPDATE_INTENT_TTL_MS) {
    updater.clearUpdateIntent();
    return { ok: true, verified: false, expected, actual, silent: true };
  }
  if (intent.notified) {
    return { ok: true, verified: false, expected, actual, silent: true };
  }

  try {
    fs.writeFileSync(got.intentPath, JSON.stringify(Object.assign({}, intent, { notified: true }), null, 2), 'utf8');
  } catch (_) {
    /* ignore */
  }

  const installer = String(intent.installerPath || '');
  // v1.9.3（P1）：装失败/装坏时先从升级前备份回滚，再提示，旧版仍可用
  const rollback = restoreInstallDir(intent);
  const detail =
    '期望版本 v' + expected + ' 没有生效，当前仍是 v' + actual + '。\n' +
    (rollback.ok
      ? '已用升级前备份回滚（' + rollback.backup + '）。\n'
      : rollback.reason === 'no-backup' || rollback.reason === 'backup-missing'
        ? '未找到可用备份，可手动重装。\n'
        : '备份回滚失败：' + (rollback.message || rollback.reason) + '。\n') +
    (installer ? '安装包已通过校验并保留：' + installer + '\n' : '') +
    '点击【打开安装包】会把它放到「下载」文件夹并选中，退出本程序后双击即可完成安装。';
  setTimeout(() => {
    dialog
      .showMessageBox({
        type: 'warning',
        title: '升级未完成',
        message: '升级未完成，当前仍为 v' + actual,
        detail,
        buttons: ['打开安装包', '稍后处理'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then((res) => {
        if (res && res.response === 0) revealInstallerForManualInstall();
      })
      .catch(() => {});
  }, 1500);
  return { ok: true, verified: false, expected, actual, notified: true };
}

/* ---------------- 设置窗口（v1.4） ---------------- */

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 460,
    // v1.5.8：更新源区新增「浏览文件夹… / 恢复默认」与高级功能小字备注，加高避免内容裁切
    height: 470,
    show: false,
    frame: false,
    transparent: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    backgroundColor: '#10141c',
    title: '设置',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  settingsWindow.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWindow.once('ready-to-show', () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.show();
      settingsWindow.focus();
    }
  });
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

function closeSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    const win = settingsWindow;
    settingsWindow = null;
    win.destroy();
  }
}

/* ---------------- 托盘 ---------------- */

function currentTrackForPipeline() {
  if (!state.hasSession || !state.title) return null;
  return { title: state.title, artist: state.artist, durationMs: state.durationMs, key: currentTrackKey };
}

function updateTrayBusy(status) {
  const busy = !!(status && status.busy);
  if (trayBusy === busy) return;
  trayBusy = busy;
  buildTrayMenu();
}

function buildTrayMenu() {
  if (!tray) return;
  const autoEnabled = settings ? !!settings.get('autoPipeline') : true;
  const model = settings ? settings.get('whisperModel') : 'small';
  const separate = settings ? settings.get('separateVocals') !== false : true;

  const template = [
    {
      label: '自动对齐歌词流水线',
      type: 'checkbox',
      checked: autoEnabled,
      click: (item) => {
        if (pipeline) pipeline.setAutoEnabled(item.checked);
        buildTrayMenu();
      },
    },
    {
      label: '立即对齐当前歌曲',
      enabled: !(pipeline && pipeline.isBusy()),
      click: () => {
        if (!pipeline) return;
        pipeline.triggerManual(currentTrackForPipeline());
      },
    },
    { type: 'separator' },
    {
      label: 'ASR 模型',
      submenu: [
        {
          label: 'small（快）',
          type: 'radio',
          checked: model === 'small',
          click: () => {
            settings.set('whisperModel', 'small');
            buildTrayMenu();
          },
        },
        {
          label: 'medium（准，较慢）',
          type: 'radio',
          checked: model === 'medium',
          click: () => {
            settings.set('whisperModel', 'medium');
            buildTrayMenu();
          },
        },
      ],
    },
    {
      label: '人声分离（demucs）',
      type: 'checkbox',
      checked: separate,
      click: (item) => {
        settings.set('separateVocals', item.checked);
        buildTrayMenu();
      },
    },
    {
      label: '打开流水线日志',
      click: () => {
        if (!pipeline) return;
        shell.openPath(pipeline.logPath);
      },
    },
    {
      label: '歌词缓存列表',
      click: () => openCacheWindow(),
    },
    { type: 'separator' },
    {
      label: '检查更新',
      click: () => openUpdateWindow(),
    },
    {
      // v1.5.8：更新源改为设置页文本框（可填远程地址或本地文件夹），不再强制弹目录选择框
      label: '设置更新源…',
      click: () => {
        openSettingsWindow();
      },
    },
    { type: 'separator' },
    // v1.4：设置入口（原有「显示/隐藏窗口」「退出程序」保持不变，托盘退出仍是完整退出）
    { label: '设置…', click: () => openSettingsWindow() },
    { label: '显示/隐藏窗口', click: toggleWindow },
    {
      label: '退出程序',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  let image = nativeImage.createFromPath(resolveAsset('tray.png'));
  if (image.isEmpty()) {
    image = nativeImage.createFromPath(resolveAsset('icon.ico'));
  }

  tray = new Tray(image);
  tray.setToolTip('桌面悬浮歌词');
  buildTrayMenu();
  tray.on('click', toggleWindow);
}

/* ---------------- 生命周期 ---------------- */

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show();
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
  });

  ipcMain.on('window:hide', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // v1.4：悬浮窗关闭按钮（✕）同样遵循「关闭窗口行为」设置，实时生效无需重启
    if (resolveCloseWindowAction() === 'exitApp') {
      quitApp();
      return;
    }
    mainWindow.hide();
  });

  // 悬浮窗「识别」按钮触发入口：改为 handle 返回结构化结果，供渲染层区分失败原因并提示（业务逻辑不变）
  ipcMain.handle('pipeline:trigger', () => {
    if (!pipeline) return { ok: false, reason: 'not-ready' };
    const track = currentTrackForPipeline();
    if (!track) return { ok: false, reason: 'no-track' };
    if (!settings || !settings.get('libraryPath')) return { ok: false, reason: 'no-library' };
    if (pipeline.isBusy()) return { ok: false, reason: 'busy' };
    const ok = pipeline.triggerManual(track);
    return { ok: !!ok, reason: ok ? '' : 'no-match' };
  });

  // 曲库路径可视化选择：原生文件夹选择器 → 校验目录 → 持久化 → 实时生效（仅改 libraryPath 单字段）
  ipcMain.handle('settings:select-library', async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    let result;
    try {
      result = await dialog.showOpenDialog(parent, {
        title: '选择曲库文件夹',
        properties: ['openDirectory'],
      });
    } catch (err) {
      return { ok: false, reason: 'dialog-failed', message: err && err.message ? err.message : String(err) };
    }

    // 用户取消：不修改任何配置
    if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    const selected = result.filePaths[0];
    // 校验路径存在且为有效目录（无效则不写入配置）
    try {
      const stat = fs.statSync(selected);
      if (!stat.isDirectory()) {
        return { ok: false, reason: 'not-directory', message: '所选路径不是有效目录' };
      }
    } catch (err) {
      return { ok: false, reason: 'missing', message: '所选目录不存在或无法访问' };
    }

    // 仅更新 libraryPath 单字段并同步写入 userData/settings.json
    settings.set('libraryPath', selected);

    // 实时生效：更新曲库索引根路径并失效扫描缓存，下次识别直接使用新路径
    if (library) {
      library.rootPath = selected;
      library.files = [];
      library.scannedAt = 0;
    }

    return { ok: true, path: selected };
  });

  ipcMain.on('prompt:ready', () => {
    if (promptWindow && !promptWindow.isDestroyed() && pendingPrompt) {
      promptWindow.webContents.send('prompt:data', pendingPrompt);
    }
  });

  ipcMain.on('prompt:confirm', (_event, mode) => {
    if (pipeline) pipeline.confirmAnswer(mode);
  });

  ipcMain.on('prompt:submit-import', (event, text) => {
    if (!pipeline) return;
    const result = pipeline.submitImport(String(text || ''));
    event.reply('prompt:import-result', result);
  });

ipcMain.on('prompt:close', () => {
    closePrompt();
  });

  // v1.8.0：标题栏「–」最小化——先放开 skipTaskbar 再 minimize，保证任务栏图标可点回
  ipcMain.on('prompt:minimize', () => {
    if (!promptWindow || promptWindow.isDestroyed()) return;
    promptWindow.setSkipTaskbar(false);
    promptWindow.minimize();
  });

  // 阶段 4-1：缓存列表查询（渲染进程通过 invoke 拿取）
  ipcMain.handle('cache:list', () => {
    if (!lyricsCache) return { ok: false, reason: 'not-ready', message: '缓存尚未初始化', entries: [] };
    try {
      return lyricsCache.list();
    } catch (err) {
      return { ok: false, reason: 'io', message: err && err.message ? err.message : String(err), entries: [] };
    }
  });

  ipcMain.on('cache:close', () => {
    closeCacheWindow();
  });

  // 阶段 4：查询当前歌曲是否存在有效本地缓存（控制悬浮窗【修改】按钮显隐）
  ipcMain.handle('cache:has', (_event, track) => {
    if (!lyricsCache) return { ok: false, has: false };
    try {
      const result = lyricsCache.load({ title: track && track.title, artist: track && track.artist });
      return { ok: true, has: !!(result && result.ok) };
    } catch (err) {
      return { ok: false, has: false, message: err && err.message ? err.message : String(err) };
    }
  });

  // 阶段 4：打开当前歌曲缓存歌词编辑窗口（独立单栏窗口，载入已缓存歌词）
  ipcMain.on('cache:open-edit', () => {
    if (!pipeline) return;
    const prepared = pipeline.prepareCacheEdit(currentTrackForPipeline());
    if (!prepared || !prepared.ok) return;
    openCacheEditWindow({ title: prepared.title, artist: prepared.artist, units: prepared.units });
  });

  // 阶段 4：缓存编辑窗口就绪，推送其数据
  ipcMain.on('cache-edit:ready', () => {
    if (cacheEditWindow && !cacheEditWindow.isDestroyed() && pendingCacheEdit) {
      cacheEditWindow.webContents.send('cache-edit:data', pendingCacheEdit);
    }
  });

  // 阶段 4：缓存编辑窗口提交全部改动（复用 pipeline.saveCacheEdit：importer 解析 + 缓存写入）
  ipcMain.on('cache-edit:save', (event, text) => {
    if (!pipeline) {
      event.reply('cache-edit:save-result', { ok: false, message: '流水线未就绪' });
      return;
    }
    const result = pipeline.saveCacheEdit(String(text || ''));
    event.reply('cache-edit:save-result', result);
  });

  // 阶段 4：缓存编辑窗口取消 / 关闭
  ipcMain.on('cache-edit:close', () => {
    closeCacheEditWindow();
  });

  /* ---------------- v1.2 本地简易更新 IPC ---------------- */

  ipcMain.handle('update:source', () => {
    if (!updater) return { ok: false, reason: 'not-ready', message: '更新服务未就绪' };
    // v1.5.8：回传「生效更新源」——含来源（自定义 / 旧目录配置 / 内置默认）与界面展示文本
    const src = updater.resolveSource();
    // v1.8.5：把「本次实际生效的源名」透出界面——镜像生效时徽标才能如实显示（此前缺字段，走镜像仍标官方）
    const lastInfo = (updateTask && updateTask.info) || null;
    const srcName = (lastInfo && lastInfo.sourceName) || 'official';
    const srcLabel = (lastInfo && lastInfo.sourceLabel) || '';
    return {
      ok: true,
      currentVersion: updater.getCurrentVersion(),
      mode: updater.getMode(),
      sourceKind: src.kind,
      sourceName: srcName,
      sourceLabel: srcLabel,
      sourceUrl: (lastInfo && lastInfo.sourceUrl) || (src.kind === 'remote' ? src.url : ''),
      sourceDir: src.kind === 'local' ? src.dir : updater.resolveSourceDir(),
      sourceFrom: src.from,
      defaultSourceUrl: updater.getDefaultSourceUrl(),
      usingDefaultSource: src.from === 'default',
      autoCheckEnabled: updater.isAutoCheckEnabled(),
    };
  });

  ipcMain.handle('update:check', async () => {
    if (!updater) return { ok: false, reason: 'not-ready', message: '更新服务未就绪' };
    try {
      return await updater.checkAuto();
    } catch (err) {
      return { ok: false, reason: 'error', message: err && err.message ? err.message : String(err) };
    }
  });

  // v1.5.8 纠偏（r92）：update:choose-source 已随本地更新源能力一并移除，界面不再暴露该入口


  // v1.5.8：「立即更新」= 下载阶段（可后台跑、持续上报进度、不关闭主程序），
  // 三重校验通过后由 promptInstallCommit 弹窗确认，确认后才退出并拉起安装 / 替换脚本
  ipcMain.handle('update:apply', async () => {
    // v1.8.5：用户主动重试即重新给增量一次机会（确定性失败会秒退，代价可忽略）
    deltaBlockedVersion = '';
    const result = await runDownloadPhase(false);
    if (result && result.ok) return promptInstallCommit();
    return result;
  });

  // v1.5.8：界面【重试】→ 重新开始下载阶段（旧保留件由 stageRemote 按「只留最近 1 件」清理）
  ipcMain.handle('update:retry', async () => {
    deltaBlockedVersion = '';
    const result = await runDownloadPhase(true);
    if (result && result.ok) return promptInstallCommit();
    return result;
  });

  // v1.5.8：下载校验已通过但用户先选了「稍后再说」，之后可从更新窗直接【立即升级】
  ipcMain.handle('update:commit', async () => promptInstallCommit());

  // v1.5.8：更新窗重开时恢复当前状态（下载期间关窗既不终止下载也不丢进度）
  ipcMain.handle('update:state', () => {
    if (!updater) return { ok: false, reason: 'not-ready' };
    // v1.9.0（F4）：顺带报告有没有上次退出留下的半截安装包，界面据此给续传提示
    const pending =
      typeof updater.findPendingResume === 'function' ? updater.findPendingResume(app.getVersion()) : null;
    if (!updateTask) return { ok: true, state: 'idle', pending };
    return {
      ok: true,
      state: updateTask.state,
      pending,
      kind: updateTask.kind,
      // v1.6.6：重开更新窗时能恢复「这次是增量还是完整包」
      updateMode: (updateTask.staged && updateTask.staged.mode) || '',
      latestVersion: (updateTask.info && updateTask.info.latestVersion) || '',
      lastStatus: updateTask.lastStatus || null,
      result: updateTask.result || null,
    };
  });

  // v1.5.8：更新窗「在设置中修改…」直接跳设置页文本框，不再强制弹目录选择框
  ipcMain.handle('update:open-settings', () => {
    openSettingsWindow();
    return { ok: true };
  });

  // v1.5.8 修订：检查 / 下载失败时给一条能自己走通的路——打开发布页手动下载安装包。
  // 网络不通时用户至少知道去哪下，不会对着「连接更新源超时」卡死；地址取内置同源常量，不两处硬编码。
  // v1.8.7 M15：地址按「本次生效源」派生——镜像竞速胜出时取它的前缀拼官方 releases/latest；其余回落官方常量。
  ipcMain.handle('update:open-releases', () => {
    const srcUrl = String((updateTask && updateTask.info && updateTask.info.sourceUrl) || '');
    const pageUrl = releaseUrlHelper.releasesPageUrl(srcUrl, DEFAULT_RELEASES_PAGE_URL);
    try {
      shell.openExternal(pageUrl);
      return { ok: true, url: pageUrl };
    } catch (err) {
      return {
        ok: false,
        reason: 'open-external-failed',
        message: '无法自动打开浏览器，请手动访问：' + pageUrl,
        url: pageUrl,
      };
    }
  });

  // v1.6.0：升级未完成时的手动兜底——把通过校验的安装包放到「下载」文件夹并选中
  ipcMain.handle('update:open-installer', async () => revealInstallerForManualInstall());

  // v1.6.1：慢网兜底——把当前版本的下载地址复制到剪贴板，用户可丢进浏览器 / 下载器续传，
  // 不受本程序总时长与重试次数约束。地址取最近一次清单里的直链，不额外发请求。
  ipcMain.handle('update:copy-download-url', () => {
    if (!updater) return { ok: false, reason: 'not-ready', message: '更新服务未就绪' };
    const url = updater.getDownloadUrl(updateTask && updateTask.kind ? updateTask.kind : 'setup');
    if (!url) return { ok: false, reason: 'no-url', message: '当前没有可复制的下载地址，请先检查更新' };
    try {
      clipboard.writeText(url);
      return { ok: true, url };
    } catch (err) {
      return {
        ok: false,
        reason: 'clipboard-failed',
        message: '写入剪贴板失败：' + (err && err.message ? err.message : String(err)),
        url,
      };
    }
  });

  // v1.4：读取 / 写入「关闭窗口行为」。不传 value 即读取；写入时由 SettingsStore 归一化非法值
  ipcMain.handle('settings:close-action', (_event, value) => {
    if (!settings) return { ok: false, reason: 'not-ready', action: 'tray' };
    if (value === undefined) return { ok: true, action: resolveCloseWindowAction() };
    settings.set('closeWindowAction', value);
    const action = settings.get('closeWindowAction');
    // v1.4：广播给悬浮窗，让右上角关闭按钮的提示文案随配置动态适配，无需重启
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('settings:changed', { closeWindowAction: action });
    }
    return { ok: true, action };
  });

  // v1.5.8 纠偏（r92）：更新源不可配置——本 IPC 只负责「自动更新检查」开关。
  // 传入 url / reset 一律忽略（不写用户配置、不改用户文件），响应回传当前固定生效的
  // 官方网络源供界面展示；configurable=false 明确告知前端无编辑能力。
  ipcMain.handle('settings:update-config', (_event, payload) => {
    if (!settings) return { ok: false, reason: 'not-ready', enabled: true, configurable: false };
    if (payload && typeof payload === 'object' && payload.enabled !== undefined) {
      settings.set('updateCheckEnabled', payload.enabled);
    }
    const enabled = settings.get('updateCheckEnabled') !== false;
    const src = updater
      ? updater.resolveSource()
      : { kind: 'remote', url: '', dir: '', from: 'default' };
    // 广播设置快照：悬浮窗据此维持 ✕ 提示语义；不再广播更新源字段
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('settings:changed', {
        closeWindowAction: settings.get('closeWindowAction'),
        updateCheckEnabled: enabled,
      });
    }
    return {
      ok: true,
      enabled,
      sourceKind: src.kind,
      sourceFrom: src.from,
      effective: src.kind === 'remote' ? src.url : src.dir,
      defaultSourceUrl: updater ? updater.getDefaultSourceUrl() : '',
      usingDefaultSource: src.from === 'default',
      configurable: false,
    };
  });

  ipcMain.on('settings:close', () => {
    closeSettingsWindow();
  });

  ipcMain.on('update:dismiss', () => {
    closeUpdateWindow();
  });

  ipcMain.on('update:close', () => {
    closeUpdateWindow();
  });

  app.whenReady().then(() => {
    const userDataDir = app.getPath('userData');
    settings = new SettingsStore(userDataDir);
    library = new LibraryIndex(settings.get('libraryPath'));
    lyricsCache = new LyricsCache(userDataDir);
    // v1.2：本地简易更新（更新源优先环境变量，其次设置项，最后默认目录）
    updater = new Updater({ app, settings, logger: console });

    pipeline = new PipelineManager({
      userDataDir,
      app,
      appRoot: __dirname,
      settings,
      library,
      lyricsCache,
      onLyrics: (lyrics) => sendLyrics(lyrics),
      onStatus: (status) => sendPipelineStatus(status),
      onNotice: (notice) => sendNotice(notice),
      openPrompt: (mode, data) => openPrompt(mode, data),
      closePrompt: () => closePrompt(),
    });

createWindow();
    createTray();
    startBridge();

    // v1.9.1（F5）：上次退出时有半截安装包 → 启动即开更新窗（窗内 restoreState 落到续传态）
    setTimeout(() => {
      promptPendingResume();
    }, 1200);

    // v1.6.0：上次点过「立即关闭并升级」的话，核实版本是否真的变了（未变则提示一次）
    setTimeout(() => {
      verifyUpdateIntent();
    }, 2000);

// v1.9.3（P2）：安装版启动时补写注册表 InstallLocation（幂等、静默、便携版跳过）
    setTimeout(() => {
      ensureInstallLocation();
    }, 1500);

    // v1.2：启动后延迟、异步检查更新（不阻塞主界面；不静默下载、不静默安装）
    setTimeout(() => {
      autoCheckForUpdate();
    }, 3000);
    // v1.2：安装后检查曲库路径与歌词缓存是否仍存在 / 可读（只提示，不删除、不重建用户数据）
    setTimeout(() => {
      postUpdateHealthCheck();
    }, 4500);

    // 仅调试用：预览弹窗与歌词渲染（默认不生效）
    if (DEV_PREVIEW_PROMPT) {
      setTimeout(() => {
        if (process.env.PREVIEW_PROMPT === 'import') {
          openPrompt('import', {
            title: '天下劫',
            artist: '毛亮',
            reason: 'ASR 2 句 ≠ 标准文本 0 句',
            asrText: '1. [1.98-6.50] 有天下不停\n2. [6.50-65.10] 不忘若是刀不平隙',
            asrSentenceCount: 2,
            stdSentenceCount: 0,
            searchInfo: {
              source: 'kugou',
              songTitle: '天下劫 (先行版)',
              songArtist: '毛亮',
              similarity: 0.2273,
              attempts: [{ source: 'kugou', query: '天下劫 毛亮', hits: 10, accepted: 3 }],
            },
          });
        } else {
          openPrompt('confirm', {
            title: '天下劫',
            artist: '毛亮',
            audioPath: 'D:\\虚拟C盘\\曲库\\天下劫\\天下劫——毛亮.mp3',
            matchScore: 0.9,
          });
        }
      }, 2200);
    }


    if (DEV_PREVIEW_LYRICS) {
      setTimeout(() => {

        try {
          sendLyrics(JSON.parse(fs.readFileSync(process.env.PREVIEW_LYRICS_FILE, 'utf8')));
        } catch (err) {
          console.error('[preview] 读取歌词失败:', err.message);
        }
      }, 1200);
    }

    app.on('activate', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
    });
  });

  app.on('window-all-closed', () => {
    // 保持托盘常驻，不退出
  });

  app.on('before-quit', () => {
    isQuitting = true;
    // v1.5.8：用户退出 App 时终止仍在进行的下载（删除半截件），不影响旧版继续可用
    abortActiveDownload();
    if (pipeline) pipeline.shutdown();
    teardownBridge();
  });
}