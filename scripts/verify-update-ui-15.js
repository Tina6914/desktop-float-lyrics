'use strict';

/**
 * v1.5「更新窗真实链路与失败温和提示」自测（Electron）
 *
 * 走真实 main.js 启动链路：settings.json 预置更新源地址 → autoCheckForUpdate() →
 * checkRemote() → openUpdateWindow() → 渲染层显示新版本号与更新日志 →
 * 点击「立即更新」→ update:apply → stageRemote 下载失败 → 窗内温和提示。
 *
 * 场景由命令行参数选择（同一进程只能启动一次）：
 *   bad    安装包地址 404
 *   trunc  服务端只发一半字节后断开（体积/哈希必然不符）
 *
 * 断言重点（对应 r37 / r38 / r39）：
 *   - 弹窗内容真实渲染（版本号、更新日志、安装包信息、状态行）
 *   - 失败只在窗内提示，不新增任何窗口（无原生错误对话框）
 *   - 主程序 exe 与安装目录零写入；临时目录无残留半截安装包
 *   - 悬浮主窗仍在，App 可继续使用
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-update-ui-15.js bad
 * 全程使用独立临时 userData，不读写真实 %APPDATA%\desktop-float-lyrics。
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

const SCENARIO = String(process.argv[2] || 'bad');
// 用 electron.exe 直接跑脚本时 app.getVersion() 回落到 Electron 自身版本（实测 31.7.7），
// 清单版本必须高于它，否则 hasUpdate=false 属正确行为而非缺陷。
const LATEST = '9999.0.0';
const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-u15ui-ud-'));
const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-u15ui-shots-'));
const RESULT = path.join(tempUserData, 'ui-result.txt');

const { app, BrowserWindow } = require('electron');
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

const PORT = SCENARIO === 'trunc' ? 8796 : 8795;
const PKG = Buffer.alloc(2 * 1024 * 1024, 5);
const PKG_SHA = crypto.createHash('sha256').update(PKG).digest('hex');
const PKG_NAME = SCENARIO === 'trunc' ? 'setup.bin' : 'nope.bin';
const CHANGELOG =
  'v' + LATEST + ' 更新窗自测\n1. 设置页可配置更新源地址与自动检查开关；\n2. 启动时拉取清单并对比本地版本；\n3. 确认更新走下载 + SHA-256 校验。';

let pass = 0;
let fail = 0;
const lines = [];

function t(name, cond, extra) {
  if (cond) {
    pass++;
    lines.push('  [OK] ' + name);
  } else {
    fail++;
    lines.push('  [NG] ' + name + (extra ? '  [' + extra + ']' : ''));
  }
}

function flush() {
  try {
    fs.writeFileSync(RESULT, ['场景=' + SCENARIO + ' 结果：通过 ' + pass + ' / 失败 ' + fail, 'userData=' + tempUserData, 'shots=' + shotDir].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs, stepMs) {
  const left = Number(timeoutMs) || 15000;
  const st = Number(stepMs) || 250;
  const end = Date.now() + left;
  for (;;) {
    let v = null;
    try {
      v = await fn();
    } catch (_) {
      v = null;
    }
    if (v) return v;
    if (Date.now() > end) return null;
    await delay(st);
  }
}

/* ---------------- 假更新源 ---------------- */
const reqLog = [];
const server = http.createServer((req, res) => {
  const key = req.method + ' ' + String(req.url || '').split('?')[0];
  reqLog.push(key);
  if (key === 'GET /bad/version.json' || key === 'GET /trunc/version.json') {
    const manifest = {
      version: LATEST,
      changelog: CHANGELOG,
      setupPath: SCENARIO === 'trunc' ? 'setup.bin' : 'nope.bin',
      fileSize: PKG.length,
      sha256: PKG_SHA,
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(manifest));
    return;
  }
  if (key === 'GET /trunc/setup.bin') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(PKG.length) });
    res.write(PKG.subarray(0, 1024));
    setTimeout(() => res.destroy(), 40);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('no route');
});

/* ---------------- 预置隔离设置（必须在 require main.js 之前落盘） ---------------- */
const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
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
      updateSourceUrl: 'http://127.0.0.1:' + PORT + '/' + SCENARIO,
    },
    null,
    2
  ),
  'utf8'
);

const exeStatBefore = fs.statSync(process.execPath);
const tempBefore = new Set(fs.readdirSync(os.tmpdir()));

// 必须先绑定假源端口，再拉起真实主进程：main.js 的 autoCheckForUpdate 跑在它自己的
// app ready 回调里（注册顺序早于本脚本），上一版把 listen 放在本脚本回调内，
// 导致清单请求发出时端口尚未就绪，弹窗必然不出现。
server.listen(PORT, '127.0.0.1', () => {
  lines.push('  假更新源已监听 127.0.0.1:' + PORT + ' 场景=' + SCENARIO);
});
require('../main.js');

function findUpdateWindow() {
  return BrowserWindow.getAllWindows().find((w) => {
    try {
      return !w.isDestroyed() && w.getTitle() === '检查更新';
    } catch (_) {
      return false;
    }
  });
}

function findFloatWindow() {
  return BrowserWindow.getAllWindows().find((w) => {
    try {
      return !w.isDestroyed() && w.getTitle() === '桌面悬浮歌词';
    } catch (_) {
      return false;
    }
  });
}

async function runAll() {
  lines.push('  本地版本(本运行环境)=' + app.getVersion() + ' 清单版本=' + LATEST);
  await delay(1500);

  const win = await waitFor(findUpdateWindow, 20000, 300);
  t('A 启动自动检查后更新窗自动出现（真实 main.js 链路）', !!win, 'serverRequests=' + (reqLog.length ? reqLog.join(',') : '一条都没收到'));
  if (!win) return;

  const float = findFloatWindow();
  t('A 悬浮主窗同时存在（更新检查不影响正常使用）', !!float);

  // 更新窗自己会在 DOM 就绪后发起 update:check，首屏是「正在检查更新…」中间态；
  // 不等结果态就读 DOM 会拿到空值（trunc 场景实测），属取证时序而非产品问题。
  const settled = await waitFor(async () => {
    const s = await win.webContents.executeJavaScript("(function(){var e=document.getElementById('statusText');return (e&&e.textContent)||'';})()");
    return /发现新版本|已是最新|更新未完成|无法检查|未找到/.test(String(s)) ? String(s) : null;
  }, 15000, 300);
  t('A 更新窗完成首屏检查并进入结果态', !!settled, settled || '仍停留在检查中');

  const view = await win.webContents.executeJavaScript(
    "(function(){var g=function(i){var e=document.getElementById(i);return e?{text:e.textContent,hidden:e.hidden,disabled:e.disabled,cls:e.className}:null;};return {cur:g('currentVersion'),curVer:g('curVer'),latestVer:g('latestVer'),changelog:g('changelog'),pkgInfo:g('pkgInfo'),status:g('statusText'),err:g('errorBox'),updateBtn:g('updateBtn'),laterBtn:g('laterBtn'),boxHidden:(document.getElementById('updateBox')||{}).hidden};})()"
  );
  const localVer = app.getVersion();
  t('B 当前版本按运行环境本地版本渲染 v' + localVer, !!(view.cur && String(view.cur.text).indexOf(localVer) >= 0), JSON.stringify(view.cur));
  t('B 最新版本渲染为 v' + LATEST, !!(view.latestVer && view.latestVer.text === 'v' + LATEST), JSON.stringify(view.latestVer));
  t('B 更新日志完整渲染（首行与条数）', !!(view.changelog && view.changelog.text.indexOf('v' + LATEST + ' 更新窗自测') === 0 && view.changelog.text.split('\n').length >= 3), JSON.stringify((view.changelog || {}).text || '').slice(0, 80));
  t('B 安装包信息含文件名与体积', !!(view.pkgInfo && view.pkgInfo.text.indexOf(PKG_NAME) >= 0 && /MB|KB|B/.test(view.pkgInfo.text)), JSON.stringify(view.pkgInfo));
  t('B 状态行为发现新版本提示', !!(view.status && view.status.text.indexOf('发现新版本') >= 0), JSON.stringify(view.status));
  t('B 更新区块已展开、错误框隐藏', view.boxHidden === false && !!(view.err && view.err.hidden === true), 'boxHidden=' + view.boxHidden + ' errHidden=' + (view.err && view.err.hidden));
  t('B 立即更新按钮可见可用', !!(view.updateBtn && view.updateBtn.hidden === false && view.updateBtn.disabled === false), JSON.stringify(view.updateBtn));

  const img = await win.webContents.capturePage();
  const png = path.join(shotDir, 'update-window-' + SCENARIO + '.png');
  fs.writeFileSync(png, img.toPNG());
  const sz = img.getSize();
  const ratioOk = Math.abs(sz.width / sz.height - 580 / 480) < 0.02;
  t('C 更新窗整页截图取证成功（物理像素含缩放，与 580x480 同比例）', fs.existsSync(png) && fs.statSync(png).size > 3000 && sz.width >= 580 && sz.height >= 480 && ratioOk, sz.width + 'x' + sz.height + ' bytes=' + (fs.existsSync(png) ? fs.statSync(png).size : 0));

  /* ---------------- 点击「立即更新」→ 下载失败 ---------------- */
  const winCountBefore = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length;
  await win.webContents.executeJavaScript("document.getElementById('updateBtn').click()");
  const after = await waitFor(async () => {
    const v = await win.webContents.executeJavaScript(
      "(function(){var s=document.getElementById('statusText');var e=document.getElementById('errorBox');var b=document.getElementById('updateBtn');return {status:s?s.textContent:'',statusCls:s?s.className:'',errHidden:e?e.hidden:true,errText:e?e.textContent:'',btnText:b?b.textContent:'',btnDisabled:b?b.disabled:true,btnHidden:b?b.hidden:true};})()"
    );
    return v && v.status && v.status !== '正在复制并校验安装包…' && (v.errHidden === false || v.status.indexOf('准备安装') >= 0) ? v : null;
  }, 40000, 400);

  t('D 点击后立即进入下载状态并最终落到结果态', !!after, JSON.stringify(after));
  if (after) {
    t('D 失败提示写在窗内（状态行「更新未完成，旧版继续运行」）', after.status.indexOf('更新未完成') >= 0, after.status);
    t('D 状态行带 error 样式（温和提示，不是弹窗）', /error/.test(after.statusCls), after.statusCls);
    t('D 窗内错误说明有具体原因', after.errHidden === false && String(after.errText).length > 0, JSON.stringify(after.errText));
    t('D 按钮恢复为可再次点击的「立即更新」', after.btnText === '立即更新' && after.btnDisabled === false && after.btnHidden === false, JSON.stringify({ t: after.btnText, d: after.btnDisabled, h: after.btnHidden }));
  }

  const winCountAfter = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length;
  t('E 未新增任何窗口（无原生错误对话框）', winCountAfter === winCountBefore, winCountBefore + ' -> ' + winCountAfter);
  t('E 更新窗仍在（用户可继续操作或稍后再说）', !!findUpdateWindow());
  t('E 悬浮主窗仍在（App 正常使用）', !!findFloatWindow());

  const exeStatAfter = fs.statSync(process.execPath);
  t('F 主程序文件未被写入（大小与 mtime 不变）', exeStatAfter.size === exeStatBefore.size && exeStatAfter.mtimeMs === exeStatBefore.mtimeMs, exeStatBefore.size + '/' + exeStatAfter.size);

  const newTemp = fs.readdirSync(os.tmpdir()).filter((f) => !tempBefore.has(f) && /^dfl-/.test(f));
  t('F 临时目录无残留半截安装包', newTemp.length === 0, newTemp.join(','));

  const installDirUntouched = !fs.existsSync(path.join(path.dirname(process.execPath), '桌面悬浮歌词-9.9.9-setup.exe'));
  t('F 未把安装包复制或写入程序目录', installDirUntouched, path.dirname(process.execPath));
}

app.whenReady().then(() => {
  runAll()
    .then(() => {
      flush();
      try {
        server.close();
      } catch (_) {
        /* ignore */
      }
      app.exit(fail ? 1 : 0);
    })
    .catch((err) => {
      fail++;
      lines.push('  [STOP] 用例异常中断：' + (err && err.stack ? String(err.stack).split('\n').slice(0, 2).join(' | ') : String(err)));
      flush();
      app.exit(1);
    });
});
