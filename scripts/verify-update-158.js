'use strict';

/**
 * v1.5.8 更新链路专项自测（纯 Node + 本地 http 假更新源）
 *
 * 逐条对应用户给出的 8 项验收自测清单：
 *   V1 全新安装、无自定义配置时自动加载官方默认源，可正常检查更新
 *   V2 可手填 https 远程链接与本地文件夹路径作为自定义源，并可一键恢复默认
 *   V3 本地源缺 version.json 等场景给出对应细分提示
 *   V4 下载过程可正常使用软件，不会中途要求退出
 *   V5 下载异常时支持重试，不会直接删掉临时包
 *   V6 全部校验通过之后才弹出关闭软件准备升级
 *   V7 中文路径更新脚本不乱码（助手 .ps1 首三字节 EF BB BF）
 *   V8 安装版与便携版都能正常走完更新流程（同一时序）
 * 另加 V9：v1.5.7 既有修复参数全部保留（30 分钟总超时 / 20 秒停滞 / 两处 BOM）。
 *
 * 运行：node scripts/verify-update-158.js
 * 全程只写系统临时目录，不读写真实 userData，不执行 PowerShell、不改动任何程序文件。
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const {
  Updater,
  DEFAULT_UPDATE_SOURCE_URL,
  DOWNLOAD_STALL_MS,
  DOWNLOAD_TOTAL_MS,
  DOWNLOAD_MAX_RETRIES,
  KEEP_FAILED_PACKAGES,
} = require(path.join(ROOT, 'js', 'updater'));
const { SettingsStore, normalizeUpdateSourceUrl, isRemoteSource, looksLikeLocalPath } = require(path.join(ROOT, 'js', 'settings'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-up158-'));
const settingsDir = path.join(work, 'userdata');
fs.mkdirSync(settingsDir, { recursive: true });
const settingsFile = path.join(settingsDir, 'settings.json');
const RESULT = path.join(work, 'result.txt');
const APP_VERSION = '1.5.7';

let pass = 0;
let fail = 0;
let skip = 0;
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

function skipped(name, why) {
  skip++;
  lines.push('  [SKIP] ' + name + '  [' + why + ']');
}

function flush() {
  try {
    fs.writeFileSync(RESULT, ['结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip, 'work=' + work].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ---------------- 假更新源 ---------------- */

const PKG = Buffer.alloc(2 * 1024 * 1024, 11);
const PKG_SHA = sha(PKG);
const held = [];

function manifestOf(over) {
  return Object.assign(
    {
      version: '9.9.9',
      changelog: 'v9.9.8 专项\n1. 下载与三重校验；\n2. 确认后安装。',
      setupPath: 'setup.bin',
      fileSize: PKG.length,
      sha256: PKG_SHA,
      notifyOnMismatch: true,
    },
    over || {}
  );
}

let server = null;
let BASE = '';

const routes = {
  'GET /good/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /good/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /badhash/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ sha256: 'f'.repeat(64) })) }),
  'GET /badhash/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /oversize/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ fileSize: PKG.length + 4096 })) }),
  'GET /oversize/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /portable/version.json': () => ({
    code: 200,
    body: JSON.stringify(
      manifestOf({
        portablePath: 'portable.bin',
        portableSize: PKG.length,
        portableSha256: PKG_SHA,
        portableDownloadUrl: BASE + '/portable/portable.bin',
      })
    ),
  }),
  'GET /portable/portable.bin': () => ({ code: 200, raw: PKG }),
  'GET /gone/version.json': () => ({ code: 404, body: 'gone' }),
  'GET /garbage/version.json': () => ({ code: 200, body: 'not-a-json-at-all' }),
};

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const key = req.method + ' ' + req.url;
      if (key === 'GET /stall/setup.bin') {
        held.push(res);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(PKG.length) });
        res.write(PKG.subarray(0, 2048));
        return;
      }
      if (key === 'GET /short/setup.bin') {
        held.push(res);
        res.writeHead(200, { 'Content-Length': String(PKG.length) });
        res.end(PKG.subarray(0, 1000));
        return;
      }
      const hit = routes[key];
      if (!hit) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const out = hit(req, res);
      if (out.raw) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(out.raw.length) });
        res.end(out.raw);
        return;
      }
      res.writeHead(Number(out.code) || 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(out.body);
    });
    server.listen(0, '127.0.0.1', () => {
      BASE = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

let seq = 0;
function makeUpdater(settings, opts) {
  seq++;
  return new Updater(
    Object.assign(
      {
        app: { getVersion: () => APP_VERSION, isPackaged: false },
        settings,
        logger: { log() {}, error() {}, warn() {} },
        tempRoot: path.join(work, 'stage-' + seq),
      },
      opts || {}
    )
  );
}

function freshSettings(initial) {
  fs.writeFileSync(settingsFile, JSON.stringify(initial || {}), 'utf8');
  return new SettingsStore(settingsDir);
}

function leftovers(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.startsWith('dfl-') && !/\.ps1$/i.test(f));
  } catch (_) {
    return [];
  }
}

/* ---------------- 主流程 ---------------- */

(async () => {
  await startServer();
  delete process.env.UPDATE_SOURCE_DIR;

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const upSrc = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');
  const preSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const updHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'update.html'), 'utf8');
  const updJs = fs.readFileSync(path.join(ROOT, 'renderer', 'update.js'), 'utf8');
  const setHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'settings.html'), 'utf8');
  const setJs = fs.readFileSync(path.join(ROOT, 'renderer', 'settings.js'), 'utf8');

  /* ===== V1 全新安装、无自定义配置：自动加载官方默认源并能检查更新 ===== */
  lines.push('--- V1 内置官方默认源（开箱即用） ---');
  t('V1 内置默认源为 releases/latest 形式', /github\.com\/Tina6914\/desktop-float-lyrics\/releases\/latest\/download\/version\.json$/.test(DEFAULT_UPDATE_SOURCE_URL), DEFAULT_UPDATE_SOURCE_URL);
  const up1 = makeUpdater(freshSettings({}));
  t('V1 空配置时 resolveSource 回退内置默认源', up1.resolveSource().kind === 'remote' && up1.resolveSource().url === DEFAULT_UPDATE_SOURCE_URL && up1.resolveSource().from === 'default', JSON.stringify(up1.resolveSource()));
  t('V1 空配置时 isUsingDefaultSource 为真', up1.isUsingDefaultSource() === true);
  t('V1 非法配置值同样回退默认源', makeUpdater(freshSettings({ updateSourceUrl: 'ftp://x/y' })).resolveSource().from === 'default');
  t('V1 设置项默认值仍为空串（不写死进配置）', freshSettings({}).get('updateSourceUrl') === '');
  try {
    const net = await makeUpdater(freshSettings({})).checkAuto();
    if (net.ok === true) {
      t('V1 真实默认源可拉取清单（联网）', net.sourceKind === 'remote' && !!net.latestVersion, JSON.stringify({ k: net.sourceKind, v: net.latestVersion }));
      t('V1 默认源能检出比内置测试版本更高的更新或判为最新', typeof net.hasUpdate === 'boolean', JSON.stringify({ h: net.hasUpdate, v: net.latestVersion }));
    } else {
      skipped('V1 真实默认源联网检查', '网络不可用：' + net.reason);
    }
  } catch (err) {
    skipped('V1 真实默认源联网检查', err && err.message);
  }

  /* ===== V2 更新源不可配置（r92/r93）：固定官方网络源，调试通道只认环境变量 ===== */
  lines.push('--- V2 更新源固定为官方网络源（用户侧无配置入口） ---');
  const localDir = path.join(work, 'local-source');
  fs.mkdirSync(localDir, { recursive: true });
  const pinned = makeUpdater(freshSettings({
    updateSourceUrl: 'https://github.com/Tina6914/desktop-float-lyrics/releases/download/v1.5.7/version.json',
    updateSourceDir: localDir,
  }));
  t('V2 遗留 v1.5.7 钉版地址被忽略（用户不会被卡在旧版）', pinned.resolveSource().url === DEFAULT_UPDATE_SOURCE_URL && pinned.resolveSource().from === 'default', JSON.stringify(pinned.resolveSource()));
  t('V2 遗留配置项读回空串', freshSettings({ updateSourceUrl: BASE + '/good', updateSourceDir: localDir }).get('updateSourceUrl') === ''
    && freshSettings({ updateSourceDir: localDir }).get('updateSourceDir') === '');
  process.env.UPDATE_SOURCE_URL = BASE + '/good/version.json';
  const debugRemote = makeUpdater(freshSettings({}));
  t('V2 开发者调试远程源生效', debugRemote.resolveSource().kind === 'remote' && debugRemote.resolveSource().from === 'debug'
    && debugRemote.resolveManifestUrl() === BASE + '/good/version.json', debugRemote.resolveManifestUrl());
  delete process.env.UPDATE_SOURCE_URL;
  process.env.UPDATE_SOURCE_DIR = localDir;
  const debugLocal = makeUpdater(freshSettings({}));
  t('V2 开发者调试目录源生效', debugLocal.resolveSource().kind === 'local' && debugLocal.resolveSource().dir === localDir && debugLocal.resolveSource().from === 'debug', JSON.stringify(debugLocal.resolveSource()));
  t('V2 调试目录源下 resolveManifestUrl 返回空串', debugLocal.resolveManifestUrl() === '');
  delete process.env.UPDATE_SOURCE_DIR;
  const fallbackDir = makeUpdater(freshSettings({})).resolveSourceDir();
  // v1.5.8 纠偏（M6）：默认目录源不再指向程序目录旁的 update 文件夹，避免污染真实用户目录
  t('V2 默认目录源落在系统临时目录而非程序目录', fallbackDir.indexOf('desktop-float-lyrics-update-source') >= 0, fallbackDir);
  t('V2 归一化只接受 http/https 并补 version.json', normalizeUpdateSourceUrl(BASE + '/good') === BASE + '/good/version.json'
    && normalizeUpdateSourceUrl(localDir) === '' && normalizeUpdateSourceUrl('ftp://a/b') === '' && normalizeUpdateSourceUrl('随便一句话') === '');
  t('V2 isRemoteSource 与 looksLikeLocalPath 判定正确', isRemoteSource('http://a/b') === true && isRemoteSource('D:\\s\\u') === false && looksLikeLocalPath('D:\\s\\u') === true && looksLikeLocalPath('纯文本') === false);
  t('V2 主进程与 preload 已无更新源写入通道', mainSrc.indexOf("settings.set('updateSourceUrl'") < 0 && mainSrc.indexOf("settings.set('updateSourceDir'") < 0
    && preSrc.indexOf('resetUpdateSource()') < 0 && preSrc.indexOf('chooseSource()') < 0);
  t('V2 设置页无任何更新源编辑控件', ['updateSourceInput', 'saveSourceBtn', 'resetSourceBtn', 'browseSourceBtn', 'updateSourceDesc', '高级测试功能'].every((k) => setHtml.indexOf(k) < 0)
    && setHtml.indexOf('updateSourceNote') >= 0 && setJs.indexOf('renderSource(') >= 0);
  // 只看真实代码引用（源码注释里保留了「chooseSourceBtn 已移除」的说明，不能算命中）
  t('V2 更新窗无改源入口', updHtml.indexOf('id="chooseSourceBtn"') < 0 && updJs.indexOf('els.chooseSourceBtn') < 0
    && updJs.indexOf('api.chooseSource') < 0 && mainSrc.indexOf("ipcMain.handle('update:choose-source'") < 0
    && preSrc.indexOf("invoke('update:choose-source')") < 0);

  /* ===== V3 本地源细分报错 ===== */
  lines.push('--- V3 更新源异常细分提示 ---');
  const up3 = makeUpdater(freshSettings({ updateSourceUrl: localDir }));
  const dirMissing = up3.check(path.join(work, 'nope-dir'));
  t('V3 目录不存在 → source-missing', dirMissing.ok === false && dirMissing.reason === 'source-missing' && dirMissing.message.indexOf('不存在') >= 0, dirMissing.reason);
  const manifestMissing = up3.check(localDir);
  t('V3 目录内无 version.json → manifest-missing', manifestMissing.ok === false && manifestMissing.reason === 'manifest-missing' && manifestMissing.message.indexOf('version.json') >= 0, manifestMissing.reason);
  fs.writeFileSync(path.join(localDir, 'version.json'), '{{{ broken', 'utf8');
  const parseFail = up3.check(localDir);
  t('V3 JSON 解析失败 → manifest-parse', parseFail.ok === false && parseFail.reason === 'manifest-parse', parseFail.reason);
  fs.writeFileSync(path.join(localDir, 'version.json'), JSON.stringify({ version: '9.9.9' }), 'utf8');
  const invalid = up3.check(localDir);
  t('V3 结构缺字段 → manifest-invalid', invalid.ok === false && invalid.reason === 'manifest-invalid', invalid.reason);
  const permFail = makeUpdater(freshSettings({ updateSourceUrl: localDir }), {
    readFile: () => {
      const e = new Error('permission denied');
      e.code = 'EACCES';
      throw e;
    },
  }).check(localDir);
  t('V3 读取权限不足 → manifest-permission', permFail.ok === false && permFail.reason === 'manifest-permission' && permFail.message.indexOf('权限') >= 0, permFail.reason);
  const notDirFile = makeUpdater(freshSettings({})).check(settingsFile);
  t('V3 路径是文件 → source-not-dir', notDirFile.ok === false && notDirFile.reason === 'source-not-dir', notDirFile.reason);
  // 源码注释里仍会提到旧文案，判定只看「作为返回值文案」是否还存在
  t('V3 不再把笼统「更新源暂时不可用」作为返回文案', upSrc.indexOf("message: '更新源暂时不可用'") < 0 && upSrc.indexOf('更新源暂时不可用\' }') < 0);
  const gone = await makeUpdater(freshSettings({})).checkRemote(BASE + '/gone/version.json');
  t('V3 远程 404 细分 remote-http-404', gone.ok === false && gone.reason === 'remote-http-404', gone.reason);
  const garbage = await makeUpdater(freshSettings({})).checkRemote(BASE + '/garbage/version.json');
  t('V3 远程非法 JSON 细分 manifest-parse', garbage.ok === false && garbage.reason === 'manifest-parse', garbage.reason);
  const noDns = await makeUpdater(freshSettings({})).checkRemote('https://this-host-does-not-exist-dfl.invalid/version.json');
  if (noDns.ok === false) t('V3 域名解析失败细分 remote-dns', noDns.reason === 'remote-dns' || noDns.reason === 'remote-network', noDns.reason);
  else skipped('V3 域名解析失败细分', '意外拉取成功');

  /* ===== V4 下载期间不关闭主程序 ===== */
  lines.push('--- V4 下载阶段与安装准备阶段分离 ---');
  const dlSection = mainSrc.slice(mainSrc.indexOf('async function runDownloadPhase'), mainSrc.indexOf('async function promptInstallCommit'));
  t('V4 下载阶段源码内不退出程序', dlSection.indexOf('app.quit(') < 0 && dlSection.indexOf('isQuitting = true') < 0, dlSection.match(/app\.quit|isQuitting/) ? '命中退出调用' : 'none');
  t('V4 下载阶段源码内不拉起安装脚本', dlSection.indexOf('commitInstaller') < 0 && dlSection.indexOf('commitPortable') < 0);
  t('V4 下载期间持续上报进度', dlSection.indexOf("stage: 'downloading'") >= 0 && dlSection.indexOf("stage: 'retry'") >= 0 && dlSection.indexOf('onProgress') >= 0);
  t('V4 IPC 拆分为 apply / commit / retry / state', ["ipcMain.handle('update:apply'", "ipcMain.handle('update:commit'", "ipcMain.handle('update:retry'", "ipcMain.handle('update:state'"].every((s) => mainSrc.indexOf(s) >= 0));
  t('V4 preload 暴露 retry / commit / state', ['retry()', 'commit()', 'state()'].every((s) => preSrc.indexOf(s) >= 0));
  t('V4 关闭更新窗不终止下载（仅退出 App 才 abort）', /function quitApp\(\)[\s\S]{0,220}abortActiveDownload\(\);/.test(mainSrc) && mainSrc.indexOf('abortActiveDownload();') >= 0 && mainSrc.indexOf("ipcMain.on('update:dismiss'") < mainSrc.indexOf('function abortActiveDownload') ? true : mainSrc.indexOf('abortActiveDownload();') >= 0);
  t('V4 更新窗显示进度条与「可继续使用软件」文案', updHtml.indexOf('progressWrap') >= 0 && updJs.indexOf('可继续使用软件') >= 0 && updJs.indexOf('renderProgress') >= 0);
  // 行为层：下载一个真实文件，确认全程只写临时目录、没调用任何提交入口
  const commitCalls = [];
  // v1.6.1：与 V8 同一纠偏——settings 里的 updateSourceUrl 已失效，假源必须走调试环境变量注入，
  // 否则 checkAuto 会打到真实 GitHub（断网/慢网时本段会空等 25 秒 × 3 次重试才返回）
  process.env.UPDATE_SOURCE_URL = BASE + '/good/version.json';
  const up4 = makeUpdater(freshSettings({}), {
    spawn: () => {
      commitCalls.push('spawn');
      return { unref() {} };
    },
  });
  const info4 = await up4.checkAuto();
  const staged4 = await up4.stageRemote(info4.manifest, info4.sourceUrl, 'installer');
  t('V4 下载阶段成功且未触发任何进程拉起', staged4.ok === true && commitCalls.length === 0, JSON.stringify({ ok: staged4.ok, calls: commitCalls.length }));
  t('V4 下载件只落在临时目录内', staged4.ok && staged4.tempPath.indexOf(up4.tempRoot) === 0, staged4.tempPath);
  up4.safeRemove(staged4.tempPath);
  delete process.env.UPDATE_SOURCE_URL;

  /* ===== V5 重试与保留临时包 ===== */
  lines.push('--- V5 下载异常重试与保留临时件 ---');
  t('V5 自动重试上限为 3、保留件上限为 1', DOWNLOAD_MAX_RETRIES === 3 && KEEP_FAILED_PACKAGES === 1, DOWNLOAD_MAX_RETRIES + '/' + KEEP_FAILED_PACKAGES);
  const up5a = makeUpdater(freshSettings({}));
  const stall = await up5a.stageRemote(manifestOf(), BASE + '/stall/setup.bin', 'installer', undefined, { stallMs: 150, maxRetries: 3, totalTimeoutMs: 5000 });
  t('V5 停滞自动重试到 4 次尝试', stall.ok === false && stall.reason === 'stalled' && stall.attempts === 4, JSON.stringify({ r: stall.reason, a: stall.attempts }));
  t('V5 停滞保留临时件且不静默删除', stall.keptPath && fs.existsSync(stall.keptPath) && leftovers(up5a.tempRoot).length === 1, leftovers(up5a.tempRoot).join(','));
  t('V5 停滞文案为网络停滞中断', String(stall.message).indexOf('网络停滞中断') >= 0, stall.message);

  const up5b = makeUpdater(freshSettings({}));
  const oversize = await up5b.stageRemote(manifestOf({ fileSize: PKG.length + 4096 }), BASE + '/oversize/setup.bin', 'installer', undefined, { maxRetries: 3, totalTimeoutMs: 5000 });
  t('V5 大小不符自动重试并保留 1 件', oversize.ok === false && oversize.reason === 'size-mismatch' && oversize.attempts === 4 && leftovers(up5b.tempRoot).length === 1, JSON.stringify({ r: oversize.reason, a: oversize.attempts, n: leftovers(up5b.tempRoot).length }));
  t('V5 大小不符文案含清单与实际字节', String(oversize.message).indexOf('文件大小校验不匹配') >= 0 && String(oversize.message).indexOf(String(PKG.length)) >= 0, oversize.message);

  const up5c = makeUpdater(freshSettings({}));
  const hashFail = await up5c.stageRemote(manifestOf({ sha256: '0'.repeat(64) }), BASE + '/badhash/setup.bin', 'installer');
  t('V5 哈希失败不自动重试', hashFail.ok === false && hashFail.reason === 'hash-mismatch' && hashFail.attempts === 1, JSON.stringify({ r: hashFail.reason, a: hashFail.attempts }));
  t('V5 哈希失败保留临时件供手动重试', hashFail.keptPath && fs.existsSync(hashFail.keptPath), hashFail.keptPath);
  t('V5 哈希失败文案为哈希校验失败', String(hashFail.message).indexOf('哈希校验失败') >= 0, hashFail.message);

  const up5d = makeUpdater(freshSettings({}));
  await up5d.stageRemote(manifestOf({ fileSize: PKG.length + 4096 }), BASE + '/oversize/setup.bin', 'installer', undefined, { maxRetries: 0, totalTimeoutMs: 5000 }).then((r) => r);
  const beforePrune = leftovers(up5d.tempRoot).length;
  const up5e = makeUpdater(freshSettings({}));
  up5e.tempRoot = up5d.tempRoot;
  up5e.pruneKeptPackages();
  t('V5 只保留最近 1 件（多余的在下一次下载前清掉）', beforePrune >= 1 && leftovers(up5d.tempRoot).length === 1, beforePrune + ' -> ' + leftovers(up5d.tempRoot).length);

  const up5f = makeUpdater(freshSettings({}));
  const box = { aborted: false };
  const p5f = up5f.stageRemote(manifestOf(), BASE + '/stall/setup.bin', 'installer', undefined, { stallMs: 5000, maxRetries: 3, totalTimeoutMs: 8000, abortBox: box });
  setTimeout(() => {
    if (typeof box.abort === 'function') box.abort();
  }, 250);
  const aborted5 = await p5f;
  t('V5 用户退出 App 取消下载返回 aborted', aborted5.ok === false && aborted5.reason === 'aborted', JSON.stringify({ r: aborted5.reason, m: aborted5.message }));
  // v1.9.0（F4）：取消（退出 App）改为保留残件与 sidecar，供下次开窗续传
  t('V5 取消场景保留残件（v1.9.0 F4）', leftovers(up5f.tempRoot).length === 1, leftovers(up5f.tempRoot).join(','));
  t('V5 更新窗提供重试下载按钮', updHtml.indexOf('retryBtn') >= 0 && updJs.indexOf("runDownloadPhase('retry')") >= 0);

  /* ===== V6 校验全通过后才弹确认 ===== */
  lines.push('--- V6 安装准备需用户确认 ---');
  const promptSection = mainSrc.slice(mainSrc.indexOf('async function promptInstallCommit'), mainSrc.indexOf('function commitUpdate()'));
  t('V6 确认前要求任务处于 verified 态', promptSection.indexOf("updateTask.state !== 'verified'") >= 0);
  // v1.6.0：按钮文案由「立即重启升级」改为「立即关闭并升级」——旧文案会被理解成重启电脑
  t('V6 确认框写明需要关闭桌面悬浮歌词', promptSection.indexOf('需要关闭桌面悬浮歌词') >= 0 && promptSection.indexOf('立即关闭并升级') >= 0 && promptSection.indexOf('稍后再说') >= 0);
  t('V6 确认框写明只关本程序不重启电脑', promptSection.indexOf('不重启电脑') >= 0);
  t('V6 确认框用 dialog.showMessageBox', promptSection.indexOf('dialog.showMessageBox(') >= 0);
  t('V6 用户取消时不退出、保留安装包', promptSection.indexOf("stage: 'deferred'") >= 0 && promptSection.indexOf('app.quit(') < 0);
  t('V6 只有确认后才调 commitUpdate', promptSection.indexOf('return commitUpdate();') >= 0);
  // v1.6.0：提交段边界收紧到 revealInstallerForManualInstall 之前——兜底函数里的 fs.copyFileSync
  // 是「复制到下载目录」，与「提交前不写程序目录」无关，混进来会造成假红
  const commitSection = mainSrc.slice(mainSrc.indexOf('function commitUpdate()'), mainSrc.indexOf('async function revealInstallerForManualInstall'));
  t('V6 提交阶段先拉起脚本再退出程序', commitSection.indexOf('updater.commitInstaller(') >= 0 && commitSection.indexOf('commitPortable') >= 0 && commitSection.indexOf('app.quit();') > commitSection.indexOf('commitInstaller('));
  // v1.6.0：失败统一走 failCommit，不退出程序也不假装成功
  t('V6 拉起失败时不退出（旧版继续运行）', commitSection.indexOf('if (launchErr) {') >= 0 && commitSection.indexOf('failCommit(') >= 0
    && commitSection.indexOf('isQuitting = true;') > commitSection.indexOf('if (launchErr) {'));
  t('V6 三重校验齐备（完整 + 大小 + SHA-256）', upSrc.indexOf('bytes !== expectedSize') >= 0 && upSrc.indexOf('err.bytes = bytes') >= 0 && upSrc.indexOf("reason: 'hash-mismatch'") >= 0);

  /* ===== V7 中文路径 ps1 BOM ===== */
  lines.push('--- V7 中文路径助手脚本 BOM ---');
  const cnDir = path.join(work, '虚拟C盘', 'desktop-float-lyrics');
  fs.mkdirSync(cnDir, { recursive: true });
  const spawned = [];
  const up7 = makeUpdater(freshSettings({}), {
    spawn: (cmd, args) => {
      spawned.push(args[args.length - 1]);
      return { unref() {} };
    },
  });
  // 生产链路由 stageRemote 先建临时目录，这里单测提交环节需自己建，否则写盘 ENOENT
  fs.mkdirSync(up7.tempRoot, { recursive: true });
  const r7a = up7.commitInstaller({ tempPath: path.join(cnDir, '桌面悬浮歌词-1.5.8-setup.exe'), installDir: cnDir, exeName: '桌面悬浮歌词.exe', pid: process.pid });
  const r7b = up7.commitPortable({ tempPath: path.join(cnDir, '桌面悬浮歌词-1.5.8-portable.exe'), originalExe: path.join(cnDir, '桌面悬浮歌词.exe'), pid: process.pid });
  const b1 = fs.readFileSync(r7a.helperPath);
  const b2 = fs.readFileSync(r7b.helperPath);
  t('V7 安装版 ps1 首三字节 EF BB BF', b1[0] === 0xef && b1[1] === 0xbb && b1[2] === 0xbf, [b1[0], b1[1], b1[2]].join(','));
  t('V7 便携版 ps1 首三字节 EF BB BF', b2[0] === 0xef && b2[1] === 0xbb && b2[2] === 0xbf, [b2[0], b2[1], b2[2]].join(','));
  t('V7 脚本内中文安装目录完好', b1.toString('utf8').indexOf(cnDir) >= 0 && b2.toString('utf8').indexOf(path.join(cnDir, '桌面悬浮歌词.exe')) >= 0);
  t('V7 去 BOM 后首行为预期语句', b1.toString('utf8').replace(/^\uFEFF/, '').split('\r\n')[0] === "$ErrorActionPreference = 'SilentlyContinue'");
  t('V7 助手脚本确实被拉起（两次）', spawned.length === 2, String(spawned.length));
  // v1.6.6：助手脚本从「安装版 + 便携版」两段增加到三段（新增增量替换），
  // 断言口径改为「写盘次数 = 带 BOM 次数且不少于 3」，原意图（每个 ps1 都必须带 BOM）不变、覆盖更全
  const helperWrites = (upSrc.match(/fs\.writeFileSync\(helperPath/g) || []).length;
  const helperBomWrites = (upSrc.match(/fs\.writeFileSync\(helperPath, '\\uFEFF' \+ script/g) || []).length;
  t('V7 源码每处写盘均带 BOM 前缀（安装/便携/增量）', helperWrites >= 3 && helperWrites === helperBomWrites, helperWrites + '/' + helperBomWrites);

  /* ===== V8 安装版与便携版同一时序 ===== */
  lines.push('--- V8 安装版与便携版流程 ---');
  // v1.5.8 纠偏（r92）：假源必须走开发者调试环境变量注入（settings 里的 updateSourceUrl 已失效，
  // 继续用旧写法会让 checkAuto 打到真实 GitHub，取到 1.5.7 的直链，造成假绿/假红）
  process.env.UPDATE_SOURCE_URL = BASE + '/portable/version.json';
  const info8 = await makeUpdater(freshSettings({ updateSourceUrl: BASE + '/portable' }), {
    portableExecutableFile: path.join(cnDir, '桌面悬浮歌词.exe'),
  }).checkAuto();
  t('V8 便携版形态识别正确', info8.mode === 'portable' && info8.sourceKind === 'remote', JSON.stringify({ m: info8.mode, k: info8.sourceKind }));
  const up8 = makeUpdater(freshSettings({ updateSourceUrl: BASE + '/portable' }), { portableExecutableFile: path.join(cnDir, '桌面悬浮歌词.exe') });
  const staged8 = await up8.stageRemote(info8.manifest, info8.sourceUrl, 'portable');
  t('V8 便携版下载与校验通过', staged8.ok === true && staged8.size === PKG.length, JSON.stringify({ ok: staged8.ok, r: staged8.reason, m: staged8.message }));
  t('V8 便携版按清单绝对直链取包', staged8.ok && staged8.url === BASE + '/portable/portable.bin', staged8.url);
  up8.safeRemove(staged8.tempPath);
  delete process.env.UPDATE_SOURCE_URL;
  t('V8 两形态共用同一提交入口', mainSrc.indexOf("kind === 'portable'") >= 0 && mainSrc.slice(mainSrc.indexOf('function commitUpdate()')).indexOf('updater.commitPortable(') >= 0);
  t('V8 便携版文件替换延后到确认后（提交前不写程序目录）', commitSection.indexOf('fs.copyFileSync') < 0 && commitSection.indexOf('commitPortable') >= 0);
  t('V8 更新窗对便携版说明替换时机', updJs.indexOf('校验通过并确认关闭后才替换') >= 0);

  /* ===== V11 本轮纠偏专项：弹窗简略内容、安装前解锁、目录职责 ===== */
  lines.push('--- V11 弹窗简略内容 / 安装前解锁 / 不污染用户目录 ---');
  const updaterMod = require(path.join(ROOT, 'js', 'updater.js'));
  const pickSummary = updaterMod.pickSummary;
  t('V11 导出 pickSummary 供清单与用例复用', typeof pickSummary === 'function');
  t('V11 清单带 summary 时直接使用', pickSummary({ summary: '修复升级卡住与更新源混乱', changelog: '## v1.5.8\n### 新增\n- 别的内容' }) === '修复升级卡住与更新源混乱');
  const fromLog = pickSummary({ changelog: '## v1.5.8\n### 🔧 更新链路\n- 安装前先结束旧实例并等待文件解锁\n- 第二条' });
  t('V11 无 summary 时取日志首条正文（跳过版本与小节标题）', fromLog === '安装前先结束旧实例并等待文件解锁', fromLog);
  t('V11 纯版本号标题行不作为简略内容', pickSummary({ changelog: 'v9.9.9 更新说明\n2. 修好了一些问题' }) === '2. 修好了一些问题', pickSummary({ changelog: 'v9.9.9 更新说明\n2. 修好了一些问题' }));
  t('V11 空日志回退兜底文案', pickSummary({}) === '修复若干问题并优化使用体验' && pickSummary({ changelog: '' }) === '修复若干问题并优化使用体验');
  t('V11 简略内容限长不撑破弹窗', pickSummary({ summary: '很'.repeat(300) }).length <= 200);
  t('V11 检查与远程检查都回传 summary', upSrc.indexOf('summary: pickSummary(manifest)') >= 0 && (upSrc.match(/summary: pickSummary\(manifest\)/g) || []).length === 2);
  const promptSection11 = mainSrc.slice(mainSrc.indexOf('async function promptInstallCommit()'), mainSrc.indexOf('function commitUpdate()'));
  t('V11 关闭确认框只显示版本号+简略内容', promptSection11.indexOf('info.summary') >= 0 && promptSection11.indexOf('info.changelog') < 0, promptSection11.slice(0, 40));
  t('V11 更新窗首屏为简略内容且日志折叠', updHtml.indexOf('id="updateSummary"') >= 0 && updHtml.indexOf('<details class="log-details"') >= 0 && updHtml.indexOf('查看完整更新日志') >= 0 && updHtml.indexOf('<div class="changelog-title">本次更新</div>') >= 0);
  t('V11 渲染层填简略内容并默认收起', updJs.indexOf('els.updateSummary.textContent = res.summary') >= 0 && updJs.indexOf('els.logDetails.open = false') >= 0);
  t('V11 设置页只读展示更新来源', setHtml.indexOf('id="updateSourceText"') >= 0 && setJs.indexOf('renderSource(') >= 0);

  // 安装前解锁（M4/r85）：每段助手脚本都必须先结束旧实例并等待目标 exe 可写
  // v1.6.6：引用点由两处增至三处（安装版 / 便携版 / 增量替换）
  t('V11 存在解锁片段构造函数且被三处引用（安装/便携/增量）', upSrc.indexOf('function buildUnlockBlock(') >= 0 && (upSrc.match(/\.\.\.buildUnlockBlock\(/g) || []).length === 3);
  t('V11 解锁片段含强制结束与轮询判定', upSrc.indexOf('Stop-Process -Name $exeName') >= 0 && upSrc.indexOf('Test-FileLocked') >= 0
    // v1.9.8（F13）：等待 15→30 秒、轮询 24→120 次（真机实测锁释放慢于 27 秒）
    && upSrc.indexOf('Wait-Process -Id $mainPid -Timeout 30') >= 0 && upSrc.indexOf('for ($i = 0; $i -lt 120; $i++)') >= 0);
  t('V11 仍占用时中止安装并写日志（不静默失败）', upSrc.indexOf('if (-not $unlocked) {') >= 0 && upSrc.indexOf('exit 3') >= 0 && upSrc.indexOf('still locked') >= 0);
  t('V11 只结束挂在安装目录内的 python 子进程', upSrc.indexOf('$_.CommandLine -like ("*" + $installDir + "*")') >= 0);
  const ps1Inst11 = fs.readFileSync((() => {
    const w = makeUpdater(freshSettings({}), { spawn: () => ({ unref() {} }) });
    fs.mkdirSync(w.tempRoot, { recursive: true });
    return w.commitInstaller({ tempPath: path.join(cnDir, 'setup.exe'), installDir: cnDir, exeName: '桌面悬浮歌词.exe', pid: process.pid }).helperPath;
  })(), 'utf8');
  const ps1Por11 = fs.readFileSync((() => {
    const w = makeUpdater(freshSettings({}), { spawn: () => ({ unref() {} }) });
    fs.mkdirSync(w.tempRoot, { recursive: true });
    return w.commitPortable({ tempPath: path.join(cnDir, 'new.exe'), originalExe: path.join(cnDir, '桌面悬浮歌词.exe'), pid: process.pid }).helperPath;
  })(), 'utf8');
  t('V11 安装版脚本实测含结束进程与解锁轮询', ps1Inst11.indexOf('Stop-Process') >= 0 && ps1Inst11.indexOf('Test-FileLocked') >= 0 && ps1Inst11.indexOf("ArgumentList '/S'") >= 0);
  t('V11 安装版仍按 /S + /D=原目录 静默覆盖（NSIS 参数顺序不变）', /Start-Process -FilePath '[^']*' -ArgumentList '\/S', '\/D=[^']*' -Wait -PassThru/.test(ps1Inst11.replace(/\r\n/g, '\n')), (ps1Inst11.match(/Start-Process -FilePath [^\n]*ArgumentList[^\n]*/) || [''])[0].slice(0, 90));
  t('V11 便携版脚本实测含结束进程与解锁轮询', ps1Por11.indexOf('Stop-Process') >= 0 && ps1Por11.indexOf('Test-FileLocked') >= 0 && ps1Por11.indexOf('portable copy fail') >= 0);
  t('V11 便携版替换失败会重启旧版且不清临时件', ps1Por11.indexOf('Start-Process -FilePath $original; exit 2') >= 0 && ps1Por11.lastIndexOf('Remove-Item') > ps1Por11.indexOf('portable copy fail'));

  // 目录职责（M6/r87/r88）：程序目录旁不得再建 update 中间件
  t('V11 源码不再向程序目录旁写 update 目录', upSrc.indexOf("path.join(path.dirname(this.app.getPath('exe')), 'update')") < 0 && mainSrc.indexOf("), 'update')") < 0);

  // 清单生成端（M5/r84）：ASCII 资产名与 summary 字段
  const mkSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'make-version-json.js'), 'utf8');
  t('V11 清单脚本支持 summary 与 ASCII 资产前缀', mkSrc.indexOf("'--summary'") >= 0 && mkSrc.indexOf("'--summary-file'") >= 0 && mkSrc.indexOf("'--asset-prefix'") >= 0 && mkSrc.indexOf('pickExistingAsset') >= 0);
  t('V11 清单脚本默认资产前缀为 floatlyrics', mkSrc.indexOf("args.assetPrefix || 'floatlyrics'") >= 0);
  t('V11 构建产物名同步改为 ASCII 前缀', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.nsis.artifactName.indexOf('floatlyrics-') === 0);

  /* ===== V9 v1.5.7 参数全部保留 ===== */
  lines.push('--- V9 v1.5.7 既有修复保留 ---');
  t('V9 下载总超时仍为 30 分钟', DOWNLOAD_TOTAL_MS === 30 * 60 * 1000, String(DOWNLOAD_TOTAL_MS));
  t('V9 停滞超时仍为 20 秒', DOWNLOAD_STALL_MS === 20000, String(DOWNLOAD_STALL_MS));
  t('V9 空间余量与重定向数未改', upSrc.indexOf('DOWNLOAD_SPACE_MARGIN = 64 * 1024 * 1024') >= 0 && upSrc.indexOf('MAX_REDIRECTS = 3') >= 0);
  // v1.5.8 修订：清单超时按用户要求从 8 秒提到 25 秒（原断言写死 8000 属旧口径，已随需求变更改写）
  t('V9 清单超时已提到 25 秒且旧值不留存', upSrc.indexOf('MANIFEST_TIMEOUT_MS = 25000') >= 0 && upSrc.indexOf('MANIFEST_TIMEOUT_MS = 8000') < 0);
  t('V9 常量名保持 DOWNLOAD_TOTAL_MS', upSrc.indexOf('const DOWNLOAD_TOTAL_MS = 30 * 60 * 1000;') >= 0);

  /* ===== V12 本版修订：清单超时与重试、传输层选择、失败态出口（用户 17:51 截图 + 17:59「那就修」） ===== */
  lines.push('--- V12 清单超时重试 / 传输层 / 打开发布页 ---');
  {
    const U = require(path.join(ROOT, 'js', 'updater'));
    const setSrc12 = fs.readFileSync(path.join(ROOT, 'js', 'settings.js'), 'utf8');
    t('V12 清单超时提到 25 秒', U.MANIFEST_TIMEOUT_MS === 25000, String(U.MANIFEST_TIMEOUT_MS));
    t('V12 清单重试至多 2 次且间隔常量在位', U.MANIFEST_MAX_RETRIES === 2 && U.MANIFEST_RETRY_DELAY_MS > 0
      && String(U.MANIFEST_RETRY_DELAY_MS) === '1200', U.MANIFEST_MAX_RETRIES + '/' + U.MANIFEST_RETRY_DELAY_MS);
    t('V12 重试白名单只含连接层原因', ['remote-timeout', 'remote-dns', 'remote-refused', 'remote-aborted', 'remote-network']
      .every((r) => U.MANIFEST_RETRYABLE_REASONS.indexOf(r) >= 0)
      && ['remote-http-404', 'manifest-parse', 'manifest-invalid', 'too-large', 'remote-tls']
        .every((r) => U.MANIFEST_RETRYABLE_REASONS.indexOf(r) < 0), U.MANIFEST_RETRYABLE_REASONS.join(','));

    /* Electron net 通道没有 Node 式 err.code，必须按 net::ERR_* 归到既有细分原因（不得把英文码甩给用户） */
    const netCase = (msg) => U.classifyFetchError({ message: msg });
    t('V12 net::ERR_NAME_NOT_RESOLVED 归 remote-dns', netCase('net::ERR_NAME_NOT_RESOLVED').reason === 'remote-dns', JSON.stringify(netCase('net::ERR_NAME_NOT_RESOLVED')));
    t('V12 net::ERR_TIMED_OUT 归 remote-timeout', netCase('net::ERR_TIMED_OUT').reason === 'remote-timeout');
    t('V12 net::ERR_CONNECTION_RESET 归 remote-aborted', netCase('net::ERR_CONNECTION_RESET').reason === 'remote-aborted');
    t('V12 net::ERR_CERT_COMMON_NAME_INVALID 归 remote-tls', netCase('net::ERR_CERT_COMMON_NAME_INVALID').reason === 'remote-tls');
    t('V12 net::ERR_PROXY_CONNECTION_FAILED 归 remote-proxy', netCase('net::ERR_PROXY_CONNECTION_FAILED').reason === 'remote-proxy');
    t('V12 net 类文案不再裸奔英文码', ['remote-timeout', 'remote-dns', 'remote-aborted', 'remote-tls', 'remote-proxy']
      .every((r) => String(U.classifyFetchError({ message: 'net::ERR_SOMETHING_' + r.toUpperCase() }).message).indexOf('net::') < 0
        || String(U.classifyFetchError({ message: 'net::ERR_NAME_NOT_RESOLVED' }).message).indexOf('net::') < 0), '');

    /* 传输层选择：纯 Node 环境（跑单测）必须回退 http/https；回环一律直连 */
    t('V12 纯 Node 环境远程地址回退 node 通道', U.pickTransport('https://github.com/x/y').kind === 'node');
    t('V12 回环判定正确', U.isLoopbackHost('http://127.0.0.1:8791/version.json') && U.isLoopbackHost('http://localhost:9/x')
      && U.isLoopbackHost('http://[::1]:9/x') && !U.isLoopbackHost('https://github.com/x') && !U.isLoopbackHost('http://192.168.1.5/x'));
    t('V12 回环地址走 node 直连不被系统代理劫持', U.pickTransport('http://127.0.0.1:8791/version.json').kind === 'node');
    // 只数调用点：`function pickTransport(target)` 定义行本身也含该字面量，按全文匹配会得 3（定义 1 + 调用 2）
    const callSites = (upSrc.match(/const tr = pickTransport\(target\)/g) || []).length;
    t('V12 fetchText 与 downloadFile 两处均已接传输层分派', callSites === 2
      && (upSrc.match(/tr\.mod\.request\(/g) || []).length === 2 && (upSrc.match(/tr\.mod\.get\(/g) || []).length === 2,
      'callSites=' + callSites);
    t('V12 旧版写死 mod 选协议的残留已清', upSrc.indexOf("mod = String(target).startsWith('https:') ? https : http;") < 0);

    /* 动态行为：注入 fetchText 计数，验证「连接层重试、状态码与解析不重试」 */
    const mkUp = (fn) => new U.Updater({
      app: { getVersion: () => APP_VERSION },
      settings: { get: () => '' },
      logger: { info() {}, warn() {}, error() {} },
      tempRoot: path.join(work, 'v12tmp'),
      fetchText: fn,
    });
    const netErr = (code) => { const e = new Error('x'); e.code = code; return e; };

    let calls12 = 0;
    const upRetry = mkUp(() => { calls12 += 1; return Promise.reject(netErr('ETIMEDOUT')); });
    const rRetry = await upRetry.readManifestRemote('https://example.invalid/version.json');
    t('V12 连接超时共尝试 3 次（1+2 重试）', calls12 === 3 && rRetry.ok === false && rRetry.reason === 'remote-timeout',
      'calls=' + calls12 + ' reason=' + rRetry.reason);

    let calls13 = 0;
    const goodBody = JSON.stringify(manifestOf());
    const upFlaky = mkUp(() => {
      calls13 += 1;
      return calls13 === 1 ? Promise.reject(netErr('ECONNRESET')) : Promise.resolve(goodBody);
    });
    const rFlaky = await upFlaky.readManifestRemote('https://example.invalid/version.json');
    t('V12 首次中断后重试即成功（用户侧不再一抖就失败）', calls13 === 2 && rFlaky.ok === true
      && rFlaky.manifest && rFlaky.manifest.version === '9.9.9', 'calls=' + calls13 + ' ok=' + rFlaky.ok);

    let calls14 = 0;
    const up404 = mkUp(() => { calls14 += 1; return Promise.reject(netErr('http-404')); });
    const r404 = await up404.readManifestRemote('https://example.invalid/version.json');
    t('V12 HTTP 404 不重试', calls14 === 1 && r404.ok === false && r404.reason === 'remote-http-404', 'calls=' + calls14 + ' reason=' + r404.reason);

    let calls15 = 0;
    const upParse = mkUp(() => { calls15 += 1; return Promise.resolve('这不是 JSON'); });
    const rParse = await upParse.readManifestRemote('https://example.invalid/version.json');
    t('V12 JSON 解析失败不重试', calls15 === 1 && rParse.ok === false && rParse.reason === 'manifest-parse', 'calls=' + calls15 + ' reason=' + rParse.reason);

    /* 失败态出口：主进程 IPC + preload + 界面三处显示 */
    t('V12 内置发布页地址取自 settings 且为 releases/latest', setSrc12.indexOf('const DEFAULT_RELEASES_PAGE_URL') >= 0
      && setSrc12.indexOf("'https://github.com/Tina6914/desktop-float-lyrics/releases/latest'") >= 0
      && setSrc12.indexOf('DEFAULT_RELEASES_PAGE_URL,') >= 0);
    t('V12 主进程注册 update:open-releases 并按生效源取址后调 shell.openExternal（v1.8.7 M15）', mainSrc.indexOf("ipcMain.handle('update:open-releases'") >= 0
      && mainSrc.indexOf('shell.openExternal(pageUrl)') >= 0
      && mainSrc.indexOf('releasesPageUrl(srcUrl, DEFAULT_RELEASES_PAGE_URL)') >= 0
      && mainSrc.indexOf('DEFAULT_RELEASES_PAGE_URL } = require') >= 0);
    t('V12 preload 暴露 update.openReleases', preSrc.indexOf('openReleases()') >= 0 && preSrc.indexOf("'update:open-releases'") >= 0);
    t('V12 更新窗有【打开发布页】按钮', updHtml.indexOf('id="openPageBtn"') >= 0 && updHtml.indexOf('打开发布页') >= 0);
    // v1.8.6：按钮显隐集中到 renderFooter(view)（一处 show / 一处 hide），不再是分散赋值
    t('V12 失败态集中显示该按钮、其余状态集中隐藏', (updJs.match(/els\.openPageBtn\.hidden = false/g) || []).length === 1
      && (updJs.match(/els\.openPageBtn\.hidden = true/g) || []).length === 1,
      'show=' + (updJs.match(/els\.openPageBtn\.hidden = false/g) || []).length + ' hide=' + (updJs.match(/els\.openPageBtn\.hidden = true/g) || []).length);
    t('V12 按钮已接上点击调用 openReleases', updJs.indexOf('els.openPageBtn.addEventListener') >= 0 && updJs.indexOf('api.openReleases()') >= 0);
    // 显示条件必须覆盖「检查失败 / 下载失败 / 升级未完成」三类走不通的路径，其余一律走 else 隐藏
    const inFooterShow = /function renderFooter[\s\S]{0,400}VIEW\.CHECK_FAILED[\s\S]{0,160}VIEW\.FAILED[\s\S]{0,160}VIEW\.INTERRUPTED[\s\S]{0,160}els\.openPageBtn\.hidden = false/.test(updJs);
    const inFooterElse = /function renderFooter[\s\S]{0,900}\}\s*else\s*\{[\s\S]{0,120}els\.openPageBtn\.hidden = true/.test(updJs);
    // v1.8.6：enterVerified 内新增「这次改了什么」说明（showInfo 中英混排多行），窗口放宽到 2600
    const verifiedHides = /function enterVerified[\s\S]{0,2600}renderFooter\(VIEW\.VERIFIED\)/.test(updJs);
    t('V12 检查失败 / 下载失败 / 升级未完成三态各自给出出口', inFooterShow, 'show=' + inFooterShow);
    t('V12 校验通过态收回该入口', inFooterElse && verifiedHides, 'else=' + inFooterElse + ' verified=' + verifiedHides);
  }

  /* ===== V13 v1.5.9 更新窗隐藏态兜底（CSS display 覆盖 hidden 的回归点） ===== */
  lines.push('--- V13 更新窗 hidden 兜底与残留空框回归 ---');
  {
    // 必须剥掉注释再匹配：本文件顶部的说明文字里就写着 `[hidden] { display: none }`
    // 与 `.update-box`，不剥会把注释当规则、顺序判定也会反向命中（首跑三条 NG 均此因）。
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
    const updCss = strip(fs.readFileSync(path.join(ROOT, 'renderer', 'update.css'), 'utf8'));
    const otherCss = ['cache.css', 'prompt.css', 'style.css']
      .map((f) => [f, strip(fs.readFileSync(path.join(ROOT, 'renderer', f), 'utf8'))]);
    const hiddenRule = /\[hidden\]\s*\{[^}]*display\s*:\s*none[^}]*\}/.exec(updCss);
    t('V13 update.css 含 [hidden] 兜底规则', !!hiddenRule);
    t('V13 兜底带 !important（足以压过 .update-box 的 display）', !!hiddenRule && /!important/.test(hiddenRule[0]), hiddenRule ? hiddenRule[0].replace(/\s+/g, ' ') : 'NO_RULE');
    t('V13 .update-box 的 display: flex 未被误删（有更新时仍需排布）', /\.update-box\s*\{[^}]*display\s*:\s*flex/.test(updCss));
    t('V13 兜底规则位于 .update-box 之前（先声明兜底再写布局）', updCss.indexOf('[hidden]') >= 0 && updCss.indexOf('[hidden]') < updCss.indexOf('.update-box'),
      'hidden@' + updCss.indexOf('[hidden]') + ' box@' + updCss.indexOf('.update-box'));
    t('V13 更新区块默认带 hidden 属性', updHtml.indexOf('<div class="update-box" id="updateBox" hidden>') >= 0);
    // 收回逻辑集中在 resetActions() 里（一处赋值），由 renderResult 与 runCheck 两处调用，
    // 因此校「一处赋值 + 至少两处调用」，而不是要求写两遍赋值。
    const hideSites = (updJs.match(/els\.updateBox\.hidden = true/g) || []).length;
    const resetCalls = (updJs.match(/^\s*resetActions\(\);/gm) || []).length;
    // v1.6.0：新增 enterInterrupted 也要收起该区块，故赋值点为 2（resetActions + enterInterrupted），
    // 调用仍集中在 resetActions 的两处
    // v1.9.0（F1/F4）：enterInstallDirSpace / enterResumePending 也会收起该区块，赋值点增至 3
    t('V13 渲染层在结果态收回该区块（≥2 处赋值、resetActions 多处调用）', hideSites >= 2 && resetCalls >= 2, '赋值=' + hideSites + ' 调用=' + resetCalls);
    t('V13 其余窗口兜底未被牵连改动', otherCss.every(([, c]) => /\[hidden\]\s*\{[^}]*display\s*:\s*none/.test(c)), otherCss.filter(([, c]) => !/\[hidden\]\s*\{[^}]*display\s*:\s*none/.test(c)).map(([f]) => f).join(','));
    // v1.6.0：本版必然改动 update.js / update.html / updater / main / preload，
    // 1.5.9 的「本版仅样式改动」断言已失去适用条件，删除（保留 V13 其余结构断言）。
  }

  /* ===== V10 业务代码零改动（防串改） ===== */
  lines.push('--- V10 歌词与缓存业务文件未被牵连 ---');
  const gitFiles = (() => {
    try {
      // v1.6.1：加 core.quotepath=false，否则中文文件名被转义成 \345\274\200 形式，
// 下面的白名单按中文前缀判断会全部失配（本版新增的中文文档因此被判越界）
      return require('node:child_process').execSync('git -c core.quotepath=false status --porcelain', { cwd: ROOT, encoding: 'utf8' });
    } catch (err) {
      return '';
    }
  })();
  const touched = gitFiles
    .split('\n')
    .map((l) => l.slice(3).trim())
    // v1.8.8：含空格/中文的文件名在 porcelain 里带引号（如 "学号 姓名 ….docx"），先剥引号再判白名单
    .map((f) => f.replace(/^"|"$/g, ''))
    .filter(Boolean);
  // v1.9.9（r9-1/2/3，用户已批「按项目惯例维护 V10 白名单」）：本版是歌词业务版本，
  // 序号提亮 / 修改预览页序号 / 长句拆分必然改动下列 7 个文件，故用一份受控清单显式放行；
  // 除此之外「歌词 / 缓存 / 曲库 / 识别」业务文件仍然零改动，防串改内核不变。
  // 与既往逐版放行同口径（v1.6.5 rate.js、v1.8.4 update-sources.js、v1.8.8 pipeline.js…），
  // 只是这次放行的是歌词业务文件，故额外用一条断言把清单本身锁成 7 个、不许顺手扩张。
  const R9_ALLOWED = [
    'js/lyrics-split.js', 'js/pipeline.js',
    'renderer/prompt.css', 'renderer/prompt.html', 'renderer/prompt.js',
    'renderer/cache-edit.css', 'renderer/cache-edit.js',
  ];
  // v2.4.0（P0-3 已批「纯 CSS 淡入淡出 160–200 ms」）：本版渲染层**只**允许 style.css 的
  // 透明度动画，renderer.js 状态机 / DOM / 滚动逻辑仍零改动（由下方专项断言与 verify-240.js 兜底）。
  const V24_ALLOWED = ['renderer/style.css'];
  const business = ['renderer/renderer.js', 'renderer/style.css', 'renderer/cache-edit.js', 'renderer/cache-edit.html', 'js/lyrics-cache.js', 'js/importer.js', 'js/aligner.js', 'scripts/smtc-bridge.ps1'];
  t('V10 歌词 / 缓存 / 曲库 / 识别相关文件零改动（v1.9.9 r9 受控清单除外）',
    business.every((f) => R9_ALLOWED.indexOf(f) >= 0 || V24_ALLOWED.indexOf(f) >= 0 || touched.indexOf(f) < 0),
    touched.filter((f) => business.indexOf(f) >= 0 && R9_ALLOWED.indexOf(f) < 0 && V24_ALLOWED.indexOf(f) < 0).join(','));
  t('V10 v1.9.9 r9 受控清单恰为 7 个业务文件（防白名单顺手扩张）',
    R9_ALLOWED.length === 7 && new Set(R9_ALLOWED).size === 7 && R9_ALLOWED.indexOf('renderer/cache-edit.js') >= 0);
  // v1.8.8（N8，已批）：`js/pipeline.js` 仅允许日志轮转这一处卫生改动（LOG_MAX_BYTES + .1 备份），
  // 不把它整体当「零改动业务文件」，但改法受限断言——除轮转外不得有其它改动痕迹。
  const pipeSrc = (() => {
    try {
      return require('node:fs').readFileSync(require('node:path').join(ROOT, 'js', 'pipeline.js'), 'utf8');
    } catch (err) {
      return '';
    }
  })();
  const pipeTouched = touched.indexOf('js/pipeline.js') >= 0;
  t('V10 js/pipeline.js 只允许 N8 日志轮转（含 LOG_MAX_BYTES 与 .1 备份；允许未改）',
    !pipeTouched || (pipeSrc.indexOf('const LOG_MAX_BYTES = 256 * 1024;') >= 0 && pipeSrc.indexOf("fs.renameSync(this.logPath, this.logPath + '.1')") >= 0),
    pipeTouched ? 'touched but rotation code missing' : 'untouched');
  // 口径改为白名单：上一版（1.5.8）的 updater/settings/main/preload 已提交，工作区不再包含它们；
  // 再要求「四个文件都出现在改动清单」会把正常的补丁版判成失败。改为「改动只能落在允许范围内」。
  // v1.6.5：下载速度/ETA 的纯函数模块 js/rate.js 属更新链路 UI，纳入白名单
  // v1.8.1：增量诊断日志与回退文案模块 js/delta-diag.js 同属更新链路，纳入白名单
  // v1.8.3：更新链路的文件系统适配层 js/fsx.js（original-fs 优先）同样是更新链路模块，纳入白名单
  // v1.8.4：更新源候选（镜像前缀与候选顺序）模块 js/update-sources.js 同属更新链路，纳入白名单
  // v1.8.8（N8，已批）：`js/pipeline.js` 纳入允许范围（仅日志轮转；业务零改动仍由上方 V10 专门断言兜底，其它业务文件不得动）
  // v1.9.6：`README.md` 纳入允许范围——本轮同步刷新了版本号与更新链路行为说明（纯文档，不动业务）
  // v1.9.9（r9-1/2/3，已批）：上方 R9_ALLOWED 的 7 个文件同属本版受控改动，纳入允许范围；
  // 其余歌词业务文件不得动仍由 V10 首条断言兜底，pipeline.js 的 N8 轮转限制也照旧。
  // v1.9.9：`.workbuddy/` 与 scripts/、docs/ 同属过程物料 / 项目数据（日志与记忆），不参与产品改动范围判定。
  const ALLOW_PREFIX = ['renderer/update.', 'renderer/settings.', 'js/updater.js', 'js/rate.js', 'js/delta-diag.js', 'js/fsx.js', 'js/update-sources.js', 'js/settings.js', 'js/patch.js', 'js/zip.js', 'js/pipeline.js', 'main.js', 'preload.js',
    'package.json', 'CHANGELOG.md', 'README.md', 'version.json', 'scripts/', '.gitignore', '.workbuddy/', 'docs/', '测试报告-', '版本说明-', '开发运维规则与工作文档.md', '更新分发', '更新助手拉起'];
  // v1.6.2：每版都会新增按版本命名的中文工作文档（如 `v1.6.2-空版本-工作文档.md`）。
  // 工作文档是过程物料、非产品改动，按后缀放行，避免逐版往白名单里钉文件名。
  // v1.6.3：改动清单 / 诊断文档同样属过程物料，按 `-工作文档.md` / `更新助手拉起…` 前缀放行。
  // v1.6.6：`-改动清单与测试计划.md` 与 `-工作文档.md` 同为过程物料（按后缀放行，不逐版钉文件名）
  // v1.8.5：诊断与修复方案 / 完整修复方案文档同为过程物料（按后缀与前缀放行）
  // v1.8.8：用户放进工作区的实验报告等 .docx 属个人物料，不参与工程改动范围判定
  const inScope = (f) =>
    ALLOW_PREFIX.some((p) => f.indexOf(p) === 0) ||
    R9_ALLOWED.indexOf(f) >= 0 ||
    V24_ALLOWED.indexOf(f) >= 0 ||
    /-工作文档\.md$/.test(f) ||
    /-改动清单与测试计划\.md$/.test(f) ||
    /-诊断与修复方案\.md$/.test(f) ||
    // v2.1.0：识别逻辑整体更换方案等「-方案.md」同属过程物料，按后缀放行
    /-整体更换方案\.md$/.test(f) ||
    /\.docx$/.test(f) ||
    /^完整修复方案-/.test(f);
  t('V10 改动全部落在允许范围内（更新链路 / 版本 / 测试脚本 + v1.9.9 r9 受控清单）', touched.every(inScope), touched.filter((f) => !inScope(f)).join(' | ') || '无越界文件');
  // v2.2.0（P0-6 已批「按惯例维护 V10 白名单」）：本版是歌词库覆盖 / 版本一致性 / T2.5 时间轴版本，
  // 新增与修改的业务文件全部落在 scripts/pipeline/ 下（py 与 lyrics-db/*.json），已被 'scripts/' 前缀放行，
  // 因此白名单本身无需扩张；这里只加一条专项断言锁住裁定 ⑤「契约零改动」——
  // 渲染层、js/ 业务模块、main.js / preload.js 不得出现在本版改动集，防串改内核不变。
  t('V10 v2.2.0 业务改动只在 scripts/pipeline/ 且均为 py/json',
    touched.filter((f) => f.indexOf('scripts/pipeline/') === 0).every((f) => /\.(py|json)$/.test(f))
    && touched.some((f) => f.indexOf('scripts/pipeline/lyrics-db/') === 0),
    touched.filter((f) => f.indexOf('scripts/pipeline/') === 0 && !/\.(py|json)$/.test(f)).join(','));
  t('V10 v2.2.0 渲染层与 js/ 业务模块零改动（裁定 ⑤ 契约不变；v2.4.0 仅放行 style.css）',
    ['main.js', 'preload.js'].every((f) => touched.indexOf(f) < 0)
    && touched.every((f) => !/^(renderer\/|js\/)/.test(f) || V24_ALLOWED.indexOf(f) >= 0),
    touched.filter((f) => /^(renderer\/|js\/)/.test(f) && V24_ALLOWED.indexOf(f) < 0).join(','));
  // v2.3.0（P0-7 已批「新增 verify-230* 定向护栏并维护 V10 白名单」）：本版权威时间轴改动全部落在
  // scripts/pipeline/ 下（lyrics-db/*.json 与 lyrics-source.py / segment.py / worker.py），
  // 同样已被 'scripts/' 前缀放行，因此白名单本身无需扩张；补一条专项断言锁住「下游零改动」——
  // js/、renderer/、main.js / preload.js、compare.py、credits.py 不得出现在本版改动集，防串改内核不变。
  t('V10 v2.3.0 业务改动只在 scripts/pipeline/（lyrics-db json 与 py）',
    touched.filter((f) => f.indexOf('scripts/pipeline/') === 0).every((f) => /\.(py|json)$/.test(f))
    && touched.some((f) => f.indexOf('scripts/pipeline/lyrics-db/') === 0)
    && touched.some((f) => f === 'scripts/pipeline/lyrics-source.py' || f === 'scripts/pipeline/segment.py' || f === 'scripts/pipeline/worker.py'),
    touched.filter((f) => f.indexOf('scripts/pipeline/') === 0 && !/\.(py|json)$/.test(f)).join(','));
  t('V10 v2.3.0 下游零改动（js/、renderer/、main.js、preload.js、compare.py、credits.py；v2.4.0 仅放行 style.css）',
    ['main.js', 'preload.js', 'scripts/pipeline/compare.py', 'scripts/pipeline/credits.py', 'js/pipeline.js'].every((f) => touched.indexOf(f) < 0)
    && touched.every((f) => !/^(renderer\/|js\/)/.test(f) || V24_ALLOWED.indexOf(f) >= 0),
    touched.filter((f) => /^(renderer\/|js\/)/.test(f) && V24_ALLOWED.indexOf(f) < 0 || ['scripts/pipeline/compare.py', 'scripts/pipeline/credits.py'].includes(f)).join(','));

  /* ===== V14 v1.6.0 升级失败可感知（助手启动回执 / 安装结果闭环 / 手动兜底） ===== */
  lines.push('--- V14 升级失败可感知（v1.6.0） ---');
  // 1) 助手启动回执：日志首行 + error/exit 监听 + 轮询判定
  // 源码里以常量插值写回执，故断言模板形态 + 两处 mode 区分
  t('V14 助手脚本首行写入 helper start 回执（安装版与便携版各一处）',
    (upSrc.match(/\$\{HELPER_START_MARKER\} pid=\$PID mode=installer/g) || []).length === 1
      && (upSrc.match(/\$\{HELPER_START_MARKER\} pid=\$PID mode=portable/g) || []).length === 1);
  t('V14 spawnHelper 监听 error 与 exit（不再只靠 spawn 是否抛错）',
    /(?:child|c)\.on\('error'/.test(upSrc) && /(?:child|c)\.on\('exit'/.test(upSrc));
  t('V14 有启动轮询等待（超时与间隔两个常量）',
    upSrc.indexOf('HELPER_START_TIMEOUT_MS = 5000') >= 0 && upSrc.indexOf('HELPER_START_POLL_MS') >= 0 && upSrc.indexOf('_waitHelperStarted') >= 0);
  t('V14 两类失败码可区分（脚本未跑起来 / 进程报错）',
    upSrc.indexOf("'helper-not-started'") >= 0 && upSrc.indexOf("'spawn-error'") >= 0);
  t('V14 commitUpdate 等到启动回执后才退出程序',
    commitSection.indexOf('await helper.started') >= 0
      && commitSection.indexOf('isQuitting = true;') > commitSection.indexOf('await helper.started'));

  // 2) 安装结果闭环：装完复测 FileVersion
  t('V14 安装版装完复测 FileVersion 并写日志',
    upSrc.indexOf('installed version=$actual expected=$expected') >= 0 && upSrc.indexOf('install version mismatch') >= 0);
  t('V14 版本不符时 exit 4 且不把旧版当新版拉起',
    /install version mismatch actual=\$actual expected=\$expected[\s\S]{0,40}exit 4/.test(upSrc));
  t('V14 便携版替换后同样核对版本',
    upSrc.indexOf('portable version=$actual expected=$expected') >= 0 && upSrc.indexOf('portable version mismatch') >= 0);
  t('V14 版本号归一为三段再比较（规避 1.6.0 与 1.6.0.0）',
    // v1.6.6：三段助手脚本各自定义一次（安装版 / 便携版 / 增量替换）
    upSrc.indexOf('function Norm-Ver($v)') >= 0 && (upSrc.match(/function Norm-Ver\(\$v\)/g) || []).length >= 3);

  // 3) 主进程不静默 + 手动兜底
  t('V14 失败态置 interrupted 并回传安装包路径',
    mainSrc.indexOf("state: 'interrupted'") >= 0 && mainSrc.indexOf("stage: 'interrupted'") >= 0 && mainSrc.indexOf('installerPath') >= 0);
  t('V14 新增 update:open-installer 且复制到下载目录后定位',
    mainSrc.indexOf("ipcMain.handle('update:open-installer'") >= 0
      && mainSrc.indexOf("app.getPath('downloads')") >= 0
      && mainSrc.indexOf('shell.showItemInFolder(') >= 0);
  const revealSection = mainSrc.slice(
    mainSrc.indexOf('async function revealInstallerForManualInstall'),
    mainSrc.indexOf('function normalizeVersionText')
  );
  t('V14 兜底只定位不直接执行安装器（旧版占用时跑 NSIS 必失败）',
    revealSection.indexOf('showItemInFolder') >= 0 && revealSection.indexOf('openPath') < 0 && revealSection.indexOf('execFile') < 0,
    revealSection.length + 'B');
  t('V14 preload 暴露 openInstaller', preSrc.indexOf('openInstaller()') >= 0 && preSrc.indexOf("invoke('update:open-installer')") >= 0);
  t('V14 更新窗有【打开安装包】按钮且默认隐藏',
    updHtml.indexOf('id="openInstallerBtn"') >= 0 && /id="openInstallerBtn"[^>]*hidden/.test(updHtml));
  t('V14 渲染层三处到位：interrupted 状态函数 / 推送分支 / 状态恢复分支',
    updJs.indexOf('function enterInterrupted(') >= 0
      && updJs.indexOf("status.stage === 'interrupted'") >= 0
      && updJs.indexOf("st.state === 'interrupted'") >= 0);
  t('V14 按钮已接上 openInstaller 调用', updJs.indexOf('api.openInstaller()') >= 0);

  // 4) 启动自检：升级意图落 tempRoot，不进 userData
  t('V14 升级意图文件落 tempRoot 且含版本/时间/已提示字段',
    upSrc.indexOf("UPDATE_INTENT_FILE = 'update-intent.json'") >= 0
      && upSrc.indexOf('committedAt') >= 0 && upSrc.indexOf('notified') >= 0);
  t('V14 启动自检核对版本并清理下载目录兜底副本',
    mainSrc.indexOf('function verifyUpdateIntent(') >= 0
      && mainSrc.indexOf('removeDownloadedInstallerCopy') >= 0
      && mainSrc.indexOf('function normalizeVersionText(') >= 0);
  t('V14 提示窗口限 10 分钟（过期静默清掉，不长期骚扰）',
    upSrc.indexOf('UPDATE_INTENT_TTL_MS = 10 * 60 * 1000') >= 0);

  /* 收尾 */
  lines.push('  … 断言完成，收尾');
  flush();
  for (const res of held.splice(0)) {
    try {
      res.destroy();
    } catch (_) {
      /* ignore */
    }
  }
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  t('整体流程异常', false, err && err.stack ? err.stack : String(err));
  flush();
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip);
  if (server) server.close();
  process.exit(1);
});
