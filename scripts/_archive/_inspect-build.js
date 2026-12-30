'use strict';

/* 临时：校验打包产物内容与哈希一致性（打包校验用，非应用代码）。 */

const fs = require('node:fs');
const crypto = require('node:crypto');

function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

const setup = 'dist/桌面悬浮歌词-1.2.0-setup.exe';
const port = 'dist/桌面悬浮歌词-1.2.0-portable.exe';

const setupSize = fs.statSync(setup).size;
const setupSha = sha(setup);
const portSize = fs.statSync(port).size;
const portSha = sha(port);

console.log('setupSize', setupSize, 'sha', setupSha);
console.log('portSize', portSize, 'sha', portSha);

const vj = JSON.parse(fs.readFileSync('dist/version.json', 'utf8'));
console.log('matchSetup', vj.sha256 === setupSha && vj.fileSize === setupSize);
console.log('matchPortable', vj.portableSha256 === portSha && vj.portableSize === portSize);

try {
  const asar = require('@electron/asar');
  const p = 'dist/win-unpacked/resources/app.asar';
  const files = asar.listPackage(p);
  console.log('asar_has_update_html', files.some((f) => /update\.html$/.test(f)));
  console.log('asar_has_updater_js', files.some((f) => /updater\.js$/.test(f)));

  const css = asar.extractFile(p, 'renderer/style.css').toString('utf8');
  console.log('css_26px', /\.lyric-row\.main\s*\{[^}]*font-size:\s*26px/.test(css));
  console.log('css_sub12', /\.lyric-row\.sub\s*\{[^}]*font-size:\s*12px/.test(css));
  console.log('css_stroke1px', /\.lyric-row\.main\s*\{[^}]*text-stroke:\s*1px/.test(css));
  console.log('css_shadow8px', /\.lyric-row\.main\s*\{[^}]*0 0 8px/.test(css));
  console.log('css_pause', /is-paused\s+\.lyric-scroll-track/.test(css));

  const pkg = JSON.parse(asar.extractFile(p, 'package.json').toString('utf8'));
  console.log('asar_version', pkg.version);
} catch (e) {
  console.log('asar_inspect_error', e.message);
}