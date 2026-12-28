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
 *   latest 清单版本与本地一致 → 先验「已是最新版本」态，再把源指向 404 并点【检查更新】
 *          验「检查更新失败」态；两态都要求更新区块的**计算样式** display 为 none
 *          （v1.5.9 回归点：CSS 的 display 会覆盖 hidden 属性，只看 .hidden 发现不了）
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

const PORT = SCENARIO === 'trunc' ? 8796 : SCENARIO === 'latest' ? 8797 : SCENARIO === 'interrupted' ? 8798 : 8795;
// latest 场景没有可点的「立即更新」，只验结果态的界面显隐
const IS_RESULT_ONLY = SCENARIO === 'latest';
// v1.6.0：升级未能启动态——注入主进程推送的 interrupted 状态，验「不静默 + 有手动兜底入口」
const IS_INTERRUPTED = SCENARIO === 'interrupted';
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
  const body = ['场景=' + SCENARIO + ' 结果：通过 ' + pass + ' / 失败 ' + fail, 'userData=' + tempUserData, 'shots=' + shotDir].concat(lines).join('\n') + '\n';
  try {
    fs.writeFileSync(RESULT, body, 'utf8');
  } catch (_) {
    /* ignore */
  }
  // 结果文件落在临时 userData 里（跑完可能被清），同时打一份到 stdout 便于取证
  try {
    process.stdout.write(body);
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
// latest 场景第二阶段：置为 true 后清单请求返回 404，用于走「检查更新失败」态
let failNextManifest = false;
const server = http.createServer((req, res) => {
  const key = req.method + ' ' + String(req.url || '').split('?')[0];
  reqLog.push(key);
  if (key === 'GET /bad/version.json' || key === 'GET /trunc/version.json' || key === 'GET /interrupted/version.json') {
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
  if (key === 'GET /latest/version.json') {
    if (failNextManifest) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('manifest gone');
      return;
    }
    // 版本与本地一致 → 客户端应判 hasUpdate=false，进入「已是最新版本」态
    const manifest = {
      version: app.getVersion(),
      changelog: CHANGELOG,
      summary: '本场景清单版本与本地一致，应判定为已是最新版本。',
      setupPath: PKG_NAME,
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
      // v1.5.8 纠偏（r93）：这里故意写入一个指向历史版本的钉版地址，用于验证「遗留配置被忽略」。
      // 真实假源改由下面的开发者调试环境变量注入，配置项已不参与生效链。
      updateSourceUrl: 'https://github.com/Tina6914/desktop-float-lyrics/releases/download/v1.5.7/version.json',
      updateSourceDir: 'E:\\should-be-ignored',
    },
    null,
    2
  ),
  'utf8'
);

const exeStatBefore = fs.statSync(process.execPath);
const tempBefore = new Set(fs.readdirSync(os.tmpdir()));

// v1.5.8 起校验失败不再静默删除半截包：tempRoot 内按时间戳保留最近 1 件供【重试】续用，
// 因此本用例改用「点击前快照 + 新增保留件计数 ≤1」判定，而不是旧的「无任何残留」。
const updTemp = path.join(os.tmpdir(), 'desktop-float-lyrics-update');
function snapshotPackages(dir) {
  try {
    return new Set(fs.readdirSync(dir).filter((f) => /^dfl-(installer|portable)-/.test(f) && !/\.ps1$/.test(f)));
  } catch (_) {
    return new Set();
  }
}
const keptBefore = snapshotPackages(updTemp);
function diffPackages(before, dir) {
  return Array.from(snapshotPackages(dir)).filter((f) => !before.has(f));
}

// 必须先绑定假源端口，再拉起真实主进程：main.js 的 autoCheckForUpdate 跑在它自己的
// app ready 回调里（注册顺序早于本脚本），上一版把 listen 放在本脚本回调内，
// 导致清单请求发出时端口尚未就绪，弹窗必然不出现。
server.listen(PORT, '127.0.0.1', () => {
  lines.push('  假更新源已监听 127.0.0.1:' + PORT + ' 场景=' + SCENARIO);
});
// v1.5.8 纠偏（r92）：更新源不再来自用户设置，假源只能用开发者调试环境变量注入，
// 且必须在 require('../main.js') 之前设好，否则自动检查会去打真实 GitHub。
process.env.UPDATE_SOURCE_URL = 'http://127.0.0.1:' + PORT + '/' + SCENARIO + '/version.json';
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

  if (IS_RESULT_ONLY) {
    /* latest 场景：清单版本与本地一致 → hasUpdate=false，按设计**不会**自动弹窗。
       这里先断言「没有乱弹」，再照抄 main.js:584 openUpdateWindow 的生产参数手动开一扇
       （等价于用户点托盘【检查更新】），窗口仍走真实 update:check IPC 与真实 update.css。 */
    await delay(2500);
    t('A 无新版本时不自动弹更新窗（仅 hasUpdate=true 才弹）', !findUpdateWindow(), '已存在窗口=' + BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => w.getTitle()).join(','));
    const manual = new BrowserWindow({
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
    manual.loadFile(path.join(ROOT, 'renderer', 'update.html'));
    await delay(1200);
  }

  const win = await waitFor(findUpdateWindow, 20000, 300);
  t('A 更新窗可用（' + (IS_RESULT_ONLY ? '托盘【检查更新】同款入口手动打开' : '启动自动检查后自动出现') + '，真实 main.js 链路）', !!win, 'serverRequests=' + (reqLog.length ? reqLog.join(',') : '一条都没收到'));
  if (!win) return;

  const float = findFloatWindow();
  t('A 悬浮主窗同时存在（更新检查不影响正常使用）', !!float);

  // 更新窗自己会在 DOM 就绪后发起 update:check，首屏是「正在检查更新…」中间态；
  // 不等结果态就读 DOM 会拿到空值（trunc 场景实测），属取证时序而非产品问题。
  const settled = await waitFor(async () => {
    const s = await win.webContents.executeJavaScript("(function(){var e=document.getElementById('statusText');return (e&&e.textContent)||'';})()");
    return /发现新版本|已是最新|检查更新失败|更新未完成|下载不完整|已准备好更新|无法检查|未找到/.test(String(s)) ? String(s) : null;
  }, 15000, 300);
  t('A 更新窗完成首屏检查并进入结果态', !!settled, settled || '仍停留在检查中');

  // v1.6.0：interrupted 场景——先注入主进程「助手没起来」时推送的状态，再读 DOM。
  // 这条状态由 commitUpdate 的失败分支发出，界面必须据此收起升级区块并亮出【打开安装包】。
  if (IS_INTERRUPTED) {
    win.webContents.send('update:status', {
      stage: 'interrupted',
      reason: 'helper-not-started',
      message: '安装助手未在 3 秒内启动（可能被安全软件拦截或系统策略阻止）',
      installerPath:
        'C:/Users/test/AppData/Local/Temp/desktop-float-lyrics-update/dfl-installer-1-floatlyrics-1.6.0-setup.exe',
    });
    await delay(800);
  }

  const view = await win.webContents.executeJavaScript(
    "(function(){var g=function(i){var e=document.getElementById(i);return e?{text:e.textContent,hidden:e.hidden,disabled:e.disabled,cls:e.className}:null;};var dp=function(i){var e=document.getElementById(i);return e?getComputedStyle(e).display:'NOEL';};var sh=function(i){var e=document.getElementById(i);return e?e.getClientRects().length>0:false;};var d=document.getElementById('logDetails');return {cur:g('currentVersion'),curVer:g('curVer'),latestVer:g('latestVer'),changelog:g('changelog'),summary:g('updateSummary'),logOpen:d?d.open:null,pkgInfo:g('pkgInfo'),status:g('statusText'),err:g('errorBox'),updateBtn:g('updateBtn'),laterBtn:g('laterBtn'),boxHidden:(document.getElementById('updateBox')||{}).hidden,boxDisplay:dp('updateBox'),curVerDisplay:dp('curVer'),summaryDisplay:dp('updateSummary'),logDisplay:dp('logDetails'),boxShown:sh('updateBox'),curVerShown:sh('curVer'),summaryShown:sh('updateSummary'),logShown:sh('logDetails'),errShown:sh('errorBox'),openShown:sh('openPageBtn'),instBtn:g('openInstallerBtn'),instShown:sh('openInstallerBtn')};})()"
  );
  /* v1.6.5：下载速度与剩余时间必须真的渲染出来——两次进度事件间隔 1 s，
     文本应出现「MB/s」与「剩余」，避免函数写好了但界面没接上。 */
  const rate = await (async () => {
    const hasMod = await win.webContents.executeJavaScript(
      '(typeof window.DFLRate !== "undefined") && (typeof renderProgress === "function")'
    );
    if (!hasMod) return { hasMod: false };
    await win.webContents.executeJavaScript('renderProgress({ loaded: 10*1024*1024, total: 74*1024*1024, attempt: 0 })');
    await delay(1000);
    const text = await win.webContents.executeJavaScript(
      "(function(){renderProgress({ loaded: 20*1024*1024, total: 74*1024*1024, attempt: 0 });var e=document.getElementById('progressText');return e?e.textContent:'';})()"
    );
    return { hasMod: true, text: text };
  })();
  t('G v1.6.5 更新窗已加载 rate.js（DFLRate 与 renderProgress 可用）', rate.hasMod === true, JSON.stringify(rate.hasMod));
  if (rate.hasMod) {
    t('G v1.6.5 进度行显示下载速度（MB/s）', /MB\/s/.test(String(rate.text)), String(rate.text));
    t('G v1.6.5 进度行显示预计剩余时间', /剩余/.test(String(rate.text)), String(rate.text));
  }

  const localVer = app.getVersion();
  if (IS_RESULT_ONLY) {
    /* v1.5.9 回归点：「已是最新版本」时更新区块必须真的不可见——只看 .hidden 属性发现不了
       CSS 里 .update-box{display:flex} 对 hidden 的覆盖，故一律读计算样式。 */
    t('B 状态行为已是最新版本', !!(view.status && view.status.text.indexOf('已是最新版本') >= 0), JSON.stringify(view.status));
    t('B 更新区块 hidden 为 true', view.boxHidden === true, 'boxHidden=' + view.boxHidden);
    t('B 更新区块计算样式 display=none（hidden 未被 CSS 覆盖）', view.boxDisplay === 'none', 'boxDisplay=' + view.boxDisplay);
    // 父级 display:none 时子元素自身 computed display 仍是 block，只能按是否真的渲染出来判定
    t('B 版本对比 / 本次更新框 / 日志折叠三者均未渲染', view.boxShown === false && view.curVerShown === false && view.summaryShown === false && view.logShown === false,
      'box=' + view.boxShown + ' curVer=' + view.curVerShown + ' summary=' + view.summaryShown + ' log=' + view.logShown);
    t('B 顶部当前版本按本地版本渲染 v' + localVer, !!(view.cur && String(view.cur.text).indexOf(localVer) >= 0), JSON.stringify(view.cur));
    t('B 立即更新按钮隐藏、以后再说可见', !!(view.updateBtn && view.updateBtn.hidden === true && view.laterBtn && view.laterBtn.hidden === false),
      JSON.stringify({ updateBtn: view.updateBtn && view.updateBtn.hidden, laterBtn: view.laterBtn && view.laterBtn.hidden }));
  } else if (IS_INTERRUPTED) {
    /* v1.6.0 回归点：助手没跑起来时不能静默——状态要说清「旧版还在」，并把已校验的
       安装包兜底入口亮出来，避免用户面对「点了升级、程序关了、版本没变」而无路可走。 */
    t('B 状态行报「升级未完成，旧版继续运行」',
      !!(view.status && String(view.status.text).indexOf('升级未完成') >= 0 && String(view.status.text).indexOf('旧版继续运行') >= 0),
      JSON.stringify(view.status));
    t('B 状态行带 error 样式（窗内提示，不弹原生框）', !!(view.status && /error/.test(String(view.status.cls))), JSON.stringify(view.status && view.status.cls));
    t('B 错误说明含具体原因（被安全软件拦截一类）',
      !!(view.err && view.err.hidden === false && String(view.err.text).indexOf('安全软件') >= 0),
      JSON.stringify(String((view.err || {}).text || '').slice(0, 120)));
    t('B 错误说明写明安装包已保留的完整路径',
      !!(view.err && String(view.err.text).indexOf('dfl-installer-1-floatlyrics-1.6.0-setup.exe') >= 0),
      'has_path=' + !!(view.err && String(view.err.text).indexOf('setup.exe') >= 0));
    t('B 错误说明给出「先退出再双击」的下一步',
      !!(view.err && String(view.err.text).indexOf('先退出桌面悬浮歌词') >= 0));
    t('B 【打开安装包】按钮真的渲染出来（不是只改 hidden 属性）',
      view.instShown === true && !!(view.instBtn && view.instBtn.hidden === false),
      'shown=' + view.instShown + ' hidden=' + (view.instBtn && view.instBtn.hidden));
    t('B 升级区块收起、立即更新按钮隐藏（不重复提交）',
      view.boxHidden === true && view.boxShown === false && view.curVerShown === false && view.summaryShown === false
        && !!(view.updateBtn && view.updateBtn.hidden === true),
      JSON.stringify({ boxHidden: view.boxHidden, boxShown: view.boxShown, updateBtnHidden: view.updateBtn && view.updateBtn.hidden }));
    t('B 同时保留【打开发布页】与【以后再说】两条出口',
      view.openShown === true && !!(view.laterBtn && view.laterBtn.hidden === false),
      JSON.stringify({ open: view.openShown, later: view.laterBtn && view.laterBtn.hidden }));
  } else {
  t('B 当前版本按运行环境本地版本渲染 v' + localVer, !!(view.cur && String(view.cur.text).indexOf(localVer) >= 0), JSON.stringify(view.cur));
  t('B 最新版本渲染为 v' + LATEST, !!(view.latestVer && view.latestVer.text === 'v' + LATEST), JSON.stringify(view.latestVer));
  t('B 完整更新日志仍渲染（折叠区内，首行与条数）', !!(view.changelog && view.changelog.text.indexOf('v' + LATEST + ' 更新窗自测') === 0 && view.changelog.text.split('\n').length >= 3), JSON.stringify((view.changelog || {}).text || '').slice(0, 80));
  // v1.5.8 纠偏（r83）：首屏只给「新版本号 + 简略更新内容」，完整日志默认收起
  t('B 首屏简略更新内容已显示且非整段日志', !!(view.summary && view.summary.text && view.summary.text.length > 0
    && view.summary.text.indexOf('\n') < 0 && view.summary.text.length <= 130
    && view.summary.text !== view.changelog.text), JSON.stringify(view.summary || '').slice(0, 120));
  t('B 简略内容不含版本号标题行', !!(view.summary && !/^v?\d+(\.\d+)/.test(String(view.summary.text).trim()) === true), JSON.stringify((view.summary || {}).text || ''));
  t('B 完整更新日志默认折叠', view.logOpen === false, 'logOpen=' + view.logOpen);
  t('B 安装包信息含文件名与体积', !!(view.pkgInfo && view.pkgInfo.text.indexOf(PKG_NAME) >= 0 && /MB|KB|B/.test(view.pkgInfo.text)), JSON.stringify(view.pkgInfo));
  t('B 状态行为发现新版本提示', !!(view.status && view.status.text.indexOf('发现新版本') >= 0), JSON.stringify(view.status));
  t('B 更新区块已展开、错误框隐藏', view.boxHidden === false && !!(view.err && view.err.hidden === true), 'boxHidden=' + view.boxHidden + ' errHidden=' + (view.err && view.err.hidden));
  t('B 立即更新按钮可见可用', !!(view.updateBtn && view.updateBtn.hidden === false && view.updateBtn.disabled === false), JSON.stringify(view.updateBtn));
  t('B 有更新时更新区块与版本对比、本次更新框均真的渲染', view.boxDisplay !== 'none' && view.boxShown === true && view.curVerShown === true && view.summaryShown === true,
    'box=' + view.boxDisplay + '/' + view.boxShown + ' curVer=' + view.curVerShown + ' summary=' + view.summaryShown);
  }

  const img = await win.webContents.capturePage();
  const png = path.join(shotDir, 'update-window-' + SCENARIO + '.png');
  fs.writeFileSync(png, img.toPNG());
  const sz = img.getSize();
  const ratioOk = Math.abs(sz.width / sz.height - 580 / 480) < 0.02;
  t('C 更新窗整页截图取证成功（物理像素含缩放，与 580x480 同比例）', fs.existsSync(png) && fs.statSync(png).size > 3000 && sz.width >= 580 && sz.height >= 480 && ratioOk, sz.width + 'x' + sz.height + ' bytes=' + (fs.existsSync(png) ? fs.statSync(png).size : 0));

  /* ---------------- 点击「立即更新」→ 下载失败 ---------------- */
  const winCountBefore = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length;
  if (!IS_RESULT_ONLY && !IS_INTERRUPTED) {
  await win.webContents.executeJavaScript("document.getElementById('updateBtn').click()");
  const after = await waitFor(async () => {
    const v = await win.webContents.executeJavaScript(
      "(function(){var s=document.getElementById('statusText');var e=document.getElementById('errorBox');var b=document.getElementById('updateBtn');var r=document.getElementById('retryBtn');var p=document.getElementById('progressWrap');return {status:s?s.textContent:'',statusCls:s?s.className:'',errHidden:e?e.hidden:true,errText:e?e.textContent:'',btnText:b?b.textContent:'',btnDisabled:b?b.disabled:true,btnHidden:b?b.hidden:true,retryVisible:r?r.hidden===false:false,retryText:r?r.textContent:'',retryCls:r?r.className:'',progressVisible:p?p.hidden===false:false,progressText:(document.getElementById('progressText')||{}).textContent||''};})()"
    );
    return v && v.status && !/^正在/.test(v.status) && (v.errHidden === false || v.status.indexOf('已准备好更新') >= 0) ? v : null;
  }, 90000, 400);

  t('D 点击后立即进入下载状态并最终落到结果态', !!after, JSON.stringify(after));
  if (after) {
    // bad 场景 setup 404（零字节）→「下载中断（未收到数据）」；trunc 场景收到 1000 字节就断 →「下载中断，已下 1.0 KB，可继续」。
    // 两种情况都属于 phase=空、有/无字节两条分支，绝不能回到旧的「下载不完整」一句糊住。
    t('D 失败提示写在窗内且按 phase 分派（下载中断 + 已下体积/未收到数据）',
      after.status.indexOf('下载中断') >= 0 && /未收到数据|可继续/.test(after.status) && after.status.indexOf('下载不完整') < 0,
      after.status + ' | err=' + String(after.errText).slice(0, 80));
    t('D 状态行带 error 样式（温和提示，不是弹窗）', /error/.test(after.statusCls), after.statusCls);
    t('D 窗内错误说明有具体原因', after.errHidden === false && String(after.errText).length > 0, JSON.stringify(after.errText));
    t('D 下载阶段不弹退出提示、不关主程序（状态行无「关闭」类要求）', /关闭桌面悬浮歌词|需要退出/.test(after.status) === false, after.status);
    t('D 提供【重试】按钮（校验失败可原地续传重试）', after.retryVisible === true, JSON.stringify({ retry: after.retryVisible, status: after.status }));
    t('D v1.8.7 失败态单主按钮：updateBtn 隐藏，retryBtn 主按钮可见且文案为【重试下载】/【继续下载】',
      after.btnHidden === true && after.retryVisible === true && /重试下载|继续下载/.test(String(after.retryText)) && /primary/.test(String(after.retryCls)),
      JSON.stringify({ t: after.btnText, h: after.btnHidden, retry: [after.retryVisible, after.retryText, after.retryCls] }));
    t('D 失败后进度条收起', after.progressVisible === false, 'progressVisible=' + after.progressVisible + ' text=' + after.progressText);
  }
  }

  /* -------- latest 场景第二阶段：清单改指 404 后点【检查更新】→ 检查失败态 -------- */
  if (IS_RESULT_ONLY) {
    failNextManifest = true;
    await win.webContents.executeJavaScript("document.getElementById('recheckBtn').click()");
    const bad = await waitFor(async () => {
      const v = await win.webContents.executeJavaScript(
        "(function(){var s=document.getElementById('statusText');var e=document.getElementById('errorBox');var o=document.getElementById('openPageBtn');var b=document.getElementById('updateBox');return {status:s?s.textContent:'',errHidden:e?e.hidden:true,errText:e?e.textContent:'',errDisplay:e?getComputedStyle(e).display:'',openVisible:o?o.hidden===false:false,boxDisplay:b?getComputedStyle(b).display:''};})()"
      );
      return v && v.status && v.status.indexOf('检查更新失败') >= 0 ? v : null;
    }, 30000, 400);
    t('D 清单不可用时状态行提示检查更新失败', !!bad, JSON.stringify(bad));
    if (bad) {
      t('D 检查失败态更新区块计算样式仍为 none（不残留 -- → --）', bad.boxDisplay === 'none', 'boxDisplay=' + bad.boxDisplay);
      t('D 检查失败态窗内给出具体原因', bad.errHidden === false && String(bad.errText).length > 0 && bad.errDisplay !== 'none', JSON.stringify(bad));
      t('D 检查失败态显示【打开发布页】出口', bad.openVisible === true, JSON.stringify(bad));
    }
  }

  const winCountAfter = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length;
  t('E 未新增任何窗口（无原生错误对话框）', winCountAfter === winCountBefore, winCountBefore + ' -> ' + winCountAfter);
  t('E 更新窗仍在（用户可继续操作或稍后再说）', !!findUpdateWindow());
  t('E 悬浮主窗仍在（App 正常使用）', !!findFloatWindow());

  const exeStatAfter = fs.statSync(process.execPath);
  t('F 主程序文件未被写入（大小与 mtime 不变）', exeStatAfter.size === exeStatBefore.size && exeStatAfter.mtimeMs === exeStatBefore.mtimeMs, exeStatBefore.size + '/' + exeStatAfter.size);

  const newTemp = fs.readdirSync(os.tmpdir()).filter((f) => !tempBefore.has(f) && /^dfl-/.test(f));
  t('F 未在系统临时目录顶层乱建 dfl-* 目录', newTemp.length === 0, newTemp.join(','));

  const keptNew = diffPackages(keptBefore, updTemp);
  t('F 校验失败不静默删临时件（保留件 ≤1 件，供【重试】复用）', keptNew.length <= 1, keptNew.join(',') || '本次未落保留件');
  if (keptNew.length === 1) {
    const kp = path.join(updTemp, keptNew[0]);
    t('F 保留件可读且非零字节', fs.existsSync(kp) && fs.statSync(kp).size > 0, keptNew[0] + ' size=' + (fs.existsSync(kp) ? fs.statSync(kp).size : 'N/A'));
  } else {
    lines.push('  [INFO] 本场景新增保留件 ' + keptNew.length + ' 件（≤1 即符合 v1.5.8 保留口径）');
  }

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
