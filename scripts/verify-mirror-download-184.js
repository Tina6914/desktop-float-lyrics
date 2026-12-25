'use strict';

/**
 * v1.8.4 自测：多源下载切换（镜像失败 → 官方兜底）。
 * 用本地假服务器模拟 403 / 500 / 尺寸不符 / 用户取消，纯 node 运行：
 *   node scripts/verify-mirror-download-184.js
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Updater } = require('../js/updater');

let pass = 0;
let fail = 0;
const t = (name, ok, extra) => {
  if (ok) {
    pass += 1;
    console.log('[OK] ' + name);
  } else {
    fail += 1;
    console.log('[NG] ' + name + (extra !== undefined ? ' → ' + extra : ''));
  }
};

const BODY = Buffer.from('D'.repeat(4096), 'utf8');
const SIZE = BODY.length;

function mk(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-mirror-' + tag + '-'));
  return new Updater({
    app: { getVersion: () => '1.8.3' },
    logger: { log() {}, warn() {}, error() {} },
    tempRoot: dir,
  });
}

// 假服务器：/a/ 403、/b/ 200 完整、/c/ 500、/d/ 声明长度不符、/e/ 200 完整
const server = http.createServer((req, res) => {
  const url = String(req.url || '');
  if (url.indexOf('/a/') === 0) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('forbidden');
    return;
  }
  if (url.indexOf('/c/') === 0) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('boom');
    return;
  }
  if (url.indexOf('/d/') === 0) {
    res.writeHead(200, { 'Content-Length': String(SIZE + 128) });
    res.end(BODY);
    return;
  }
  res.writeHead(200, { 'Content-Length': String(SIZE), 'Content-Type': 'application/octet-stream' });
  res.end(BODY);
});

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = (p) => 'http://127.0.0.1:' + port + p;

  // D1：镜像 403 → 官方源兜底成功
  const up1 = mk('d1');
  const r1 = await up1._downloadFromCandidates(
    [
      { name: 'gh-proxy.com', url: url('/a/setup.exe') },
      { name: 'official', url: url('/b/setup.exe') },
    ],
    'installer',
    'setup.exe',
    SIZE,
    null,
    { maxRetries: 1, version: '1.8.4' }
  );
  t('D1 首源 403 后切换到下一源成功', !!(r1 && r1.ok), r1 && (r1.reason || 'ok'));
  t('D1 结果标出实际使用的源', !!(r1 && r1.sourceName === 'official'), r1 && r1.sourceName);
  t('D1 记录两个源的尝试结果', !!(r1 && r1.triedSources && r1.triedSources.length === 2), r1 && (r1.triedSources || []).length);
  t('D1 下到的字节完整', !!(r1 && r1.res && r1.res.size === SIZE), r1 && r1.res && r1.res.size);

  // D2：两个源都 500 → 失败但把每个源都试过
  const up2 = mk('d2');
  const r2 = await up2._downloadFromCandidates(
    [
      { name: 'gh-proxy.com', url: url('/c/setup.exe') },
      { name: 'official', url: url('/c/setup.exe?2') },
    ],
    'installer',
    'setup.exe',
    SIZE,
    null,
    { maxRetries: 0, version: '1.8.4' }
  );
  t('D2 全源失败返回失败', !!(r2 && r2.ok === false), r2 && r2.ok);
  t('D2 失败文案列出已尝试的源', /已尝试|HTTP|失败/.test(String(r2.message)), r2.message);
  t('D2 两源都试过', !!(r2.triedSources && r2.triedSources.length === 2), r2 && (r2.triedSources || []).length);

  // D3：首源声明长度不符（size-mismatch）→ 换源后成功
  const up3 = mk('d3');
  const r3 = await up3._downloadFromCandidates(
    [
      { name: 'ghproxy.net', url: url('/d/setup.exe') },
      { name: 'official', url: url('/e/setup.exe') },
    ],
    'installer',
    'setup.exe',
    SIZE,
    null,
    { maxRetries: 0, version: '1.8.4' }
  );
  t('D3 尺寸不符后换源成功', !!(r3 && r3.ok), r3 && (r3.reason || 'ok'));
  t('D3 结果源为第二个', !!(r3 && r3.sourceName === 'official'), r3 && r3.sourceName);

  // D4：取消 / 磁盘类错误不换源。预置 abortBox.aborted 不会打断下载（downloadFile 只在流式过程中检查），
  // 这里改为对换源门槛做静态核对，行为侧由 D2/D3 覆盖「失败就换、换到底就收口」
  const upSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'updater.js'), 'utf8');
  t(
    'D4 取消与磁盘类错误列为不可换源',
    upSrc.indexOf("const fatal = code === 'aborted' || /^(ENOSPC|EACCES|EPERM|EBUSY)$/.test(code);") >= 0
  );
  t('D4 候选耗尽时同样收口', upSrc.indexOf('if (fatal || index + 1 >= list.length) {') >= 0);

  // D5：候选为空 → 明确失败（不静默）
  const up5 = mk('d5');
  const r5 = await up5._downloadFromCandidates([], 'installer', 'setup.exe', SIZE, null, {});
  t('D5 无候选源时给出 missing-url', !!(r5 && r5.ok === false && r5.reason === 'missing-url'), r5 && r5.reason);

  server.close();
  console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('脚本异常：', err && err.message ? err.message : err);
  try {
    server.close();
  } catch (_) {
    /* ignore */
  }
  process.exit(2);
});