'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, screen, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const { SettingsStore } = require('./js/settings');
const { LibraryIndex } = require('./js/library');
const { PipelineManager } = require('./js/pipeline');
const { LyricsCache } = require('./js/lyrics-cache');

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

const WINDOW_WIDTH = 470;
const WINDOW_HEIGHT = 208;

const PROMPT_SIZE = {
  confirm: { width: 540, height: 250 },
  import: { width: 720, height: 620 },
};

let mainWindow = null;
let promptWindow = null;
let pendingPrompt = null;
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
      if (pipeline && !process.env.PREVIEW_PROMPT) {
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

    if (process.env.DEBUG_WINDOW === '1') {
      console.log('[debug] bounds =', JSON.stringify(mainWindow.getBounds()), 'visible =', mainWindow.isVisible());
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    console.error('[renderer] 加载失败', code, description);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[renderer] 渲染进程退出', JSON.stringify(details));
  });

  mainWindow.webContents.on('console-message', (_event, _level, message) => {
    console.log('[renderer]', message);
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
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
    minimizable: false,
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
        const ok = pipeline.triggerManual(currentTrackForPipeline());
        if (!ok) console.log('[pipeline] 手动触发未命中曲库');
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
    { type: 'separator' },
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
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  });

  ipcMain.on('pipeline:trigger', () => {
    if (!pipeline) return;
    const ok = pipeline.triggerManual(currentTrackForPipeline());
    if (!ok) console.log('[pipeline] 悬浮窗识别按钮触发未执行');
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

  app.whenReady().then(() => {
    const userDataDir = app.getPath('userData');
    settings = new SettingsStore(userDataDir);
    library = new LibraryIndex(settings.get('libraryPath'));
    const lyricsCache = new LyricsCache(userDataDir);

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

    // 仅调试用：预览弹窗与歌词渲染（默认不生效）
    if (process.env.PREVIEW_PROMPT) {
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


    if (process.env.PREVIEW_LYRICS_FILE) {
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
    if (pipeline) pipeline.shutdown();
    teardownBridge();
  });
}