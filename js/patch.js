'use strict';

/**
 * 增量更新：安装目录扫描与差异计划（v1.6.6）
 *
 * 只做三件事，且全部在主进程完成 —— 助手脚本只按结果搬文件，不做任何判断：
 *   1. 扫描安装目录 `resources/**`（业务文件区），算出每个文件的 size + sha256；
 *   2. 与本版清单求差集：该覆盖的（toWrite）、该删的（toDelete）；
 *   3. 校验解包后的文件字节与清单一致，产出交给助手的 patch-plan。
 *
 * 边界（安全底线）：
 * - 只碰 `resources/**`。exe/dll/pak/locales/`resources/app-update.yml` 一律不进计划——
 *   运行时文件由 Electron 决定，误删会让程序起不来。
 * - 用户数据不在安装目录里（userData 在 %APPDATA%），本模块不接触任何 userData 路径。
 * - 删除数量或体积异常（清单与本地严重不匹配）时直接返回「转全量」，宁可多下一次安装包，
 *   也不做一次大面积误删。
 */

// v1.8.3：要哈希 / 遍历 / stat 安装目录里的 `resources/app.asar`，
// 被打过 asar 补丁的 fs 会把它当 asar 包处理并抛 `Invalid package`；统一走 fsx。
const { fs } = require('./fsx');
const path = require('node:path');
const crypto = require('node:crypto');

/** 业务区：安装目录下唯一允许增/替/删的范围 */
const BUSINESS_DIR = 'resources';
/** 在 resources 下但不属于我们业务文件（electron-builder 的运行时配套 / 本模块自写的账本） */
const RESOURCE_EXCLUDES = new Set(['app-update.yml', 'elevate.exe', 'pack-manifest.json']);

/** 单个文件/总量的安全阈值：超过就认为「这不是一次小增量」，转全量更稳 */
const DELTA_MAX_WRITE_BYTES = 8 * 1024 * 1024;
const DELTA_MAX_WRITE_FILES = 200;
const DELTA_MAX_DELETE_FILES = 50;
const DELTA_MAX_DELETE_BYTES = 5 * 1024 * 1024;

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function normalizeRel(rel) {
  return String(rel || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/** 条目是否落在业务区且安全（不含 `..`、不是绝对路径、不在排除表） */
function isBusinessRel(rel) {
  const r = normalizeRel(rel);
  if (!r || r.startsWith('/') || /^[a-zA-Z]:/.test(r)) return false;
  const segs = r.split('/');
  if (segs.some((s) => s === '..' || s === '')) return false;
  if (segs[0] !== BUSINESS_DIR) return false;
  if (segs.length === 2 && RESOURCE_EXCLUDES.has(segs[1])) return false;
  if (segs.length > 2 && RESOURCE_EXCLUDES.has(segs.slice(1).join('/'))) return false;
  return true;
}

function walk(root, rel) {
  const out = [];
  const base = rel ? path.join(root, rel.split('/').join(path.sep)) : root;
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const ent of entries) {
    const sub = rel ? rel + '/' + ent.name : ent.name;
    if (ent.isDirectory()) out.push(...walk(root, sub));
    else if (ent.isFile() && isBusinessRel(sub)) out.push(sub);
  }
  return out;
}

/**
 * 扫描安装目录业务区。
 *
 * @param {string} installDir 安装目录（含 resources 的那一层）
 * @returns {{ok:boolean, reason?:string, files?:Object<string,{s:number,h:string}>}}
 */
function scanInstallDir(installDir) {
  const resDir = path.join(installDir, BUSINESS_DIR);
  if (!fs.existsSync(resDir)) {
    return { ok: false, reason: 'no-resources', message: '安装目录缺少 resources 目录：' + resDir };
  }
  const files = {};
  try {
    for (const rel of walk(installDir, BUSINESS_DIR)) {
      const abs = path.join(installDir, rel.split('/').join(path.sep));
      const st = fs.statSync(abs);
      files[rel] = { s: st.size, h: sha256File(abs) };
    }
  } catch (err) {
    return { ok: false, reason: 'scan-failed', message: '扫描安装目录失败：' + (err && err.message ? err.message : String(err)) };
  }
  return { ok: true, files };
}

/**
 * 与清单求差集。
 *
 * @param {{files:Array<{p:string,s:number,h:string}>}} pack
 * @param {Object<string,{s:number,h:string}>} localFiles
 */
function planDiff(pack, localFiles) {
  const list = (pack && Array.isArray(pack.files) ? pack.files : []).filter((f) => isBusinessRel(f.p));
  const desired = new Map(list.map((f) => [normalizeRel(f.p), f]));
  const local = localFiles || {};

  const toWrite = [];
  const unchanged = [];
  for (const [rel, meta] of desired) {
    const cur = local[rel];
    if (cur && cur.s === meta.s && String(cur.h).toLowerCase() === String(meta.h).toLowerCase()) {
      unchanged.push(rel);
    } else {
      toWrite.push({ p: rel, s: meta.s, h: meta.h, reason: cur ? 'changed' : 'added' });
    }
  }

  const toDelete = [];
  for (const rel of Object.keys(local)) {
    if (!desired.has(rel)) toDelete.push({ p: rel, s: local[rel].s });
  }

  const writeBytes = toWrite.reduce((n, f) => n + f.s, 0);
  const deleteBytes = toDelete.reduce((n, f) => n + f.s, 0);
  const stats = {
    writeFiles: toWrite.length,
    writeBytes,
    deleteFiles: toDelete.length,
    deleteBytes,
    unchangedFiles: unchanged.length,
    downloadBytes: writeBytes,
  };

  let fallback = '';
  if (toWrite.length > DELTA_MAX_WRITE_FILES || writeBytes > DELTA_MAX_WRITE_BYTES) {
    fallback = 'delta-too-big';
  } else if (toDelete.length > DELTA_MAX_DELETE_FILES || deleteBytes > DELTA_MAX_DELETE_BYTES) {
    fallback = 'delete-too-big';
  }

  return { ok: !fallback, reason: fallback, toWrite, toDelete, unchanged, stats };
}

/**
 * 校验解包目录：清单里每个文件都必须存在、大小与 sha256 都对得上。
 * 任一处不符就整体失败（不做「部分文件可用」的将就，避免装出半新半旧的目录）。
 */
function verifyStaging(stagingDir, files) {
  const problems = [];
  for (const f of files || []) {
    const abs = path.join(stagingDir, normalizeRel(f.p).split('/').join(path.sep));
    try {
      const st = fs.statSync(abs);
      if (st.size !== f.s) {
        problems.push({ p: f.p, why: 'size', expected: f.s, actual: st.size });
        continue;
      }
      const h = sha256File(abs);
      if (String(h).toLowerCase() !== String(f.h).toLowerCase()) {
        problems.push({ p: f.p, why: 'sha256', expected: f.h, actual: h });
      }
    } catch (_) {
      problems.push({ p: f.p, why: 'missing' });
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * 生成交给助手的计划文件内容。
 *
 * 助手只按此文件执行：备份 → exe 块补丁 → 逐文件覆盖（app.asar 最后）→ 删除 → 落账 → 启动。
 * 所有路径都是绝对路径，助手不做任何拼接推断。
 *
 * @param {object} o
 * @param {string} o.installDir
 * @param {string} o.stagingDir 解包目录（含 resources/**）
 * @param {string} o.backupDir 备份目录
 * @param {string} o.targetExe 新版 exe 绝对路径（启动用）
 * @param {string} o.expectedVersion
 * @param {object} o.diff planDiff 结果
 * @param {object} [o.exePatch] 清单里的 exePatch
 * @param {object} [o.pack] 完整 pack 清单（落账用）
 */
function buildPlan(o) {
  const installDir = String(o.installDir || '');
  const stagingDir = String(o.stagingDir || '');
  const exePatch = o.exePatch || null;
  const writes = (o.diff ? o.diff.toWrite : []).slice();
  // app.asar 是版本切换点，放最后替换：前面失败时目录还停留在旧版本可用状态
  writes.sort((a, b) => {
    const ka = /^resources\/app\.asar$/i.test(a.p) ? 1 : 0;
    const kb = /^resources\/app\.asar$/i.test(b.p) ? 1 : 0;
    return ka - kb;
  });

  const manifest = {
    appVersion: String(o.expectedVersion || ''),
    updatedAt: new Date().toISOString(),
    files: (o.pack && Array.isArray(o.pack.files) ? o.pack.files : []).map((f) => ({ p: f.p, s: f.s, h: f.h })),
  };

  return {
    schema: 1,
    appVersion: String(o.expectedVersion || ''),
    installDir,
    stagingDir,
    backupDir: String(o.backupDir || ''),
    targetExe: String(o.targetExe || ''),
    exePatch,
    writes: writes.map((w) => ({
      p: normalizeRel(w.p),
      src: path.join(stagingDir, normalizeRel(w.p).split('/').join(path.sep)),
      dst: path.join(installDir, normalizeRel(w.p).split('/').join(path.sep)),
      s: w.s,
      h: w.h,
    })),
    deletes: (o.diff ? o.diff.toDelete : []).map((d) => ({
      p: normalizeRel(d.p),
      dst: path.join(installDir, normalizeRel(d.p).split('/').join(path.sep)),
      s: d.s,
    })),
    manifestPath: path.join(installDir, BUSINESS_DIR, 'pack-manifest.json'),
    manifest,
    stats: (o.diff && o.diff.stats) || {},
  };
}

module.exports = {
  BUSINESS_DIR,
  RESOURCE_EXCLUDES,
  DELTA_MAX_WRITE_BYTES,
  DELTA_MAX_WRITE_FILES,
  DELTA_MAX_DELETE_FILES,
  DELTA_MAX_DELETE_BYTES,
  sha256File,
  normalizeRel,
  isBusinessRel,
  scanInstallDir,
  planDiff,
  verifyStaging,
  buildPlan,
};