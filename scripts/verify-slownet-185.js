'use strict';

/**
 * v1.8.5 自测：慢网不再被判超时（总时长固定 6 小时；失败只看 20 秒停滞）。
 * 纯 node 运行：node scripts/verify-slownet-185.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const U = require('../js/updater');
const { Updater } = U;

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

const HOUR = 60 * 60 * 1000;
t(
  'T1 任何体积的总时长上限都是 6 小时（不再随体积折算）',
  U.resolveTotalTimeout(0) === 6 * HOUR && U.resolveTotalTimeout(78442426) === 6 * HOUR,
  U.resolveTotalTimeout(78442426)
);
t('T2 停滞超时仍为 20 秒', U.DOWNLOAD_STALL_MS === 20000, U.DOWNLOAD_STALL_MS);
t('T2 8 KB/s 常量保留但不再参与超时推导', U.DOWNLOAD_MIN_BYTES_PER_SEC === 8192, U.DOWNLOAD_MIN_BYTES_PER_SEC);

(async () => {
  const PORT = 47000 + (process.pid % 1000);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': 4096 });
    let n = 0;
    const iv = setInterval(() => {
      n += 1;
      res.write(Buffer.alloc(512, 7));
      if (n >= 8) {
        clearInterval(iv);
        res.end();
      }
    }, 120);
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-slow-185-'));
  const up = new Updater({
    app: { getVersion: () => '1.8.4' },
    logger: { log() {}, warn() {}, error() {} },
    tempRoot: dir,
  });
  const t0 = Date.now();
  const r = await up.downloadPackage('http://127.0.0.1:' + PORT + '/slow.bin', 'installer', 'slow.bin', 4096, null, {});
  const ms = Date.now() - t0;
  t('T3 慢速但持续有数据的下载成功（不因总时长被砍）', !!(r && r.ok), r && r.reason);
  t('T3 落盘字节与清单一致', !!(r && r.res && r.res.size === 4096), r && r.res && r.res.size);
  t('T3 确实分多片到达（耗时 ≥ 800ms）', ms >= 800, ms);

  await new Promise((resolve) => server.close(resolve));
  console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();