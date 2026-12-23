'use strict';

/**
 * 生成 version.json（更新清单）
 *
 * 读取发布目录中的最新安装包（NSIS setup）与便携版（portable），
 * 计算真实文件大小与 SHA-256，写出 version.json。
 *
 * 用法：
 *   node scripts/make-version-json.js [--dir dist] [--version 1.1.2]
 *     [--changelog-file <txt>] [--notify-on-mismatch]
 *
 * 输出字段（至少包含 version、changelog、setupPath、fileSize、sha256）：
 *   - setupPath / fileSize / sha256            安装包（安装版更新用）
 *   - portablePath / portableSize / portableSha256  便携版（绿色版更新用）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--dir') out.dir = argv[++i];
    else if (key === '--version') out.version = argv[++i];
    else if (key === '--changelog-file') out.changelogFile = argv[++i];
    else if (key === '--notify-on-mismatch') out.notifyOnMismatch = true;
    // v1.5：可选的安装包公网直链（不传则字段缺失，清单结构与旧版完全一致）
    else if (key === '--download-url') out.downloadUrl = argv[++i];
    else if (key === '--portable-download-url') out.portableDownloadUrl = argv[++i];
    // v1.5.8 纠偏：弹窗展示用的「简略更新内容」（非整段更新日志）与 ASCII 资产名前缀
    else if (key === '--summary') out.summary = argv[++i];
    else if (key === '--summary-file') out.summaryFile = argv[++i];
    else if (key === '--asset-prefix') out.assetPrefix = argv[++i];
    // v1.6.6：增量更新清单（由 make-pack.js 产出），可选；缺省时自动探测同目录 pack-<version>.json
    else if (key === '--pack-file') out.packFile = argv[++i];
    else if (key === '--pack-download-url') out.packDownloadUrl = argv[++i];
    else if (key === '--delta-from') out.deltaFrom = argv[++i];
  }
  return out;
}

/** v1.5.8 纠偏（M5）：按候选名命中发布目录里实际存在的资产，避免中文/ASCII 名不一致导致漏字段 */
function pickExistingAsset(dir, candidates) {
  for (const name of candidates) {
    if (fs.existsSync(path.join(dir, name))) return name;
  }
  return '';
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 更新日志：优先取 --changelog-file（与版本文档同源，避免清单与文档各写一份）；
 * 未提供时回退到内置的 v1.1.2 变更条目。
 */
function buildChangelog(version, args) {
  if (args.changelogFile) {
    return fs
      .readFileSync(path.resolve(args.changelogFile), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\uFEFF/, '')
      .trimEnd();
  }
  return (
    `v${version}\n` +
    '1. 悬浮窗尺寸 470×208 → 430×190（位置仍为工作区右下角内缩 24px）；\n' +
    '2. 主歌词字号 26px → 24px（行高保持 1.2），副音轨 12px → 11px；\n' +
    '3. 主副歌词由居中改为靠左对齐，超长行单行无缝滚动、暂停时冻结动画；\n' +
    '4. 调试预览入口改为仅开发构建生效，正式包内忽略 PREVIEW_* / PIPELINE_AUTO_*；\n' +
    '5. 更新检查支持清单可选字段 notifyOnMismatch，版本序列修正时仍可收到更新提醒。'
  );
}

/**
 * v1.5.8 纠偏（r84）：简略更新内容——更新弹窗只显示「新版本号 + 一句话说明」，
 * 完整更新日志留在更新窗折叠区。取 --summary-file 首段（或 --summary 直传），压掉换行、限长 120 字。
 */
function buildSummary(args) {
  let raw = '';
  if (args.summaryFile) {
    raw = fs.readFileSync(path.resolve(args.summaryFile), 'utf8').replace(/^\uFEFF/, '');
  } else if (args.summary) {
    raw = String(args.summary);
  }
  const text = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*•]\s*/, '').replace(/\*\*/g, '').trim())
    .filter((line) => line && !/^v?\d+(\.\d+){1,3}/i.test(line))
    .join('；');
  if (!text) return '';
  return text.length > 120 ? text.slice(0, 120) + '…' : text;
}

function main() {
  const args = parseArgs(process.argv);
  const dir = path.resolve(args.dir || 'dist');
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const version = args.version || pkg.version;
  const productName = (pkg.build && pkg.build.productName) || pkg.name;

  // v1.5.8 纠偏（M5）：清单文件名必须与上传到 GitHub 的资产名逐字一致。GitHub 会剥掉资产名里的
  // 非 ASCII 字符（中文名被存成前导 '-'），因此统一用 ASCII 前缀（默认 floatlyrics，与
  // package.json build.nsis/portable.artifactName 保持同值）；仍兼容旧中文产物名并给出告警。
  const assetPrefix = String(args.assetPrefix || 'floatlyrics').trim();
  const setupName = pickExistingAsset(dir, [
    `${assetPrefix}-${version}-setup.exe`,
    `${productName}-${version}-setup.exe`,
  ]) || `${assetPrefix}-${version}-setup.exe`;
  const portableName = pickExistingAsset(dir, [
    `${assetPrefix}-${version}-portable.exe`,
    `${productName}-${version}-portable.exe`,
  ]);
  if (setupName.startsWith(`${productName}-`)) {
    console.warn(`[make-version-json] 警告：命中中文名资产 ${setupName}，上传 GitHub 后资产名会被改写，清单将失配`);
  }
  const setupPath = path.join(dir, setupName);
  const portablePath = path.join(dir, portableName);

  if (!fs.existsSync(setupPath)) {
    console.error(`[make-version-json] 找不到安装包：${setupPath}`);
    process.exit(1);
  }

  const summary = buildSummary(args);
  const manifest = {
    version,
    // v1.5.8：更新弹窗首屏文案（旧客户端忽略该字段，不影响 REQUIRED_FIELDS 校验）
    ...(summary ? { summary } : {}),
    changelog: buildChangelog(version, args),
    setupPath: setupName,
    fileSize: fs.statSync(setupPath).size,
    sha256: sha256File(setupPath),
  };

  if (args.notifyOnMismatch) {
    manifest.notifyOnMismatch = true;
  }

  // v1.5：远程更新源可直接给出安装包下载地址；缺省时更新器按清单地址同目录拼接
  if (args.downloadUrl) {
    manifest.downloadUrl = args.downloadUrl;
  }

  if (fs.existsSync(portablePath)) {
    manifest.portablePath = portableName;
    manifest.portableSize = fs.statSync(portablePath).size;
    manifest.portableSha256 = sha256File(portablePath);
    if (args.portableDownloadUrl) {
      manifest.portableDownloadUrl = args.portableDownloadUrl;
    }
  }

// v1.6.6：并入增量更新字段。这些对旧客户端是未知键（REQUIRED_FIELDS 只校验五项，多余键被忽略），
  // 新客户端据此判断能否走增量；没有 pack 文件时字段整体缺失，行为与 v1.6.5 完全一致。
  const packPath = args.packFile ? path.resolve(args.packFile) : path.join(dir, `pack-${version}.json`);
  if (fs.existsSync(packPath)) {
    try {
      const pack = JSON.parse(fs.readFileSync(packPath, 'utf8').replace(/^\uFEFF/, ''));
      if (pack && pack.pack && pack.pack.name) {
        manifest.packPath = pack.pack.name;
        manifest.packSize = Number(pack.pack.size) || 0;
        manifest.packSha256 = String(pack.pack.sha256 || '');
        if (args.packDownloadUrl) manifest.packDownloadUrl = args.packDownloadUrl;
        if (pack.runtimeBase) manifest.runtimeBase = String(pack.runtimeBase);
        manifest.fullOnly = !!pack.fullOnly;
        if (args.deltaFrom) manifest.deltaFrom = String(args.deltaFrom);
        console.log(
          `[make-version-json] 已并入增量字段：${pack.pack.name}（${manifest.packSize} B），fullOnly=${manifest.fullOnly}`
        );
      }
    } catch (err) {
      // 读不动就退回纯全量清单：宁可不增量，也不能让清单缺必填项
      console.warn(`[make-version-json] 增量清单读取失败（改为纯全量清单）：${err.message}`);
    }
  }

  const outPath = path.join(dir, 'version.json');
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`[make-version-json] 已写入 ${outPath}`);
  console.log(JSON.stringify(manifest, null, 2));
}

main();