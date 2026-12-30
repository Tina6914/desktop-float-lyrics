'use strict';

/* 临时构建辅助：把源码复制到 ASCII 临时目录，并对 node_modules 建 junction。
 * 仅用于本机打包，不参与应用打包（scripts 下仅 pipeline *.py 会被放入 extraResources）。 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const src = process.cwd();
const dest = path.join(os.tmpdir(), 'dfl-build-113');

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

const items = ['js', 'renderer', 'scripts', 'assets', 'main.js', 'preload.js', 'package.json', 'package-lock.json', '.npmrc'];
for (const item of items) {
  const s = path.join(src, item);
  if (!fs.existsSync(s)) continue;
  const d = path.join(dest, item);
  fs.cpSync(s, d, { recursive: true });
  console.log('copied', item);
}

const link = path.join(dest, 'node_modules');
const target = path.join(src, 'node_modules');
try {
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', link, target], { stdio: 'inherit' });
  console.log('junction created:', link, '->', target);
} catch (err) {
  console.error('junction failed:', err.message);
  process.exit(1);
}

console.log('BUILD_DIR=' + dest);