'use strict';

/**
 * 生成增量更新产物（v1.6.6）
 *
 * 输入：本版 electron-builder 解包目录 `dist/win-unpacked`（与可选的上版解包目录）
 * 输出（写到 `dist`）：
 *   - `pack-<version>.json`  本版文件清单 + exe 块补丁 + 运行时基线
 *   - `files-<version>.zip`  本版 `resources/**` 业务文件（store，几百 KB）
 *
 * 设计要点：
 * - 只把 `resources/**` 当业务文件（app.asar + scripts + assets）。运行时的 dll/pak/locales
 *   由 Electron 决定、版本之间不变，不进增量包，也不允许被删。
 * - exe 单独走「块补丁」：版本资源只占文件末尾几 KB，按 4 KB 对齐比出差异区间即可；
 *   若差异过大（换 Electron 内核、改图标）就置 fullOnly，让客户端老老实实走完整安装包。
 * - 清单里的 hash 是「落盘后应得的字节」，客户端据此判断每个文件要不要覆盖。
 *
 * 用法：
 *   node scripts/make-pack.js --unpacked dist/win-unpacked --version 1.6.6 \
 *     [--baseline-unpacked <上一版解包目录>] [--out dist] [--runtime-base 31.7.7]
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { writeZip } = require('../js/zip');

const EXE_BLOCK = 4096;
/** 允许用块补丁更新 exe 的上限：差异字节数 / 连续区间数，超出即 fullOnly */
const EXE_PATCH_MAX_BYTES = 2 * 1024 * 1024;
const EXE_PATCH_MAX_RUNS = 8;
/** 不进增量包、也不参与删除的运行时文件（由 Electron/electron-builder 管理） */
const RESOURCE_EXCLUDES = new Set(['app-update.yml', 'elevate.exe', 'pack-manifest.json']);

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--unpacked') out.unpacked = argv[++i];
    else if (k === '--baseline-unpacked') out.baseline = argv[++i];
    else if (k === '--version') out.version = argv[++i];
    else if (k === '--out') out.out = argv[++i];
    else if (k === '--runtime-base') out.runtimeBase = argv[++i];
  }
  return out;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function walkFiles(root) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const dir = path.join(root, rel);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      const sub = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) stack.push(sub);
      else if (ent.isFile()) out.push(sub);
    }
  }
  return out.sort();
}

function isBusinessResource(rel) {
  // rel 形如 `app.asar`、`scripts/pipeline/worker.py`、`assets/tray.png`
  const top = rel.split('/')[0];
  if (RESOURCE_EXCLUDES.has(rel) || RESOURCE_EXCLUDES.has(top)) return false;
  return true;
}

/** 读 exe 做 4 KB 块级的差异区间（返回 { runs:[{o,buf}] , diffBytes, ok } ） */
function diffExe(newPath, oldPath) {
  const a = fs.readFileSync(oldPath);
  const b = fs.readFileSync(newPath);
  if (a.length !== b.length) {
    return { ok: false, reason: 'size-changed', oldSize: a.length, newSize: b.length };
  }
  const runs = [];
  let cur = null;
  for (let off = 0; off < b.length; off += EXE_BLOCK) {
    const end = Math.min(off + EXE_BLOCK, b.length);
    const sameBlock = a.subarray(off, end).equals(b.subarray(off, end));
    if (sameBlock) {
      if (cur) {
        runs.push(cur);
        cur = null;
      }
      continue;
    }
    // 块内进一步收窄到字节级，避免把 4 KB 空白也塞进补丁
    let s = off;
    let e = end;
    while (s < e && a[s] === b[s]) s++;
    while (e > s && a[e - 1] === b[e - 1]) e--;
    if (!cur || s > cur.end) {
      if (cur) runs.push(cur);
      cur = { start: s, end: e };
    } else {
      cur.end = e;
    }
  }
  if (cur) runs.push(cur);

  const diffBytes = runs.reduce((n, r) => n + (r.end - r.start), 0);
  const ok = diffBytes <= EXE_PATCH_MAX_BYTES && runs.length <= EXE_PATCH_MAX_RUNS;
  return {
    ok,
    reason: ok ? '' : 'too-large',
    diffBytes,
    runs: runs.map((r) => ({ o: r.start, d: b.subarray(r.start, r.end).toString('base64') })),
    fileSize: b.length,
    newH: sha256File(newPath),
  };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.unpacked || !args.version) {
    console.error('用法：node scripts/make-pack.js --unpacked <解包目录> --version <版本号> [--baseline-unpacked <上版解包目录>] [--out dist]');
    process.exit(2);
  }
  const unpacked = path.resolve(args.unpacked);
  const outDir = path.resolve(args.out || path.join(__dirname, '..', 'dist'));
  const version = String(args.version);
  const resourcesDir = path.join(unpacked, 'resources');
  if (!fs.existsSync(resourcesDir)) {
    console.error('找不到 resources 目录：' + resourcesDir);
    process.exit(2);
  }

  // 1) 业务文件清单
  const rels = walkFiles(resourcesDir).filter(isBusinessResource);
  const files = [];
  const zipItems = [];
  for (const rel of rels) {
    const abs = path.join(resourcesDir, rel.split('/').join(path.sep));
    const data = fs.readFileSync(abs);
    files.push({ p: 'resources/' + rel, s: data.length, h: crypto.createHash('sha256').update(data).digest('hex') });
    zipItems.push({ name: 'resources/' + rel, data });
  }

  // 2) 增量包（store）
  const zipBuf = writeZip(zipItems);
  const zipName = 'files-' + version + '.zip';
  const zipPath = path.join(outDir, zipName);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(zipPath, zipBuf);
  const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');

  // 3) exe 与块补丁
  const exeName = fs
    .readdirSync(unpacked)
    .filter((n) => /\.exe$/i.test(n) && !/^Uninstall/i.test(n))
    .sort((a, b) => fs.statSync(path.join(unpacked, b)).size - fs.statSync(path.join(unpacked, a)).size)[0];
  let exe = null;
  let exePatch = null;
  let fullOnly = false;
  let fullOnlyReason = '';
  if (exeName) {
    const exePath = path.join(unpacked, exeName);
    exe = { p: exeName, s: fs.statSync(exePath).size, h: sha256File(exePath) };
    const baselineExe = args.baseline ? path.join(path.resolve(args.baseline), exeName) : '';
    if (baselineExe && fs.existsSync(baselineExe)) {
      const d = diffExe(exePath, baselineExe);
      if (d.ok && d.runs.length && d.diffBytes > 0) {
        exePatch = { p: exeName, s: d.fileSize, newH: d.newH, runs: d.runs, diffBytes: d.diffBytes };
      } else if (!d.ok) {
        fullOnly = true;
        fullOnlyReason = 'exe-diff-' + (d.reason || 'unknown');
      }
    } else {
      // 没有基线：本版仍可发布，但没有 exe 补丁 —— 客户端若 exe 不一致只能走全量
      fullOnlyReason = 'no-baseline';
    }
  } else {
    fullOnly = true;
    fullOnlyReason = 'exe-missing';
  }

  const runtimeBase = String(args.runtimeBase || readElectronVersion() || '');

  const pack = {
    schema: 1,
    appVersion: version,
    runtimeBase,
    generatedAt: new Date().toISOString(),
    files,
    exe,
    exePatch,
    fullOnly,
    fullOnlyReason,
    pack: { name: zipName, size: zipBuf.length, sha256: zipSha, fileCount: files.length },
    totals: { filesBytes: files.reduce((n, f) => n + f.s, 0) },
  };
  const packName = 'pack-' + version + '.json';
  fs.writeFileSync(path.join(outDir, packName), JSON.stringify(pack, null, 2), 'utf8');

  console.log('[make-pack] 版本 ' + version + ' / 运行时基线 ' + (runtimeBase || '(未标注)'));
  console.log('[make-pack] 业务文件 ' + files.length + ' 个，共 ' + files.reduce((n, f) => n + f.s, 0) + ' B');
  console.log('[make-pack] 增量包 ' + zipName + '：' + zipBuf.length + ' B  sha256=' + zipSha.slice(0, 16) + '…');
  console.log('[make-pack] exe ' + (exe ? exe.p + ' ' + exe.s + ' B' : '(无)'));
  if (exePatch) {
    console.log('[make-pack] exe 块补丁：' + exePatch.runs.length + ' 段 / ' + exePatch.diffBytes + ' B');
  } else {
    console.log('[make-pack] exe 块补丁：无（' + (fullOnlyReason || '与基线一致') + '）');
  }
  console.log('[make-pack] fullOnly=' + fullOnly + (fullOnlyReason ? ' reason=' + fullOnlyReason : ''));
  console.log('[make-pack] 清单 ' + packName);
}

function readElectronVersion() {
  try {
    return require('electron/package.json').version;
  } catch (_) {
    return '';
  }
}

if (require.main === module) main();

module.exports = { walkFiles, isBusinessResource, diffExe, EXE_BLOCK };