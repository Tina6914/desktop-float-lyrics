'use strict';

/**
 * v1.8.7「更新窗交互与布局」自测（Electron）
 *
 * 走真实 main.js 链路：假源清单（镜像形态 URL：/proxy/https://github.com/…version.json）→ 自动检查 →
 * 更新窗进入「发现新版本」态，然后按 L1–L8 逐条验证。
 *
 *   L1 FAILED（manifest / delta / download 无字节）→ 单主按钮【重试下载】（retryBtn, primary），updateBtn 隐藏
 *   L2 FAILED（download 且 loadedBytes>0）→【继续下载】；红框文案同源出现【继续下载】
 *   L3 FAILED（phase=install）→ 单主按钮【立即更新】（updateBtn, primary），retryBtn 隐藏
 *   L4 每个可见 .btn 不折字（scrollWidth/scrollHeight 不超），.foot-right 允许折行（flex-wrap=wrap）
 *   L5 镜像源生效：update:open-releases 返回镜像前缀 + releases/latest；复制下载链接为镜像前缀
 *   L6 无更新任务（官方回落）：update:open-releases 返回官方 releases/latest
 *   L7 M19：UP_TO_DATE / CHECK_FAILED 挂 compact 且内容垂直居中；HAS_UPDATE 不挂 compact 顶对齐
 *   L8 M20：官方态来源行「官方服务器 · github.com」；镜像态仍「国内镜像 · gh-proxy.com」
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-update-layout-187.js
 * 全程独立临时 userData，不读写真实 %APPDATA%\desktop-float-lyrics。
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

const LATEST = '9999.0.0';
const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-u187-ud-'));
const shotDir = path.join(ROOT, '测试文件夹', 'shots-187');
fs.mkdirSync(shotDir, { recursive: true });
const RESULT = path.join(shotDir, 'ui-187-result.txt');

const { app, BrowserWindow, shell } = require('electron');
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');
// 自测里只取 openReleases 返回的地址，不真的打开系统浏览器
shell.openExternal = () => Promise.resolve();

const PORT = 8803;
const PKG = Buffer.alloc(2 * 1024 * 1024, 5);
const PKG_SHA = crypto.createHash('sha256').update(PKG).digest('hex');
const PACK_SIZE = 2713;
const PACK_SHA = crypto.createHash('sha256').update(Buffer.alloc(PACK_SIZE, 9)).digest('hex');
const CHANGELOG =
  'v' + LATEST + ' 更新窗布局自测\n1. 失败态只给一个主按钮；\n2. 按钮不折字；\n3. 兜底入口按生效源取址；\n4. 无更新页垂直居中。';

let pass = 0;
let fail = 0;
const lines = [];

function t(name, cond, extra) {
  if (cond) {
    pass++;
    lines.push('  [OK] ' + name);
  } else {
    fail++;
    lines.push('  [NG] ' + name + (extra ? '  [' + String(extra).slice(0, 240) + ']' : ''));
  }
  flush();
}

function flush() {
  try {
    fs.writeFileSync(
      RESULT,
      ['场景=ui-187 结果：通过 ' + pass + ' / 失败 ' + fail, 'userData=' + tempUserData, 'shots=' + shotDir]
        .concat(lines)
        .join('\n') + '\n',
      'utf8'
    );
  } catch (_) {
    /* ignore */
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs, stepMs) {
  const end = Date.now() + (Number(timeoutMs) || 15000);
  const st = Number(stepMs) || 250;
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

/* ---------------- 假更新源（镜像形态 URL 的清单；其余路径一律 404） ---------------- */
const reqLog = [];
const server = http.createServer((req, res) => {
  const p = String(req.url || '').split('?')[0];
  reqLog.push(req.method + ' ' + p);
  if (req.method === 'GET' && /\/version\.json$/.test(p)) {
    const manifest = {
      version: LATEST,
      changelog: CHANGELOG,
      summary: '更新窗布局自测：只下载变化部分。',
      setupPath: 'setup.bin',
      fileSize: PKG.length,
      sha256: PKG_SHA,
      packPath: 'pack-' + LATEST + '.json',
      packSize: PACK_SIZE,
      packSha256: PACK_SHA,
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(manifest));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('no route');
});

/* ---------------- 隔离设置（必须在 require main.js 之前落盘） ---------------- */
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

server.listen(PORT, '127.0.0.1', () => {
  lines.push('  假更新源已监听 127.0.0.1:' + PORT);
});
// 镜像形态：前缀 + https://github.com/… （M15 按此判镜像前缀）
const SRC_URL =
  'http://127.0.0.1:' + PORT + '/proxy/https://github.com/Tina6914/desktop-float-lyrics/releases/download/v' + LATEST + '/version.json';
process.env.UPDATE_SOURCE_URL = SRC_URL;
require('../main.js');

const OFFICIAL_PAGE = 'https://github.com/Tina6914/desktop-float-lyrics/releases/latest';
const MIRROR_PREFIX = 'http://127.0.0.1:' + PORT + '/proxy/https://github.com/';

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
  lines.push('  本地版本(本运行环境)=' + app.getVersion() + ' 清单版本=' + LATEST + ' 假源=' + SRC_URL);
  await delay(1500);

  const win = await waitFor(findUpdateWindow, 20000, 300);
  t('A 更新窗出现（真实 main.js + 假源镜像形态清单）', !!win, 'serverRequests=' + (reqLog.length ? reqLog.join(',') : '一条都没收到'));
  if (!win) return;
  t('A 悬浮主窗同时存在', !!findFloatWindow());

  const exec = (code) => win.webContents.executeJavaScript(code);

  const settled = await waitFor(async () => {
    const s = await exec("(function(){var e=document.getElementById('statusText');return (e&&e.textContent)||'';})()");
    return /发现新版本/.test(String(s)) ? String(s) : null;
  }, 20000, 300);
  t('A 真实链路完成检查并进入「发现新版本」态', !!settled, settled || '未进入结果态');
  if (!settled) return;

  // 保存真实结果与来源快照，后面的合成渲染用它们复原
  await exec(
    "(function(){window.__real=lastResult;window.__snapSrc={text:els.sourcePath.textContent,title:els.sourcePath.title,btext:els.sourceBadge.textContent,bhidden:els.sourceBadge.hidden};" +
      'window.__snapBtn=function(){var ids=["openInstallerBtn","openPageBtn","copyLinkBtn","laterBtn","retryBtn","updateBtn"];var out={};' +
      'ids.forEach(function(id){var e=document.getElementById(id);out[id]={hidden:e.hidden,text:e.textContent,cls:e.className};});' +
      'out.primaryVisible=Array.prototype.slice.call(document.querySelectorAll(".foot-right .btn.primary")).filter(function(b){return b.getClientRects().length>0;}).length;' +
      'out.visibleIds=ids.filter(function(id){var e=document.getElementById(id);return e.getClientRects().length>0;});return out;};return true;})()'
  );

  /* ---------------- L6：无更新任务时 openReleases 回落官方 ---------------- */
  const l6 = await exec('window.lyricsAPI.update.openReleases()');
  t('L6 无生效源（无更新任务）→ 打开发布页地址回官方 releases/latest', !!(l6 && l6.ok && l6.url === OFFICIAL_PAGE), JSON.stringify(l6));

  /* ---------------- L8：官方态 / 镜像态来源行（M20） ---------------- */
  const l8 = await exec(
    "(function(){function read(){var p=els.sourcePath;return {text:p.textContent,title:p.title};}" +
      "renderSourceMeta({currentVersion:'1.8.6',mode:'installer',sourceKind:'remote',sourceName:'official',sourceLabel:'官方源',sourceUrl:'https://github.com/Tina6914/desktop-float-lyrics/releases/download/v9.9.9/version.json'});" +
      'var a=read();' +
      "renderSourceMeta({currentVersion:'1.8.6',mode:'installer',sourceKind:'remote',sourceName:'gh-proxy.com',sourceLabel:'国内镜像 gh-proxy.com：',sourceUrl:'https://gh-proxy.com/https://github.com/Tina6914/desktop-float-lyrics/releases/download/v9.9.9/version.json'});" +
      'var b=read();return {a:a,b:b};})()'
  );
  t('L8 官方态来源行统一为「官方服务器 · github.com」', l8.a.text === '官方服务器 · github.com' && /^https:\/\/github\.com\//.test(String(l8.a.title)), JSON.stringify(l8.a));
  t('L8 镜像态仍两段式「国内镜像 · gh-proxy.com」', l8.b.text === '国内镜像 · gh-proxy.com', JSON.stringify(l8.b));
  await exec(
    "(function(){var s=window.__snapSrc;els.sourcePath.textContent=s.text;els.sourcePath.title=s.title;els.sourceBadge.textContent=s.btext;els.sourceBadge.hidden=s.bhidden;return true;})()"
  );

  /* ---------------- L1：FAILED 单主按钮（manifest / delta / download 无字节） ---------------- */
  for (const arr of [['manifest', 0], ['delta', 0], ['download', 0]]) {
    const l1 = await exec(
      "(function(){enterFailed({ok:false,phase:'" + arr[0] + "',loadedBytes:" + arr[1] + ",message:'下载/检查失败'});return window.__snapBtn();})()"
    );
    t('L1 失败态（' + arr[0] + (arr[0] === 'download' ? ' 无字节' : '') + '）只给一个主按钮：retryBtn【重试下载】primary、updateBtn 隐藏',
      l1.retryBtn.hidden === false && l1.retryBtn.text === '重试下载' && /primary/.test(l1.retryBtn.cls) &&
        l1.updateBtn.hidden === true && l1.primaryVisible === 1,
      JSON.stringify({ retry: [l1.retryBtn.hidden, l1.retryBtn.text, l1.retryBtn.cls], updHidden: l1.updateBtn.hidden, prim: l1.primaryVisible }));
  }

  /* ---------------- L2：download 且 loadedBytes>0 → 继续下载 ---------------- */
  const l2 = await exec(
    "(function(){enterFailed({ok:false,phase:'download',loadedBytes:204800,message:'下载中断'});var e=document.getElementById('errorBox');var b=window.__snapBtn();return {b:b,err:e.textContent};})()"
  );
  t('L2 有已下字节：主按钮文案【继续下载】，updateBtn 隐藏', l2.b.retryBtn.hidden === false && l2.b.retryBtn.text === '继续下载' && l2.b.updateBtn.hidden === true && l2.b.primaryVisible === 1,
    JSON.stringify({ retry: [l2.b.retryBtn.hidden, l2.b.retryBtn.text], updHidden: l2.b.updateBtn.hidden }));
  t('L2 红框文案与主按钮同源：出现【继续下载】、不出现【重试下载】', l2.err.indexOf('【继续下载】') >= 0 && l2.err.indexOf('【重试下载】') < 0, l2.err.slice(0, 120));

  /* ---------------- L4：可见按钮不折字、按钮组允许折行 ---------------- */
  const l4 = await exec(
    "(function(){var list=Array.prototype.slice.call(document.querySelectorAll('.btn')).filter(function(b){return b.getClientRects().length>0;});" +
      'var bad=[];list.forEach(function(b){if(b.scrollWidth>b.clientWidth+1||b.scrollHeight>b.clientHeight+1)bad.push(b.id+":"+b.scrollWidth+"/"+b.clientWidth+","+b.scrollHeight+"/"+b.clientHeight);});' +
      "var fr=document.querySelector('.foot-right');var cs=getComputedStyle(fr);var btn=document.getElementById('retryBtn');var bs=getComputedStyle(btn);" +
      'return {count:list.length,bad:bad,wrap:cs.flexWrap,justify:cs.justifyContent,whiteSpace:bs.whiteSpace};})()'
  );
  t('L4 可见按钮都不折字/不挤压（scrollWidth≤clientWidth、scrollHeight≤clientHeight）', l4.bad.length === 0 && l4.count >= 3, 'count=' + l4.count + ' bad=' + JSON.stringify(l4.bad));
  t('L4 按钮组允许折行（flex-wrap=wrap）且靠右', l4.wrap === 'wrap' && l4.justify === 'flex-end', l4.wrap + '/' + l4.justify);
  t('L4 按钮文字不折行（white-space=nowrap）', l4.whiteSpace === 'nowrap', l4.whiteSpace);

  /* ---------------- L3：phase=install → 立即更新 ---------------- */
  const l3 = await exec(
    "(function(){enterFailed({ok:false,phase:'install',loadedBytes:204800,message:'安装没能启动'});return window.__snapBtn();})()"
  );
  t('L3 install 失败：主按钮为 updateBtn【立即更新】primary、retryBtn 隐藏',
    l3.updateBtn.hidden === false && l3.updateBtn.text === '立即更新' && /primary/.test(l3.updateBtn.cls) &&
      l3.retryBtn.hidden === true && l3.primaryVisible === 1,
    JSON.stringify({ upd: [l3.updateBtn.hidden, l3.updateBtn.text, l3.updateBtn.cls], retryHidden: l3.retryBtn.hidden, prim: l3.primaryVisible }));

  /* ---------------- L7：M19 compact 垂直居中 ---------------- */
  const l7a = await exec(
    "(function(){renderResult({ok:true,hasUpdate:false,latestVersion:'9.9.9',currentVersion:'1.8.6',mode:'installer',sourceKind:'remote',sourceName:'official',sourceLabel:'官方源',sourceUrl:'https://github.com/x/version.json'});" +
      "var body=document.querySelector('main.body');var s=document.getElementById('statusText');var n=document.getElementById('statusNote');" +
      'var br=body.getBoundingClientRect();var sr=s.getBoundingClientRect();var nr=n.getBoundingClientRect();' +
      'var blockMid=(sr.top+nr.bottom)/2;var bodyMid=br.top+br.height/2;' +
      'return {compact:body.classList.contains("compact"),diff:Math.round((blockMid-bodyMid)*10)/10,br:[br.top,br.height],sr:[sr.top,sr.height],nr:[nr.top,nr.height]};})()'
  );
  t('L7 无更新态挂 compact', l7a.compact === true, JSON.stringify(l7a));
  t('L7 无更新态内容块垂直居中（中心偏差 ≤ 2px）', Math.abs(l7a.diff) <= 2, 'diff=' + l7a.diff + ' ' + JSON.stringify({ b: l7a.br, s: l7a.sr, n: l7a.nr }));

  const shotA = path.join(shotDir, 'update-187-up-to-date.png');
  const imgA = await win.webContents.capturePage();
  fs.writeFileSync(shotA, imgA.toPNG());
  t('L7 无更新态整页截图取证', fs.existsSync(shotA) && fs.statSync(shotA).size > 3000, 'bytes=' + (fs.existsSync(shotA) ? fs.statSync(shotA).size : 0));

  const l7b = await exec(
    "(function(){renderResult({ok:false,message:'所有更新源都不可用'});var body=document.querySelector('main.body');var c=body.classList.contains('compact');" +
      'renderResult(window.__real);var body2=document.querySelector("main.body");var s2=document.getElementById("statusText").getBoundingClientRect();var b2=body2.getBoundingClientRect();' +
      'return {checkFailedCompact:c,hasUpdateCompact:body2.classList.contains("compact"),hasUpdateTop:Math.round(s2.top-b2.top)};})()'
  );
  t('L7 检查失败态也挂 compact；发现新版本态不挂且顶对齐', l7b.checkFailedCompact === true && l7b.hasUpdateCompact === false && l7b.hasUpdateTop >= 0 && l7b.hasUpdateTop <= 24,
    JSON.stringify(l7b));

  /* ---------------- L5：镜像源生效 → 兜底入口走镜像前缀（真实 apply 失败后） ---------------- */
  await exec("(function(){window.__real=lastResult;document.getElementById('updateBtn').click();return true;})()");
  const failed = await waitFor(async () => {
    const v = await exec(
      "(function(){var s=document.getElementById('statusText');var e=document.getElementById('errorBox');var b=window.__snapBtn();return {status:s?s.textContent:'',err:e?e.textContent:'',retry:[b.retryBtn.hidden,b.retryBtn.text],updHidden:b.updateBtn.hidden,prim:b.primaryVisible,view:viewMode};})()"
    );
    return v && v.status && /下载中断|下载/.test(v.status) && v.view === 'failed' ? v : null;
  }, 90000, 500);
  t('L5 真实 apply 失败进入 FAILED（单主按钮、重试下载）', !!failed && failed.updHidden === true && failed.retry[0] === false && failed.prim === 1, JSON.stringify(failed));
  if (failed) {
    const shotB = path.join(shotDir, 'update-187-failed.png');
    const imgB = await win.webContents.capturePage();
    fs.writeFileSync(shotB, imgB.toPNG());
    t('L5 失败态整页截图取证', fs.existsSync(shotB) && fs.statSync(shotB).size > 3000, 'bytes=' + (fs.existsSync(shotB) ? fs.statSync(shotB).size : 0));
  }

  const l5 = await exec(
    "(async function(){var api=window.lyricsAPI.update;var o=await api.openReleases();var c=await api.copyDownloadUrl();return {open:o,copy:c};})()"
  );
  t('L5 镜像生效：打开发布页 = 镜像前缀 + releases/latest',
    !!(l5.open && l5.open.url && l5.open.url.indexOf(MIRROR_PREFIX) === 0 && /\/releases\/latest$/.test(l5.open.url)),
    JSON.stringify(l5.open));
  t('L5 镜像生效：复制下载链接以镜像前缀开头', !!(l5.copy && l5.copy.ok && String(l5.copy.url).indexOf(MIRROR_PREFIX) === 0), JSON.stringify(l5.copy));

  /* ---------------- 收尾：窗口与主程序状态 ---------------- */
  t('Z 更新窗仍在（用户可继续操作）', !!findUpdateWindow());
  t('Z 悬浮主窗仍在', !!findFloatWindow());
}

app.whenReady().then(() => {
  setTimeout(() => {
    lines.push('  [STOP] watchdog 触发：用例超过 240s 未结束');
    flush();
    app.exit(2);
  }, 240000);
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
      lines.push('  [STOP] 用例异常中断：' + (err && err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : String(err)));
      flush();
      app.exit(1);
    });
});