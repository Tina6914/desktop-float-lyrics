'use strict';

/**
 * 1.8.6「已是最新版本」态界面取证截图（Electron）
 *
 * 背景：用户在真机 1.8.5 上截图反馈该态「已是最新版本 + 大片空白 + 右下【以后再说】」，
 * 1.8.6 的 M16/M17/M18 三项专修这三处。本脚本用 1.8.6 的渲染层在同一窗口尺寸下
 * 复现该态，供与 1.8.5 截图逐项对比。
 *
 * 走真实 main.js（端口 8802 假源），清单版本与本地一致 → hasUpdate=false。
 * 来源行按真机镜像形状注入（sourceLabel/sourceUrl 取 update-sources.js 的 gh-proxy.com 口径），
 * 因为脚本只能用 UPDATE_SOURCE_URL 注入本地端口，sourceFrom='debug' 会显示调试源徽标；
 * 端到端镜像链路已由 verify-update-ui-186（U8）与真机 1.8.5 截图分别验证。
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/shot-186-up-to-date.js
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '测试文件夹', 'shots-186');
fs.mkdirSync(OUT, { recursive: true });

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-shot186-ud-'));

const { app, BrowserWindow } = require('electron');
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

// 真机是 1.8.5 安装版；用 electron.exe 直跑脚本时 app.getVersion() 会回落到 Electron
// 自身版本（31.7.7），这里把当前版本钉成本机 package.json 的版本，使窗口与真机一致。
const LOCAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
app.getVersion = () => LOCAL;

const PORT = 8802;
const reqLog = [];
const server = http.createServer((req, res) => {
  const key = String(req.url || '').split('?')[0];
  reqLog.push(key);
  if (key === '/up/version.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        version: LOCAL,
        changelog: 'v' + LOCAL + ' 更新窗自测',
        summary: '清单版本与本地一致。',
        setupPath: 'nope.bin',
        fileSize: 1024,
        sha256: '0'.repeat(64),
      })
    );
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('no route');
});

fs.mkdirSync(path.join(tempUserData, 'lyrics-cache'), { recursive: true });
fs.writeFileSync(
  path.join(tempUserData, 'settings.json'),
  JSON.stringify(
    {
      autoPipeline: false,
      whisperModel: 'small',
      libraryPath: '',
      separateVocals: false,
      lyricsSimilarityThreshold: 0.35,
      announceUnknownLibrary: false,
      closeWindowAction: 'tray',
      updateCheckEnabled: true,
    },
    null,
    2
  ),
  'utf8'
);

server.listen(PORT, '127.0.0.1');
process.env.UPDATE_SOURCE_URL = 'http://127.0.0.1:' + PORT + '/up/version.json';
require('../main.js');

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs, stepMs) {
  const end = Date.now() + (Number(timeoutMs) || 15000);
  for (;;) {
    let v = null;
    try {
      v = await fn();
    } catch (_) {
      v = null;
    }
    if (v) return v;
    if (Date.now() > end) return null;
    await delay(Number(stepMs) || 250);
  }
}

function findUpdateWindow() {
  return BrowserWindow.getAllWindows().find((w) => {
    try {
      return !w.isDestroyed() && w.getTitle() === '检查更新';
    } catch (_) {
      return false;
    }
  });
}

async function run() {
  const out = [];
  const log = (s) => {
    out.push(s);
    process.stdout.write(s + '\n');
  };
  log('localVersion=' + app.getVersion() + '（真机 package.json 版本，非 Electron 运行时版本）');

  await delay(1500);

  // 无更新时按设计不自动弹窗，这里照抄 main.js 的 openUpdateWindow 生产参数手动开一扇
  // （等价于用户点托盘【检查更新】），窗口仍走真实 update:check 与真实 update.css。
  const win = new BrowserWindow({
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
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(ROOT, 'renderer', 'update.html'));

  const settled = await waitFor(async () => {
    const s = await win.webContents.executeJavaScript("(function(){var e=document.getElementById('statusText');return (e&&e.textContent)||'';})()");
    return /已是最新版本/.test(String(s)) ? String(s) : null;
  }, 20000, 300);
  log('statusText=' + JSON.stringify(settled));

  if (!settled) {
    log('FAIL 未进入「已是最新版本」态');
    server.close();
    app.exit(2);
    return;
  }

  // 取证：本次检查是否真的走本地假源（UPDATE_SOURCE_URL 生效 → 命中计数非空）
  log('env.UPDATE_SOURCE_URL=' + String(process.env.UPDATE_SOURCE_URL || ''));
  log('serverHits=' + JSON.stringify(reqLog));

  // 关键：窗口 show:false 时合成器可能不刷新，capturePage 会拿到注入前的旧帧
  // （旧帧里 sourcePath 就是 update.html 的静态占位「官方服务器（GitHub Releases）」）。
  // 因此先显示（不抢焦点）让窗口真实出帧，再注入镜像来源行。
  try {
    win.showInactive();
  } catch (_) {
    /* ignore */
  }
  await delay(600);

  const readSrc = () =>
    win.webContents.executeJavaScript(
      "(function(){var p=document.getElementById('sourcePath');var b=document.getElementById('sourceBadge');" +
        "return {path:((p&&p.textContent)||'').trim(),badge:((b&&b.textContent)||'').trim(),badgeHidden:!!(b&&b.hidden)};})()"
    );

  // 注入前先记一次原始来源行（真机口径下的实际值），便于说明注入只改了展示形态
  log('sourceRow(raw)=' + JSON.stringify(await readSrc()));

  // 来源行按真机镜像形状注入（update-sources.js 的 gh-proxy.com 条目口径）
  const MIRROR_ROW = {
    currentVersion: LOCAL,
    mode: 'installer',
    sourceKind: 'remote',
    sourceFrom: 'mirror',
    sourceName: 'gh-proxy.com',
    sourceLabel: '国内镜像 gh-proxy.com',
    sourceUrl:
      'https://gh-proxy.com/https://github.com/Tina6914/desktop-float-lyrics/releases/download/v' + LOCAL + '/version.json',
  };
  const EXPECT_ROW = '国内镜像 · gh-proxy.com';

  let srcState = null;
  for (let i = 0; i < 3; i++) {
    await win.webContents.executeJavaScript(
      '(function(){renderSourceMeta(' + JSON.stringify(MIRROR_ROW) + ');return true;})()'
    );
    await delay(700);
    srcState = await readSrc();
    log('inject#' + (i + 1) + ' sourceRow=' + JSON.stringify(srcState));
    if (srcState && srcState.path === EXPECT_ROW) break;
  }
  if (!srcState || srcState.path !== EXPECT_ROW) {
    log('FAIL 来源行未能稳定为「' + EXPECT_ROW + '」');
    server.close();
    app.exit(3);
    return;
  }
  await delay(400);

  const dom = await win.webContents.executeJavaScript(
    "(function(){var g=function(i){var e=document.getElementById(i);return e?{text:(e.textContent||'').trim(),hidden:e.hidden,display:getComputedStyle(e).display}:null;};return {cur:g('currentVersion'),mode:g('modeBadge'),src:g('sourcePath'),srcBadge:g('sourceBadge'),status:g('statusText'),note:g('statusNote'),box:g('updateBox'),updateBtn:g('updateBtn'),laterBtn:g('laterBtn'),recheck:g('recheckBtn')};})()"
  );
  log('DOM=' + JSON.stringify(dom, null, 2));

  const shot = path.join(OUT, 'update-186-up-to-date.png');
  const img = await win.webContents.capturePage();
  fs.writeFileSync(shot, img.toPNG());
  const sz = img.getSize();
  log('shot=' + shot + ' size=' + sz.width + 'x' + sz.height + ' bytes=' + fs.statSync(shot).size);

  // 拍照后再读一次：截图前后来源行一致，才能证明画面与 DOM 同源
  log('sourceRow(after shot)=' + JSON.stringify(await readSrc()));

  // 同时把结果写盘，便于事后取证
  fs.writeFileSync(path.join(OUT, 'shot-up-to-date.log'), out.join('\n') + '\n', 'utf8');

  server.close();
  app.exit(0);
}

app.whenReady().then(() => {
  run().catch((err) => {
    process.stdout.write('[STOP] ' + (err && err.stack ? String(err.stack) : String(err)) + '\n');
    try {
      server.close();
    } catch (_) {
      /* ignore */
    }
    app.exit(1);
  });
});