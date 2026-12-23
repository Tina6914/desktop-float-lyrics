'use strict';

/**
 * v1.6.6 专项：增量差异算法与 zip 容器
 *
 * 覆盖纯函数层面的所有判定，不碰网络、不碰真实安装目录：
 *   1) 业务区边界（isBusinessRel）——只认 resources/**，拒绝穿越与运行时文件；
 *   2) 差异计划（planDiff）——新增 / 替换 / 删除 / 不变 四类，以及超阈值即转全量；
 *   3) 解包校验（verifyStaging）——缺文件、字节不符都必须被判失败；
 *   4) 计划生成（buildPlan）——app.asar 必须排在最后（版本切换点）；
 *   5) zip 读写（writeZip / readZip）——往返一致、中文名不乱码、拒绝 `..` 条目。
 *
 * 纯 Node，无网络、无 PowerShell。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'js', 'patch.js'));
const ZIP = require(path.join(ROOT, 'js', 'zip.js'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-patch-diff-'));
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
    fs.writeFileSync(RESULT, ['结果：通过 ' + pass + ' / 失败 ' + fail].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}
function writeFile(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}
function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/* ---------------- 1) 业务区边界 ---------------- */

const boundary = [
  ['resources/app.asar', true],
  ['resources/scripts/pipeline/worker.py', true],
  ['resources/app-update.yml', false],
  ['resources/pack-manifest.json', false],
  ['locales/af.pak', false],
  ['app.asar', false],
  ['resources/../../evil.js', false],
  ['C:/Windows/system32/x.dll', false],
  ['resources/scripts/../../../x.js', false],
];
for (const [rel, want] of boundary) {
  t('业务边界 ' + rel + ' → ' + want, P.isBusinessRel(rel) === want);
}

/* ---------------- 2) 差异计划 ---------------- */

const pack = {
  files: [
    { p: 'resources/app.asar', s: 10, h: sha('NEWASAR001') },
    { p: 'resources/scripts/a.ps1', s: 8, h: sha('NEWA0001') },
    { p: 'resources/scripts/new.py', s: 8, h: sha('NEWP0001') },
  ],
};
const local = {
  'resources/app.asar': { s: 10, h: sha('OLDASAR001') }, // 内容变了
  'resources/scripts/a.ps1': { s: 8, h: sha('NEWA0001') }, // 一模一样
  'resources/scripts/gone.png': { s: 4, h: sha('GONE') }, // 新版不要了
};
const diff = P.planDiff(pack, local);
t('差异：待写 2 个（1 替换 + 1 新增）', diff.toWrite.length === 2 && diff.toWrite.some((x) => x.p === 'resources/app.asar'), JSON.stringify(diff.toWrite.map((x) => x.p)));
t('差异：新增 1 个（new.py）', diff.toWrite.some((x) => x.p === 'resources/scripts/new.py' && x.reason === 'added'));
t('差异：替换项标 changed', diff.toWrite.some((x) => x.p === 'resources/app.asar' && x.reason === 'changed'));
t('差异：删除 1 个（gone.png）', diff.toDelete.length === 1 && diff.toDelete[0].p === 'resources/scripts/gone.png');
t('差异：不改动同字节文件', diff.unchanged.length === 1 && diff.unchanged[0] === 'resources/scripts/a.ps1');
t('差异：下载量与替换体积一致', diff.stats.downloadBytes === diff.toWrite.reduce((n, x) => n + x.s, 0));

// 超阈值 → 必须转全量（宁可多下安装包，也不做一次异常大替换）
const hugePack = { files: [] };
const hugeLocal = {};
for (let i = 0; i < 300; i++) {
  hugePack.files.push({ p: 'resources/f' + i + '.js', s: 1, h: sha('v' + i) });
  hugeLocal['resources/f' + i + '.js'] = { s: 1, h: sha('old' + i) };
}
const huge = P.planDiff(hugePack, hugeLocal);
t('超阈值：文件数过多 → 拒绝增量', huge.ok === false && huge.reason === 'delta-too-big');

const manyDeletes = P.planDiff({ files: [] }, (() => {
  const o = {};
  for (let i = 0; i < 60; i++) o['resources/x' + i + '.js'] = { s: 1, h: 'h' };
  return o;
})());
t('超阈值：删除过多 → 拒绝增量', manyDeletes.ok === false && manyDeletes.reason === 'delete-too-big');

/* ---------------- 3) 解包校验 ---------------- */

const stageDir = path.join(work, 'stage');
writeFile(path.join(stageDir, 'resources', 'app.asar'), 'NEWASAR001');
writeFile(path.join(stageDir, 'resources', 'scripts', 'a.ps1'), 'NEWA0001');
writeFile(path.join(stageDir, 'resources', 'scripts', 'new.py'), 'NEWP0001');
const ok1 = P.verifyStaging(stageDir, pack.files);
t('校验：三个文件字节全对 → 通过', ok1.ok === true, JSON.stringify(ok1.problems));
const bad1 = P.verifyStaging(stageDir, pack.files.concat([{ p: 'resources/missing.js', s: 1, h: 'x' }]));
t('校验：缺文件 → 失败', bad1.ok === false && bad1.problems.some((x) => x.why === 'missing'));
writeFile(path.join(stageDir, 'resources', 'scripts', 'a.ps1'), 'NEWA0002');
const bad2 = P.verifyStaging(stageDir, pack.files);
t('校验：内容不符 → 失败且指明 sha256', bad2.ok === false && bad2.problems.some((x) => x.why === 'sha256'));

/* ---------------- 4) 计划生成 ---------------- */

const plan = P.buildPlan({
  installDir: 'D:/inst',
  stagingDir: stageDir,
  backupDir: 'D:/backup',
  targetExe: 'D:/inst/app.exe',
  expectedVersion: '9.9.9',
  diff: {
    toWrite: [
      { p: 'resources/app.asar', s: 10, h: 'x' },
      { p: 'resources/scripts/a.ps1', s: 8, h: 'y' },
    ],
    toDelete: [{ p: 'resources/gone.png', s: 4 }],
    stats: {},
  },
  exePatch: null,
  pack,
});
t('计划：app.asar 排在最后', plan.writes[plan.writes.length - 1].p === 'resources/app.asar', JSON.stringify(plan.writes.map((w) => w.p)));
t('计划：删除项保留绝对路径', plan.deletes[0].dst === path.join('D:/inst', 'resources/gone.png'));
t('计划：落账路径在 resources 下', plan.manifestPath === path.join('D:/inst', 'resources/pack-manifest.json'));
t('计划：清单版本随 expectedVersion', plan.manifest.appVersion === '9.9.9');

/* ---------------- 5) zip 读写 ---------------- */

const items = [
  { name: 'resources/app.asar', data: Buffer.from('asar-bytes-中文-路径') },
  { name: 'resources/scripts/pipeline/worker.py', data: Buffer.from('print(1)') },
];
const buf = ZIP.writeZip(items);
const back = ZIP.readZip(buf);
t('zip：条目数一致', back.length === items.length);
t('zip：中文内容往返一致', back[0].data.toString('utf8') === 'asar-bytes-中文-路径');
t('zip：python 入口条目名保留正斜杠', back[1].name === 'resources/scripts/pipeline/worker.py');

const evil = ZIP.writeZip([{ name: 'resources/../../evil.js', data: Buffer.from('x') }]);
let evilRejected = false;
try {
  ZIP.readZip(evil);
} catch (_) {
  evilRejected = true;
}
t('zip：拒绝路径穿越条目', evilRejected === true);

// 解包落盘
const outDir = path.join(work, 'unzip');
const written = ZIP.extractTo(buf, outDir);
t('zip：解包写出 2 个文件', written.length === 2 && fs.existsSync(path.join(outDir, 'resources', 'app.asar')));
t('zip：解包内容与原始一致', fs.readFileSync(path.join(outDir, 'resources', 'scripts', 'pipeline', 'worker.py'), 'utf8') === 'print(1)');

flush();
console.log('结果：通过 ' + pass + ' / 失败 ' + fail);
console.log(lines.join('\n'));
process.exit(fail ? 1 : 0);