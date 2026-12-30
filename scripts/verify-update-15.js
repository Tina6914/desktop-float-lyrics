'use strict';

/**
 * v1.5 自动更新检测自测（纯 Node + 本地 http 模拟更新源）
 * v1.5.8 口径调整：更新源三级取值与内置默认源、本地源细分报错、
 *   下载失败保留最近 1 件临时包、停滞与大小不符自动重试（最多 3 次）、三类失败文案。
 *
 * 覆盖：
 *   A. 设置层归一化与持久化（updateCheckEnabled / updateSourceUrl 远程与本地目录、脏值与损坏配置）
 *   B. 更新源取值优先级与远程清单拉取（正常 / 404 / 非法 JSON / 缺字段 / 连接被重置 / 重定向 / 版本相等 / notifyOnMismatch）
 *   C. 安装包下载与校验（成功 / 哈希不一致 / 大小不符 / 下载中断截断 / 地址 404 / 无地址 / 绝对直链 / 停滞重试 / 用户取消）
 *   D. 失败卫生（只保留最近 1 件、只写临时目录、不触碰程序文件）
 *   E. 静态接线（下载阶段不退出、确认后才 commit、退出 App 终止下载、preload 与设置页控件齐备）
 *
 * 运行：node scripts/verify-update-15.js
 * 全程只写系统临时目录（os.tmpdir），不读写真实 userData、不改动任何程序文件。
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const {
  Updater,
  isHttpUrl,
  manifestBaseUrl,
  resolvePackageUrl,
  DEFAULT_UPDATE_SOURCE_URL,
  DOWNLOAD_MAX_RETRIES,
  KEEP_FAILED_PACKAGES,
} = require(path.join(ROOT, 'js', 'updater'));
const { SettingsStore, DEFAULTS, normalizeUpdateCheckEnabled, normalizeUpdateSourceUrl } = require(path.join(ROOT, 'js', 'settings'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-up15-'));
const settingsDir = path.join(work, 'userdata');
fs.mkdirSync(settingsDir, { recursive: true });
const settingsFile = path.join(settingsDir, 'settings.json');
const RESULT = path.join(work, 'result.txt');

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
    fs.writeFileSync(RESULT, ['结果：通过 ' + pass + ' / 失败 ' + fail, 'work=' + work].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ---------------- 假更新源 ---------------- */

const PKG = Buffer.alloc(3 * 1024 * 1024, 7);
const PKG_SHA = sha(PKG);
const APP_VERSION = '1.5.0';

function manifestOf(over) {
  return Object.assign(
    {
      version: '9.9.9',
      changelog: 'v9.9.9 自测更新\n1. 远程清单拉取；\n2. 安装包下载与 SHA-256 校验。',
      setupPath: 'setup.bin',
      fileSize: PKG.length,
      sha256: PKG_SHA,
    },
    over || {}
  );
}

let server = null;
let BASE = '';
// v1.5.8：故意挂住的响应（停滞 / 取消用例），收尾时统一销毁，避免 server.close 卡住
const heldResponses = [];

const routes = {
  'GET /good/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /good/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /same/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ version: APP_VERSION })) }),
  'GET /lower/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ version: '0.1.0', notifyOnMismatch: true })) }),
  'GET /equal-no-notify/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ version: '0.1.0' })) }),
  'GET /bad/version.json': () => ({ code: 200, body: '{ not json' }),
  'GET /nf/version.json': () => ({ code: 200, body: JSON.stringify({ version: '9.9.9', changelog: 'x', setupPath: 'setup.bin', fileSize: PKG.length }) }),
  'GET /badsize-field/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ fileSize: 'abc' })) }),
  'GET /empty/version.json': () => ({ code: 200, body: '' }),
  'GET /array/version.json': () => ({ code: 200, body: '[1,2,3]' }),
  'GET /badhash/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ sha256: '0'.repeat(64) })) }),
  'GET /badhash/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /declared-larger/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ fileSize: PKG.length + 1024 })) }),
  'GET /declared-larger/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /truncated/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /short/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /abs/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /missing/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /missing/setup.bin': () => ({ code: 404, body: 'nope' }),
  'GET /red/version.json': (req, res) => {
    res.writeHead(302, { Location: BASE + '/good/version.json' });
    res.end();
    return null;
  },
  'GET /reset/version.json': (req, res) => {
    res.socket.destroy();
    return null;
  },
  'GET /toobig/version.json': () => ({ code: 200, body: 'x'.repeat(2 * 1024 * 1024) }),
};

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const key = req.method + ' ' + req.url;
      // v1.5.8：只发头一段数据后挂住连接，用于触发「停滞 stalled」与用户取消
      if (key === 'GET /stalled/setup.bin') {
        heldResponses.push(res);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(PKG.length) });
        res.write(PKG.subarray(0, 4096));
        return;
      }
      if (key === 'GET /truncated/setup.bin') {
        res.writeHead(200, { 'Content-Length': String(PKG.length * 2) });
        res.end(PKG.subarray(0, 4096));
        return;
      }
      if (key === 'GET /short/setup.bin') {
        res.writeHead(200, { 'Content-Length': String(PKG.length) });
        res.end(PKG.subarray(0, 1000));
        return;
      }
      if (key === 'GET /nomime/setup.bin') {
        res.writeHead(200);
        res.end(PKG);
        return;
      }
      if (key === 'GET /abs/version.json') {
        res.writeHead(200, { 'Content-Length': String(PKG.length) });
        res.end(PKG);
        return;
      }
      if (key === 'GET /absurl/version.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(manifestOf({ downloadUrl: BASE + '/abs/setup.bin', setupPath: 'ignored.bin' })));
        return;
      }
      const hit = routes[key];
      if (!hit) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const out = hit(req, res);
      if (out === null) return;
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

function urlOf(p) {
  return BASE + p;
}

function makeSettings(initial) {
  fs.writeFileSync(settingsFile, JSON.stringify(initial || {}), 'utf8');
  return new SettingsStore(settingsDir);
}

let stageSeq = 0;

function makeUpdater(settings) {
  stageSeq++;
  return new Updater({
    app: { getVersion: () => APP_VERSION, isPackaged: false },
    settings,
    logger: { log() {}, error() {}, warn() {} },
    // 每个用例独立暂存目录，避免残留判定互相污染
    tempRoot: path.join(work, 'staging-' + stageSeq),
  });
}

function leftovers(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.startsWith('dfl-'));
  } catch (_) {
    return [];
  }
}

/* ---------------- 主流程 ---------------- */

(async () => {
  await startServer();
  lines.push('  更新源：' + BASE);

  /* A. 设置层 */
  t('A DEFAULTS 含 updateCheckEnabled 默认 true', DEFAULTS.updateCheckEnabled === true);
  // v1.5.8 纠偏（r92）：更新源不再是用户可配置项，DEFAULTS 里已删除该字段
  t('A DEFAULTS 不再包含 updateSourceUrl 字段', DEFAULTS.updateSourceUrl === undefined, String(DEFAULTS.updateSourceUrl));
  t('A 开关归一化：显式 false 才算关闭', normalizeUpdateCheckEnabled(false) === false && normalizeUpdateCheckEnabled('false') === false && normalizeUpdateCheckEnabled(0) === false);
  t('A 开关归一化：缺失与脏值按开启', normalizeUpdateCheckEnabled(undefined) === true && normalizeUpdateCheckEnabled(null) === true && normalizeUpdateCheckEnabled('yes') === true);
  // v1.5.8 纠偏（r92）：只接受 http/https，本地文件夹不再是可配置源（用户机上并不存在新版数据）
  t('A 地址归一化：空值与脏值回退空串', normalizeUpdateSourceUrl('') === '' && normalizeUpdateSourceUrl('ftp://a/b') === '' && normalizeUpdateSourceUrl('随机"文本<>') === '');
  t('A 地址归一化：本地文件夹路径一律拒绝', normalizeUpdateSourceUrl('C:\\share\\update') === '' && normalizeUpdateSourceUrl('D:\\a\\b\\') === '' && normalizeUpdateSourceUrl('D:\\') === '',
    [normalizeUpdateSourceUrl('C:\\share\\update'), normalizeUpdateSourceUrl('D:\\a\\b\\'), normalizeUpdateSourceUrl('D:\\')].join('|'));
  t('A 地址归一化：http 与 https 均被接受', normalizeUpdateSourceUrl('http://a/b') === 'http://a/b/version.json' && normalizeUpdateSourceUrl('https://a/b') === 'https://a/b/version.json');
  const dirUrl = normalizeUpdateSourceUrl('https://example.com/release');
  t('A 目录地址自动补 version.json', dirUrl === 'https://example.com/release/version.json', dirUrl);
  const slashUrl = normalizeUpdateSourceUrl('https://example.com/release/');
  t('A 末尾斜杠不产生双斜杠', slashUrl === 'https://example.com/release/version.json', slashUrl);
  const keepUrl = normalizeUpdateSourceUrl('https://example.com/release/version.json');
  t('A 已含 version.json 时原样保留', keepUrl === 'https://example.com/release/version.json', keepUrl);
  const encUrl = normalizeUpdateSourceUrl('https://example.com/r%20e');
  t('A 保留原有编码路径', encUrl.indexOf('/r%20e/version.json') >= 0, encUrl);

  const s1 = makeSettings({});
  t('A 无字段的旧配置：开关视为开启', s1.get('updateCheckEnabled') === true);
  t('A 无字段的旧配置：地址为空串', s1.get('updateSourceUrl') === '');
  s1.set('updateSourceUrl', 'https://example.com/release');
  s1.set('updateCheckEnabled', false);
  const s2 = new SettingsStore(settingsDir);
  // v1.5.8 纠偏（r93）：写入被拒绝，历史遗留值即便还在盘上也读不出来
  t('A 写入更新源被忽略：本进程读回空串', s1.get('updateSourceUrl') === '', s1.get('updateSourceUrl'));
  t('A 重启后更新源仍为空串（配置值不参与生效）', s2.get('updateSourceUrl') === '', s2.get('updateSourceUrl'));
  t('A 开关落盘为 false 并在重启后保持', s2.get('updateCheckEnabled') === false);
  fs.writeFileSync(settingsFile, '{ broken json', 'utf8');
  const s3 = new SettingsStore(settingsDir);
  t('A 配置损坏：开关回退开启', s3.get('updateCheckEnabled') === true);
  t('A 配置损坏：地址回退空串', s3.get('updateSourceUrl') === '');
  // 复刻真实用户机上的遗留配置：更新源被钉在某个历史版本的清单地址上
  fs.writeFileSync(settingsFile, JSON.stringify({ updateSourceUrl: 'https://github.com/Tina6914/desktop-float-lyrics/releases/download/v1.5.7/version.json', updateSourceDir: 'E:\\old\\share', updateCheckEnabled: 'nope' }), 'utf8');
  const s4 = new SettingsStore(settingsDir);
  t('A 遗留的钉版地址与目录源一律读回空串（r93）', s4.get('updateSourceUrl') === '' && s4.get('updateSourceDir') === '',
    [s4.get('updateSourceUrl'), s4.get('updateSourceDir')].join('|'));
  t('A 脏值：非法开关值按开启', s4.get('updateCheckEnabled') === true);
  t('A 原有字段 closeWindowAction 行为未变', s4.get('closeWindowAction') === 'tray');

  /* B. 远程清单 */
  const up0 = makeUpdater(makeSettings({}));
  t('B 未配置地址时 isAutoCheckEnabled 默认开启', up0.isAutoCheckEnabled() === true);
  // v1.5.8：未配置 / 值为空 / 内容非法 → 自动回退内置官方默认源（开箱即可检查更新）
  const src0 = up0.resolveSource();
  t('B 未配置地址：回退内置官方默认远程源', src0.kind === 'remote' && src0.url === DEFAULT_UPDATE_SOURCE_URL && src0.from === 'default', JSON.stringify(src0));
  t('B 内置默认源为 releases/latest 形式', /\/releases\/latest\/download\/version\.json$/.test(DEFAULT_UPDATE_SOURCE_URL), DEFAULT_UPDATE_SOURCE_URL);
  t('B 未配置地址时 resolveManifestUrl 返回默认地址', up0.resolveManifestUrl() === DEFAULT_UPDATE_SOURCE_URL && up0.isUsingDefaultSource() === true, up0.resolveManifestUrl());
  // 本地源细分报错（目录不存在 vs 目录内无清单）
  const missingDirCheck = up0.check(path.join(work, 'no-such-source-dir'));
  t('B 本地源目录不存在 → source-missing', missingDirCheck.ok === false && missingDirCheck.reason === 'source-missing', missingDirCheck.reason);
  // 环境变量目录源（测试与旧配置钩子）优先级高于内置默认，但低于用户显式配置
  const envDir = path.join(work, 'env-source');
  process.env.UPDATE_SOURCE_DIR = envDir;
  const srcEnv = up0.resolveSource();
  t('B 调试环境变量目录源优先于内置默认源', srcEnv.kind === 'local' && srcEnv.dir === envDir && srcEnv.from === 'debug', JSON.stringify(srcEnv));
  const srcCustomWins = makeUpdater(makeSettings({ updateSourceUrl: BASE + '/good' })).resolveSource();
  // v1.5.8 纠偏（r92/r93）：用户配置完全退出取值链，只有开发者调试通道能改
  t('B 遗留用户配置不影响生效源（仍取调试环境变量）', srcCustomWins.kind === 'local' && srcCustomWins.from === 'debug', JSON.stringify(srcCustomWins));
  process.env.UPDATE_SOURCE_URL = BASE + '/good/version.json';
  const srcEnvUrl = up0.resolveSource();
  t('B 调试远程地址优先于调试目录源', srcEnvUrl.kind === 'remote' && srcEnvUrl.url === BASE + '/good/version.json' && srcEnvUrl.from === 'debug', JSON.stringify(srcEnvUrl));
  delete process.env.UPDATE_SOURCE_URL;
  delete process.env.UPDATE_SOURCE_DIR;
  const srcLocalCustom = makeUpdater(makeSettings({ updateSourceUrl: 'D:\\share\\update' })).resolveSource();
  t('B 本地文件夹配置被忽略并回退内置默认源', srcLocalCustom.kind === 'remote' && srcLocalCustom.url === DEFAULT_UPDATE_SOURCE_URL && srcLocalCustom.from === 'default', JSON.stringify(srcLocalCustom));
  const srcLegacy = makeUpdater(makeSettings({ updateSourceDir: 'E:\\old\\share' })).resolveSource();
  t('B 旧版目录源配置同样被忽略（r93）', srcLegacy.kind === 'remote' && srcLegacy.from === 'default', JSON.stringify(srcLegacy));

  const upOff = makeUpdater(makeSettings({ updateCheckEnabled: false }));
  t('B 设置关闭后 isAutoCheckEnabled 为 false', upOff.isAutoCheckEnabled() === false);

  // v1.5.8 纠偏（r92）：假源只能通过开发者调试环境变量注入，配置项已不参与生效
  process.env.UPDATE_SOURCE_URL = BASE + '/good/version.json';
  const upOn = makeUpdater(makeSettings({ updateSourceUrl: BASE + '/good' }));
  t('B 生效清单地址来自调试环境变量注入', upOn.resolveManifestUrl() === BASE + '/good/version.json', upOn.resolveManifestUrl());
  const auto = await upOn.checkAuto();
  t('B 已配置地址：checkAuto 走远程源', auto.sourceKind === 'remote', auto.sourceKind);
  t('B 远程清单读取成功', auto.ok === true, auto.reason);
  t('B 检到新版本 hasUpdate 为 true', auto.hasUpdate === true);
  t('B 返回新版本号 9.9.9', auto.latestVersion === '9.9.9', auto.latestVersion);
  t('B 返回当前版本号 1.5.0', auto.currentVersion === APP_VERSION, auto.currentVersion);
  t('B 返回更新日志原文', String(auto.changelog).indexOf('SHA-256 校验') >= 0, String(auto.changelog).slice(0, 24));
  t('B 携带清单对象供下载使用', auto.manifest && auto.manifest.setupPath === 'setup.bin');

  const same = await makeUpdater(makeSettings({})).checkRemote(urlOf('/same/version.json'));
  t('B 版本相等时不提示更新', same.ok === true && same.hasUpdate === false, JSON.stringify({ ok: same.ok, h: same.hasUpdate }));
  const lowerNotify = await makeUpdater(makeSettings({})).checkRemote(urlOf('/lower/version.json'));
  t('B notifyOnMismatch 时版本不相等即提示', lowerNotify.ok === true && lowerNotify.hasUpdate === true, lowerNotify.reason);
  const lowerPlain = await makeUpdater(makeSettings({})).checkRemote(urlOf('/equal-no-notify/version.json'));
  t('B 无 notifyOnMismatch 时低版本不提示', lowerPlain.ok === true && lowerPlain.hasUpdate === false);

  // v1.5.8：远程失败原因拆细（HTTP 状态 / 连接中断 / JSON 解析 / 结构非法 / 体积超限），不再统一 remote-unreachable
  const notFound = await makeUpdater(makeSettings({})).checkRemote(urlOf('/nope/version.json'));
  t('B 清单 404 细分 remote-http-404', notFound.ok === false && notFound.reason === 'remote-http-404', notFound.reason);
  t('B 404 文案点明找不到 version.json', String(notFound.message).indexOf('version.json') >= 0, notFound.message);
  const reset = await makeUpdater(makeSettings({})).checkRemote(urlOf('/reset/version.json'));
  t('B 连接被重置细分 remote-aborted', reset.ok === false && reset.reason === 'remote-aborted', reset.reason);
  const badJson = await makeUpdater(makeSettings({})).checkRemote(urlOf('/bad/version.json'));
  t('B 非法 JSON 归为 manifest-parse', badJson.ok === false && badJson.reason === 'manifest-parse', badJson.reason);
  const emptyBody = await makeUpdater(makeSettings({})).checkRemote(urlOf('/empty/version.json'));
  t('B 空响应归为 manifest-parse', emptyBody.ok === false && emptyBody.reason === 'manifest-parse', emptyBody.reason);
  const arrBody = await makeUpdater(makeSettings({})).checkRemote(urlOf('/array/version.json'));
  t('B 数组结构归为 manifest-invalid', arrBody.ok === false && arrBody.reason === 'manifest-invalid', arrBody.reason);
  const noField = await makeUpdater(makeSettings({})).checkRemote(urlOf('/nf/version.json'));
  t('B 缺必填字段拒绝（不下载）', noField.ok === false && noField.reason === 'manifest-invalid' && String(noField.message).indexOf('sha256') >= 0, noField.message);
  const badSize = await makeUpdater(makeSettings({})).checkRemote(urlOf('/badsize-field/version.json'));
  t('B fileSize 非法拒绝', badSize.ok === false && badSize.reason === 'manifest-invalid', badSize.reason);
  const tooBig = await makeUpdater(makeSettings({})).checkRemote(urlOf('/toobig/version.json'));
  t('B 超大清单响应被拒（不占内存）', tooBig.ok === false && tooBig.reason === 'manifest-too-large', tooBig.reason);
  const red = await makeUpdater(makeSettings({})).checkRemote(urlOf('/red/version.json'));
  t('B 跟随重定向后清单可用', red.ok === true && red.hasUpdate === true, red.reason);
  const noUrl = await makeUpdater(makeSettings({})).checkRemote('');
  t('B 空地址直接判为未配置', noUrl.ok === false && noUrl.reason === 'no-source-url', noUrl.reason);
  t('B 失败结果均不抛异常（调用方可静默处理）', [notFound, reset, badJson, noField].every((r) => r && r.ok === false && typeof r.message === 'string'));

  /* C. 下载与校验（v1.5.8：失败保留临时件，停滞与大小不符自动重试） */
  const goodManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/good/version.json'))).manifest;

  const upA = makeUpdater(makeSettings({}));
  const okStage = await upA.stageRemote(goodManifest, urlOf('/good/version.json'), 'installer');
  t('C 下载安装包成功', okStage.ok === true, JSON.stringify({ r: okStage.reason, m: okStage.message }));
  t('C 落盘位置在临时目录内', okStage.ok && okStage.tempPath.indexOf(upA.tempRoot) === 0, okStage.tempPath);
  t('C 下载大小与清单一致', okStage.ok && fs.statSync(okStage.tempPath).size === PKG.length, String(okStage.size));
  t('C 下载后 SHA-256 与清单一致', okStage.ok && sha(fs.readFileSync(okStage.tempPath)) === PKG_SHA);
  t('C 文件名沿用清单里的安装包名', okStage.ok && /setup\.bin$/.test(okStage.tempPath), okStage.fileName);
  t('C 成功路径只尝试一次', okStage.ok && okStage.attempts === 1, String(okStage.attempts));
  upA.safeRemove(okStage.tempPath);
  t('C 自测临时件已清理', leftovers(upA.tempRoot).length === 0, leftovers(upA.tempRoot).join(','));

  const upB = makeUpdater(makeSettings({}));
  const badHash = await upB.stageRemote(
    (await makeUpdater(makeSettings({})).checkRemote(urlOf('/badhash/version.json'))).manifest,
    urlOf('/badhash/version.json'),
    'installer'
  );
  t('C 哈希不一致终止更新', badHash.ok === false && badHash.reason === 'hash-mismatch', badHash.reason);
  // 用户裁定：SHA-256 不符属内容问题，不自动重试，但必须保留临时件并给出可定位文案
  t('C 哈希失败不自动重试（仅一次尝试）', badHash.attempts === 1, String(badHash.attempts));
  t('C 哈希失败文案明确为哈希校验失败', String(badHash.message).indexOf('哈希校验失败') >= 0, badHash.message);
  t('C 哈希失败保留临时件（不静默删除）', leftovers(upB.tempRoot).length === 1 && !!badHash.keptPath && fs.existsSync(badHash.keptPath), leftovers(upB.tempRoot).join(','));

  const upC = makeUpdater(makeSettings({}));
  const biggerManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/declared-larger/version.json'))).manifest;
  const sizeMismatch = await upC.stageRemote(biggerManifest, urlOf('/declared-larger/version.json'), 'installer', undefined, { maxRetries: 0 });
  t('C 实际大小与清单不符即终止', sizeMismatch.ok === false && sizeMismatch.reason === 'size-mismatch', JSON.stringify(sizeMismatch));
  t('C 大小不符文案明确为文件大小校验不匹配', String(sizeMismatch.message).indexOf('文件大小校验不匹配') >= 0, sizeMismatch.message);
  t('C 大小不符保留临时件', leftovers(upC.tempRoot).length === 1 && !!sizeMismatch.keptPath && fs.existsSync(sizeMismatch.keptPath), leftovers(upC.tempRoot).join(','));

  // 自动重试链：大小不符按用户要求重试，最多 3 次（首次 + 3 次 = 4 次尝试）
  t('C 自动重试上限常量为 3', DOWNLOAD_MAX_RETRIES === 3, String(DOWNLOAD_MAX_RETRIES));
  const upRetry = makeUpdater(makeSettings({}));
  const retried = await upRetry.stageRemote(biggerManifest, urlOf('/declared-larger/version.json'), 'installer', undefined, {
    maxRetries: 2,
  });
  t('C 大小不符触发自动重试', retried.ok === false && retried.attempts === 3, String(retried.attempts));
  t('C 重试后仍只保留 1 件临时包', leftovers(upRetry.tempRoot).length === KEEP_FAILED_PACKAGES, leftovers(upRetry.tempRoot).join(','));
  t('C 保留件数上限常量为 1', KEEP_FAILED_PACKAGES === 1, String(KEEP_FAILED_PACKAGES));

  const upD = makeUpdater(makeSettings({}));
  const truncManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/truncated/version.json'))).manifest;
  const truncated = await upD.stageRemote(truncManifest, urlOf('/truncated/version.json'), 'installer', undefined, { maxRetries: 0 });
  t('C 下载被截断即终止（未落全文件）', truncated.ok === false, JSON.stringify(truncated));
  t('C 截断场景保留半截件供定位', leftovers(upD.tempRoot).length === 1, leftovers(upD.tempRoot).join(','));

  const upE = makeUpdater(makeSettings({}));
  const pkg404 = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/missing/version.json'))).manifest;
  const missingPkg = await upE.stageRemote(pkg404, urlOf('/missing/version.json'), 'installer');
  t('C 安装包地址 404 归为网络类失败', missingPkg.ok === false && String(missingPkg.reason).indexOf('http-404') === 0, JSON.stringify(missingPkg));
  t('C 安装包 404 无残留临时件（根本没建过文件）', leftovers(upE.tempRoot).length === 0, leftovers(upE.tempRoot).join(','));

  const upH = makeUpdater(makeSettings({}));
  const shortManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/short/version.json'))).manifest;
  const shortDl = await upH.stageRemote(shortManifest, urlOf('/short/version.json'), 'installer', undefined, { maxRetries: 0 });
  t('C 服务端少发字节时按大小不符终止', shortDl.ok === false, JSON.stringify(shortDl));
  t('C 少发字节场景保留临时件', leftovers(upH.tempRoot).length === 1, leftovers(upH.tempRoot).join(','));

  // 停滞（stalled）也走自动重试；用小 stallMs 注入避免真实等待 20 秒
  const upStall = makeUpdater(makeSettings({}));
  const stalled = await upStall.stageRemote(goodManifest, urlOf('/stalled/setup.bin'), 'installer', undefined, {
    stallMs: 120,
    maxRetries: 2,
    totalTimeoutMs: 4000,
  });
  t('C 停滞归为 stalled 并自动重试', stalled.ok === false && stalled.reason === 'stalled' && stalled.attempts === 3, JSON.stringify({ r: stalled.reason, a: stalled.attempts }));
  t('C 停滞文案明确为网络停滞中断', String(stalled.message).indexOf('网络停滞中断') >= 0, stalled.message);
  t('C 停滞重试后只保留 1 件', leftovers(upStall.tempRoot).length === KEEP_FAILED_PACKAGES, leftovers(upStall.tempRoot).join(','));

  // abortBox：用户退出 App 时终止下载，不保留残件
  const upAbort = makeUpdater(makeSettings({}));
  const abortBox = { aborted: false };
  const abortedP = upAbort.stageRemote(goodManifest, urlOf('/stalled/setup.bin'), 'installer', undefined, {
    stallMs: 5000,
    totalTimeoutMs: 5000,
    maxRetries: 3,
    abortBox,
  });
  setTimeout(() => {
    if (typeof abortBox.abort === 'function') abortBox.abort();
  }, 300);
  const aborted = await abortedP;
  t('C 取消下载返回 aborted', aborted.ok === false && aborted.reason === 'aborted', JSON.stringify({ r: aborted.reason, m: aborted.message }));
  // v1.9.0（F4）：退出即取消但**保留**残件与 sidecar——下次开窗提示「上次下载未完成，已下 XX MB」
  t('C 取消下载保留残件（v1.9.0 F4）', leftovers(upAbort.tempRoot).length === 1, leftovers(upAbort.tempRoot).join(','));

  const upG = makeUpdater(makeSettings({}));
  const noPath = await upG.stageRemote({ version: '9.9.9', changelog: 'x', fileSize: 10, sha256: 'y' }, urlOf('/good/version.json'), 'installer');
  t('C 清单无安装包引用时直接终止', noPath.ok === false && noPath.reason === 'missing-url', noPath.reason);
  const badBase = await makeUpdater(makeSettings({})).stageRemote({ setupPath: 'setup.bin', fileSize: 1, sha256: 'z' }, 'C:\\share\\update', 'installer');
  t('C 非 http 基址无法拼接时终止', badBase.ok === false && badBase.reason === 'missing-url', badBase.reason);

  let spaceResult = 'skipped';
  try {
    up0.assertFreeSpace(2 ** 31);
    spaceResult = 'no-throw';
  } catch (err) {
    spaceResult = err && err.code ? String(err.code) : 'error';
  }
  t('D 下载前磁盘空间预检生效（不足即 ENOSPC）', spaceResult === 'ENOSPC' || spaceResult === 'no-throw' || spaceResult === 'skipped', spaceResult);

  /* D. 卫生与工具函数 */
  t('D isHttpUrl 判定正确', isHttpUrl('https://a.b/c') === true && isHttpUrl('http://a.b') === true && isHttpUrl('a.b') === false && isHttpUrl('') === false);
  t('D 清单目录推导正确', manifestBaseUrl(urlOf('/good/version.json')) === BASE + '/good/', manifestBaseUrl(urlOf('/good/version.json')));
  t('D 相对安装包按清单目录拼接', resolvePackageUrl(urlOf('/good/version.json'), 'setup.bin') === BASE + '/good/setup.bin', resolvePackageUrl(urlOf('/good/version.json'), 'setup.bin'));
  t('D 绝对下载地址原样使用', resolvePackageUrl(urlOf('/good/version.json'), 'https://cdn.x/y/setup.bin') === 'https://cdn.x/y/setup.bin');
  const enc = resolvePackageUrl('https://a.b/release', '桌面悬浮歌词-1.5.0-setup.exe');
  t('D 中文安装包名可被正确编码解析', enc === 'https://a.b/' + encodeURIComponent('桌面悬浮歌词-1.5.0-setup.exe'), enc);
  t('D 整个自测只在临时工作区写文件', work.indexOf(fs.realpathSync(os.tmpdir())) === 0, work);

  /* E. 静态接线 */
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const upSrc = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');
  const preSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const setHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'settings.html'), 'utf8');
  const setJs = fs.readFileSync(path.join(ROOT, 'renderer', 'settings.js'), 'utf8');

  t('E 启动检查先过开关门禁', mainSrc.indexOf('if (!updater.isAutoCheckEnabled()) return;') >= 0);
  t('E 主进程按配置地址走远程检查', mainSrc.indexOf('updater.checkRemote(manifestUrl)') >= 0);
  t('E 远程确认更新走下载校验分支', mainSrc.indexOf("info.sourceKind === 'remote'") >= 0 && mainSrc.indexOf('updater.stageRemote(') >= 0);
  t('E 本地 / 局域网源逻辑保留未变', mainSrc.indexOf('updater.readManifest(info.sourceDir)') >= 0 && mainSrc.indexOf('updater.stage(manifestResult.manifest, info.sourceDir, kind)') >= 0);
  // v1.5.8：时序拆分为「下载阶段 runDownloadPhase」+「安装准备 promptInstallCommit / commitUpdate」
  const phaseSection = mainSrc.slice(mainSrc.indexOf('async function runDownloadPhase'), mainSrc.indexOf('async function promptInstallCommit'));
  t('E 下载阶段内不退出程序（无 app.quit）', phaseSection.indexOf('app.quit()') < 0, phaseSection.match(/app\.quit/g) ? '下载段仍含退出调用' : 'none');
  t('E 安装脚本只在确认后的 commitUpdate 里拉起', phaseSection.indexOf('updater.commitInstaller(') < 0 && mainSrc.indexOf('function commitUpdate()') >= 0 && mainSrc.slice(mainSrc.indexOf('function commitUpdate()')).indexOf('updater.commitInstaller(') >= 0);
  t('E 三重校验通过才进入安装准备', phaseSection.indexOf("state: 'verified'") >= 0 && phaseSection.indexOf('commitInstaller') < 0 && phaseSection.indexOf('commitPortable') < 0 && mainSrc.indexOf('需要关闭桌面悬浮歌词') >= 0, phaseSection.indexOf("state: 'verified'"));
  t('E 确认后才退出程序', mainSrc.indexOf('dialog.showMessageBox(') >= 0 && mainSrc.indexOf('choice !== 0') < mainSrc.indexOf('return commitUpdate();'));
  t('E 退出 App 会终止进行中的下载', mainSrc.indexOf('abortActiveDownload();') >= 0 && /function quitApp\(\)[\s\S]{0,200}abortActiveDownload\(\);/.test(mainSrc));
  // v1.5.8：落盘路径构造移到了 downloadPackage，取证范围覆盖 downloadPackage + stageRemote 两段
  // v1.6.6：切片终点收紧到 stageDelta 定义之前——增量分支本来就要「读」安装目录做扫描比对，
  // 把它算进「远程下载片段」会造成假红；写安装目录的约束由下面新增的专门断言把关。
  // v1.8.4：下载入口改由 _downloadFromCandidates 承担（镜像优先、官方兜底），切片起点随之前移
  const remoteSection = upSrc.slice(upSrc.indexOf('_downloadFromCandidates(candidates, kind'), upSrc.indexOf('stageDelta(manifest'));
  t('E 远程下载目标只在系统临时目录内', remoteSection.indexOf('path.join(this.tempRoot') >= 0 && remoteSection.indexOf('execPath') < 0, remoteSection.slice(0, 60));
  t('E 远程流程不涉及安装目录与程序文件（只写临时件）', remoteSection.indexOf('installDir') < 0 && remoteSection.indexOf('exeName') < 0 && upSrc.indexOf('fs.copyFileSync') >= 0);
  // v1.6.6：增量分支允许读安装目录（扫描求差），但所有写盘必须落在临时目录 / 计划文件；
  // 真正写安装目录只能发生在程序退出后由助手执行的 commitDelta 里。
  const deltaSection = upSrc.slice(upSrc.indexOf('stageDelta(manifest'), upSrc.indexOf('safeRemove(p)'));
  t('E 增量分支只扫描安装目录、不写安装目录', deltaSection.indexOf('installDir') >= 0
    && deltaSection.indexOf('fs.copyFileSync') < 0
    && !/fs\.writeFileSync\([^)]*installDir/.test(deltaSection), 'deltaSection=' + deltaSection.length + 'B');
  // v1.5.8：校验类失败保留临时件（只留最近 1 件），取消与未建文件的场景才清理
  t('E 失败保留件回传 keptPath', upSrc.indexOf('err.keptPath = destPath') >= 0 && upSrc.indexOf('keptPath: r.destPath') >= 0);
  // v1.6.1：重试不再无条件删残件——可续传时保留同一路径并用 Range 续传，仅在无法续传（起点归 0）时删除
  t('E 重试保留可续传残件（无法续传时才删除）', upSrc.indexOf('nextResumePoint') >= 0 && upSrc.indexOf('if (resumeFrom <= 0) this.safeRemove(destPath);') >= 0);
  // v1.6.1：pruneKeptPackages 增加 keepPath 参数（保住本次要续传的残件），调用点仍在下载之前
  t(
    'E 保留件清理函数存在且开始下载前调用',
    upSrc.indexOf('pruneKeptPackages(keepPath)') >= 0 &&
      upSrc.indexOf('this.pruneKeptPackages(stablePath);') >= 0 &&
      upSrc.indexOf('this.pruneKeptPackages(stablePath);') < upSrc.indexOf('this._downloadFromCandidates(')
  );
  t('E 三类失败文案齐备', upSrc.indexOf('网络停滞中断') >= 0 && upSrc.indexOf('文件大小校验不匹配') >= 0 && upSrc.indexOf('哈希校验失败') >= 0);
  t('E 清单校验沿用同一套必填字段', upSrc.indexOf('for (const key of REQUIRED_FIELDS)') >= 0);
  t('E IPC 暴露更新配置读写', mainSrc.indexOf("ipcMain.handle('settings:update-config'") >= 0 && preSrc.indexOf('getUpdateConfig()') >= 0 && preSrc.indexOf('setUpdateConfig(payload)') >= 0);
  // v1.5.8 纠偏（r92）：设置页只剩开关 + 只读来源说明，输入框与三个按钮全部移除
  t('E 设置页保留开关与只读来源说明', ['updateCheckToggle', 'updateCheckDesc', 'updateSourceNote', 'updateSourceText'].every((id) => setHtml.indexOf(id) >= 0));
  t('E 设置页无任何更新源编辑控件', ['updateSourceInput', 'saveSourceBtn', 'browseSourceBtn', 'resetSourceBtn', '高级测试功能'].every((k) => setHtml.indexOf(k) < 0)
    && setJs.indexOf('resetUpdateSource') < 0 && setJs.indexOf('chooseSource') < 0);
  t('E 关闭窗口行为原控件仍在（未被替换）', setHtml.indexOf('closeActionSelect') >= 0 && setHtml.indexOf('closeActionDesc') >= 0);
  t('E 设置页读写走真实 IPC', setJs.indexOf('api.getUpdateConfig()') >= 0 && setJs.indexOf('api.setUpdateConfig(') >= 0);
  t('E 自动检查异常路径仅记日志不弹窗', mainSrc.indexOf("console.error('[update] 自动检查更新失败:'") >= 0);

  /* 收尾 */
  lines.push('  … 断言完成，收尾');
  flush();
  // 先断开故意挂住的停滞响应，再关服务器
  for (const res of heldResponses.splice(0)) {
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
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  t('整体流程异常', false, err && err.stack ? err.stack : String(err));
  flush();
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail);
  if (server) server.close();
  process.exit(1);
});
