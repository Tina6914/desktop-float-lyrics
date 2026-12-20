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
  }
  return out;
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

function main() {
  const args = parseArgs(process.argv);
  const dir = path.resolve(args.dir || 'dist');
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const version = args.version || pkg.version;
  const productName = (pkg.build && pkg.build.productName) || pkg.name;

  const setupName = `${productName}-${version}-setup.exe`;
  const portableName = `${productName}-${version}-portable.exe`;
  const setupPath = path.join(dir, setupName);
  const portablePath = path.join(dir, portableName);

  if (!fs.existsSync(setupPath)) {
    console.error(`[make-version-json] 找不到安装包：${setupPath}`);
    process.exit(1);
  }

  const manifest = {
    version,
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

  const outPath = path.join(dir, 'version.json');
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`[make-version-json] 已写入 ${outPath}`);
  console.log(JSON.stringify(manifest, null, 2));
}

main();