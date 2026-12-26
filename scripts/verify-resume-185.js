'use strict';

/**
 * v1.8.5 自测：陈旧事务件清理（staging 壳 / 过期 sidecar）+ 增量包纳入保留计数。
 * 纯 node 运行：node scripts/verify-resume-185.js
 */

const fs = require('node:fs');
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-prune-185-'));
const p = (n) => path.join(dir, n);
const up = new Updater({
  app: { getVersion: () => '1.8.4' },
  logger: { log() {}, warn() {}, error() {} },
  tempRoot: dir,
});

fs.mkdirSync(p('dfl-pack-1.8.2'), { recursive: true });
fs.writeFileSync(path.join(p('dfl-pack-1.8.2'), 'x.txt'), 'x');
fs.writeFileSync(p('dfl-installer-setup.bin'), Buffer.alloc(1024, 5));
fs.writeFileSync(
  p('dfl-installer-setup.bin.part.json'),
  JSON.stringify({ version: '9999.0.0', expectedSize: 2097152, bytes: 1024 })
);
const oldSec = Date.now() / 1000 - 8 * 24 * 60 * 60;
fs.utimesSync(p('dfl-installer-setup.bin'), oldSec, oldSec);
fs.utimesSync(p('dfl-installer-setup.bin.part.json'), oldSec, oldSec);
fs.writeFileSync(p('dfl-portable-x.part.json'), JSON.stringify({ version: '1.8.4', expectedSize: 10, bytes: 2 }));

up.pruneStaleArtifacts();
t('T1 staging 壳被清', !fs.existsSync(p('dfl-pack-1.8.2')));
t(
  'T1 过期 sidecar 与其残件一并被清',
  !fs.existsSync(p('dfl-installer-setup.bin.part.json')) && !fs.existsSync(p('dfl-installer-setup.bin'))
);
t('T2 新鲜 sidecar 保留', fs.existsSync(p('dfl-portable-x.part.json')));

fs.rmSync(p('dfl-portable-x.part.json'), { force: true });
fs.writeFileSync(p('dfl-pack-files-1.8.3.zip'), 'old');
const tA = Date.now() / 1000 - 3 * 3600;
fs.utimesSync(p('dfl-pack-files-1.8.3.zip'), tA, tA);
fs.writeFileSync(p('dfl-pack-files-1.8.4.zip'), 'new');
const removed = up.pruneKeptPackages('');
t(
  'T3 增量包参与保留计数，只留最近 1 件',
  fs.existsSync(p('dfl-pack-files-1.8.4.zip')) && !fs.existsSync(p('dfl-pack-files-1.8.3.zip')),
  JSON.stringify(removed)
);

console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);