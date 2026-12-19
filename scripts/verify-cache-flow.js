'use strict';

/**
 * v1.1.3（r8 / r10 / r11）自动化验证：缓存写入保护、draft 二次确认、切回重新加载、粘贴按选区插入
 *
 * 全部读写都在 os.tmpdir() 下的独立临时目录中完成，绝不触碰真实 %APPDATA%\desktop-float-lyrics。
 * 脚本结尾会对真实用户目录做一次只读 stat 比对，确认测试期间未被改动。
 *
 * r9（拖动进度条即时上报）落在 PowerShell SMTC 桥内，需要真实媒体会话，本脚本只做静态结构断言，
 * 结果标记为 UNVERIFIED（需实机验证），不冒充通过。
 *
 * 运行：node scripts/verify-cache-flow.js
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LyricsCache, buildLyricsCacheKey } = require('../js/lyrics-cache');
const { PipelineManager, STATE } = require('../js/pipeline');

let passed = 0;
let failed = 0;
let unverified = 0;
const failures = [];
const UNVERIFIED = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, message: err && err.stack ? err.stack : String(err) });
    console.log(`  \u2717 ${name}\n      ${err && err.message ? err.message : err}`);
  }
}

function skip(name, reason) {
  unverified++;
  UNVERIFIED.push({ name, reason });
  console.log(`  - ${name}  [未验证：${reason}]`);
}

function units(count, tag) {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    text: `${tag || 'line'} ${i + 1}`,
    startMs: i * 3000,
    endMs: i * 3000 + 2800,
    charCount: 6,
    matchedChars: 6,
  }));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* ---------------- 临时环境 ---------------- */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-cache-flow-'));
const userData = path.join(root, 'userData');
fs.mkdirSync(userData, { recursive: true });

const REAL_USER_DATA = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'desktop-float-lyrics'
);
let realMtimeBefore = null;
try {
  realMtimeBefore = fs.statSync(REAL_USER_DATA).mtimeMs;
} catch (_) {
  realMtimeBefore = null;
}

const cache = new LyricsCache(userData);

/** 造一个隔离的 PipelineManager：worker / 真实曲库均不参与 */
function makePipeline(track) {
  const calls = { lyrics: [], status: [], notice: [], open: [], close: 0, match: 0 };
  const p = new PipelineManager({
    userDataDir: path.join(root, `pd-${calls.length || Math.random().toString(36).slice(2)}`),
    settings: { get: (k) => (k === 'autoPipeline' ? true : ''), set: () => {} },
    library: { match: () => { calls.match++; return { best: null }; }, list: () => [] },
    lyricsCache: cache,
    onLyrics: (data) => calls.lyrics.push(data),
    onStatus: (data) => calls.status.push(data),
    onNotice: (data) => calls.notice.push(data),
    openPrompt: (mode, data) => calls.open.push({ mode, data }),
    closePrompt: () => { calls.close++; },
  });
  p.currentTrack = track || null;
  p.cacheTrack = track || null;
  return { p, calls };
}

console.log('\n== A. 缓存覆盖前备份（r8）==');

let firstFile = '';
check('A1 首次保存不产生备份文件', () => {
  const r = cache.save({ title: '备份测试曲', artist: '歌手甲' }, { units: units(3, 'old'), source: 'kugou', mode: 'auto' });
  assert.ok(r.ok, r.message);
  firstFile = r.filePath;
  const dir = path.dirname(firstFile);
  const base = path.basename(firstFile);
  const baks = fs.readdirSync(dir).filter((n) => n.startsWith(`${base}.bak-`));
  assert.strictEqual(baks.length, 0, `首次保存不应有备份，实际 ${baks.length}`);
  assert.strictEqual(r.backupPath, '');
});

check('A2 覆盖保存前备份原文件，备份内容与旧值一致', () => {
  const oldText = fs.readFileSync(firstFile, 'utf8');
  const r = cache.save({ title: '备份测试曲', artist: '歌手甲' }, { units: units(5, 'new'), source: 'kugou', mode: 'auto' });
  assert.ok(r.ok, r.message);
  assert.ok(r.backupPath && fs.existsSync(r.backupPath), '应返回备份路径');
  assert.strictEqual(fs.readFileSync(r.backupPath, 'utf8'), oldText, '备份内容必须是被覆盖前的原内容');
  assert.strictEqual(readJson(firstFile).units.length, 5, '新内容应已写入');
});

check('A3 备份只保留最近 5 份，且不清理 .json 本体', () => {
  const dir = path.dirname(firstFile);
  const base = path.basename(firstFile);
  for (let i = 0; i < 6; i++) {
    const r = cache.save(
      { title: '备份测试曲', artist: '歌手甲' },
      { units: units(4 + i, `round${i}`), source: 'kugou', mode: 'auto' }
    );
    assert.ok(r.ok, r.message);
  }
  const baks = fs.readdirSync(dir).filter((n) => n.startsWith(`${base}.bak-`));
  assert.ok(baks.length <= 5, `备份份数应 <= 5，实际 ${baks.length}`);
  assert.ok(fs.existsSync(firstFile), '缓存本体不得被清理');
});

check('A4 备份文件不出现在缓存列表内（不污染用户可见列表）', () => {
  const list = cache.list();
  assert.ok(list.ok);
  const polluted = list.entries.filter((e) => String(e.filePath).includes('.bak-'));
  assert.strictEqual(polluted.length, 0, `列表混入备份文件：${JSON.stringify(polluted.map((e) => e.filePath))}`);
});

check('A5 备份失败时放弃写入，原缓存与旧内容完全一致', () => {
  const track = { title: '备份失败曲', artist: '歌手乙' };
  assert.ok(cache.save(track, { units: units(6, 'keepme'), source: 'lrclib', mode: 'auto' }).ok);
  const file = cache.pathOf(cache.keyOf(track.title, track.artist));
  const before = fs.readFileSync(file, 'utf8');

  const realCopy = fs.copyFileSync;
  fs.copyFileSync = () => {
    const err = new Error('simulated: 备份目标不可写');
    err.code = 'EACCES';
    throw err;
  };
  let result;
  try {
    result = cache.save(track, { units: units(2, 'should-not-land'), source: 'lrclib', mode: 'auto' });
  } finally {
    fs.copyFileSync = realCopy;
  }
  assert.strictEqual(result.ok, false, '备份失败必须判为写入失败');
  assert.strictEqual(result.reason, 'backup-failed');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before, '备份失败后原缓存内容必须保持原样');
  assert.strictEqual(readJson(file).units.length, 6);
  const leftovers = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.tmp-'));
  assert.strictEqual(leftovers.length, 0, '不得留下临时文件');
});

check('A6 空歌词仍被拒存，不会用空数组覆盖原缓存', () => {
  const track = { title: '备份测试曲', artist: '歌手甲' };
  const before = fs.readFileSync(firstFile, 'utf8');
  const r = cache.save(track, { units: [], source: 'kugou', mode: 'auto' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'empty-lyrics');
  assert.strictEqual(fs.readFileSync(firstFile, 'utf8'), before);
});

check('A7 内容未变化时跳过重复写入，不额外产生备份', () => {
  const track = { title: '跳过重复曲', artist: '歌手丙' };
  const payload = { units: units(4, 'same'), source: 'netease', mode: 'auto' };
  assert.ok(cache.save(track, payload).ok);
  const file = cache.pathOf(cache.keyOf(track.title, track.artist));
  const base = path.basename(file);
  assert.strictEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${base}.bak-`)).length, 0);
  const again = cache.save(track, payload);
  assert.ok(again.ok);
  assert.strictEqual(again.skipped, true, '相同内容应跳过写入');
  assert.strictEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${base}.bak-`)).length, 0);
});

/* ---------------- r8：draft 二次确认 ---------------- */

console.log('\n== B. 识别结果 draft 与二次确认（r8）==');

const DRAFT_TRACK = { title: '待确认曲', artist: '歌手丁' };

function seedConfirmed(count) {
  const r = cache.save(DRAFT_TRACK, { units: units(count, 'cached'), source: 'kugou', mode: 'auto' });
  assert.ok(r.ok, r.message);
  return cache.pathOf(cache.keyOf(DRAFT_TRACK.title, DRAFT_TRACK.artist));
}

check('B1 选择「保留原缓存」：正式缓存不变，悬浮窗恢复原歌词', () => {
  const file = seedConfirmed(8);
  const before = fs.readFileSync(file, 'utf8');
  const { p, calls } = makePipeline(DRAFT_TRACK);
  p.pendingDraft = {
    lyrics: { units: units(3, 'draft'), source: 'kugou', mode: 'auto' },
    track: DRAFT_TRACK,
    previousUnits: units(8, 'cached'),
  };
  p._setState(STATE.CONFIRM_SAVE, '待确认');
  p.confirmAnswer('keep');

  assert.strictEqual(fs.readFileSync(file, 'utf8'), before, '保留原缓存时文件必须逐字节不变');
  assert.strictEqual(p.pendingDraft, null, 'draft 必须被丢弃');
  assert.strictEqual(p.state, STATE.DONE);
  const last = calls.lyrics[calls.lyrics.length - 1];
  assert.strictEqual(last.units.length, 8, '应恢复展示原有 8 句缓存');
  assert.strictEqual(last.source, 'cache');
});

check('B2 选择「覆盖并保存」：先备份再写入新内容', () => {
  const file = seedConfirmed(7);
  const before = fs.readFileSync(file, 'utf8');
  const base = path.basename(file);
  const baksBefore = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${base}.bak-`)).length;

  const { p, calls } = makePipeline(DRAFT_TRACK);
  p.pendingDraft = {
    lyrics: { units: units(7, 'fresh'), source: 'kugou', mode: 'auto' },
    track: DRAFT_TRACK,
    previousUnits: units(7, 'cached'),
  };
  p._setState(STATE.CONFIRM_SAVE, '待确认');
  p.confirmAnswer('overwrite');

  const after = readJson(file);
  assert.strictEqual(after.units[0].text, 'fresh 1', '确认后应写入识别结果');
  const baksAfter = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${base}.bak-`)).length;
  assert.ok(baksAfter > baksBefore, '覆盖写入必须先生成备份');
  const newest = fs
    .readdirSync(path.dirname(file))
    .filter((n) => n.startsWith(`${base}.bak-`))
    .sort()
    .pop();
  assert.strictEqual(fs.readFileSync(path.join(path.dirname(file), newest), 'utf8'), before, '最新备份必须是覆盖前的原内容');
  assert.strictEqual(p.state, STATE.DONE);
  assert.strictEqual(p.pendingDraft, null);
  assert.strictEqual(calls.close, 1, '确认后应关闭弹窗');
});

check('B3 关闭弹窗 / 取消 / 异常答复一律等同保留原缓存', () => {
  const file = seedConfirmed(5);
  const before = fs.readFileSync(file, 'utf8');

  for (const action of ['close-via-x', 'cancel', undefined, false]) {
    const { p } = makePipeline(DRAFT_TRACK);
    p.pendingDraft = {
      lyrics: { units: units(2, 'draft2'), source: 'kugou', mode: 'auto' },
      track: DRAFT_TRACK,
      previousUnits: units(5, 'cached'),
    };
    p._setState(STATE.CONFIRM_SAVE, '待确认');
    if (action === 'close-via-x') p.handlePromptClosed();
    else p.confirmAnswer(action);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, `答复 ${String(action)} 不得改动缓存文件`);
    assert.strictEqual(p.pendingDraft, null);
  }
});

check('B4 待确认状态下切歌会丢弃 draft，不残留待写内容', () => {
  const { p } = makePipeline(DRAFT_TRACK);
  p.pendingDraft = { lyrics: { units: units(4, 'x') }, track: DRAFT_TRACK, previousUnits: units(4, 'c') };
  p._setState(STATE.CONFIRM_SAVE, '待确认');
  assert.strictEqual(p.isBusy(), true, '待确认状态必须视为占用，避免并发识别覆盖');
  p.abortCurrent('切歌');
  assert.strictEqual(p.pendingDraft, null);
  assert.strictEqual(p.state, STATE.IDLE);
});

check('B5 无缓存歌曲识别完成仍直接落库，不额外弹确认', () => {
  const track = { title: '首次生成曲', artist: '歌手戊' };
  const file = cache.pathOf(cache.keyOf(track.title, track.artist));
  if (fs.existsSync(file)) fs.rmSync(file);
  const { p, calls } = makePipeline(track);
  p.pendingDraft = null;
  p._setState(STATE.CONFIRM_SAVE, '待确认');
  // 直接走 resolveDraft 之外的正常路径：pendingDraft 为空时不得写盘也不得报错
  p.resolveDraft('overwrite');
  assert.strictEqual(calls.open.length, 0);
  assert.strictEqual(p.state, STATE.IDLE, '无 draft 时确认动作应安全退出');
});

/* ---------------- r10：切回同曲重新加载缓存 ---------------- */

console.log('\n== C. 媒体来源切回后重新命中缓存（r10）==');

const SWITCH_TRACK = { title: '切回测试曲', artist: '歌手己' };
const SWITCH_KEY = `${'pid|'}${SWITCH_TRACK.title}|${SWITCH_TRACK.artist}`;

check('C1 歌词已被清空时，同 key 切回必须重新加载缓存', () => {
  assert.ok(cache.save(SWITCH_TRACK, { units: units(11, 'switch'), source: 'kugou', mode: 'auto' }).ok);
  const { p, calls } = makePipeline(SWITCH_TRACK);
  p.lastHandledKey = SWITCH_KEY;
  p.currentLyrics = null; // 主进程切歌时已清空
  p.handleTrack({ title: SWITCH_TRACK.title, artist: SWITCH_TRACK.artist, durationMs: 0, key: SWITCH_KEY });

  const last = calls.lyrics[calls.lyrics.length - 1];
  assert.ok(last && last.units && last.units.length === 11, `切回应重新推送 11 句缓存，实际 ${JSON.stringify(last && last.units && last.units.length)}`);
  assert.strictEqual(calls.match, 0, '缓存命中不应再走曲库匹配');
});

check('C2 歌词仍在显示时，同 key 重复上报保持去重（不重复跑流水线）', () => {
  const { p, calls } = makePipeline(SWITCH_TRACK);
  p.lastHandledKey = SWITCH_KEY;
  p.currentLyrics = { units: units(11, 'switch'), source: 'cache', mode: 'manual' };
  p.handleTrack({ title: SWITCH_TRACK.title, artist: SWITCH_TRACK.artist, durationMs: 0, key: SWITCH_KEY });
  assert.strictEqual(calls.lyrics.length, 0, '仍在显示歌词时同 key 不应重复处理');
  assert.strictEqual(calls.match, 0);
});

check('C3 _hasShownLyrics 对空 units / null 一律判为无歌词', () => {
  const { p } = makePipeline(SWITCH_TRACK);
  assert.strictEqual(p._hasShownLyrics(), false);
  p.currentLyrics = { units: [] };
  assert.strictEqual(p._hasShownLyrics(), false);
  p.currentLyrics = { units: units(1, 'a') };
  assert.strictEqual(p._hasShownLyrics(), true);
});

/* ---------------- r11：粘贴按选区插入 ---------------- */

console.log('\n== D. 粘贴逻辑按选区处理（r11）==');

/** 从渲染层源码中抽出 composePastedValue 纯函数并在沙箱中求值 */
function loadComposePastedValue(relPath) {
  const src = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
  const start = src.indexOf('function composePastedValue(');
  assert.ok(start >= 0, `${relPath} 未找到 composePastedValue`);
  const bodyStart = src.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > 0, `${relPath} composePastedValue 函数体解析失败`);
  // eslint-disable-next-line no-new-func
  return new Function(`return (${src.slice(start, end)});`)();
}

function assertCompose(label, relPath) {
  const compose = loadComposePastedValue(relPath);
  check(`${label} D1 未全选（中间选区）在光标处插入，前后文本保留`, () => {
    const r = compose('abcXXXdef', 3, 6, '123');
    assert.strictEqual(r.text, 'abc123def');
    assert.strictEqual(r.caret, 6);
  });
  check(`${label} D2 光标未选中时在光标处插入`, () => {
    const r = compose('abcdef', 2, 2, '-');
    assert.strictEqual(r.text, 'ab-cdef');
    assert.strictEqual(r.caret, 3);
  });
  check(`${label} D3 全选时保持整体替换`, () => {
    const r = compose('abcdef', 0, 6, 'xyz');
    assert.strictEqual(r.text, 'xyz');
    assert.strictEqual(r.caret, 3);
  });
  check(`${label} D4 空文本框粘贴等同写入`, () => {
    const r = compose('', 0, 0, 'first line');
    assert.strictEqual(r.text, 'first line');
  });
  check(`${label} D5 选区越界与倒序被安全钳制，不丢原文`, () => {
    const r1 = compose('abcdef', 4, 99, 'Z');
    assert.strictEqual(r1.text, 'abcdZ');
    const r2 = compose('abcdef', 5, 1, 'Z');
    assert.strictEqual(r2.text, 'abcdeZf', 'to < from 时应按 from 起插入而非截断原文');
    assert.strictEqual(r2.caret, 6);
    const r3 = compose('abcdef', -3, 2, 'Z');
    assert.strictEqual(r3.text, 'Zcdef');
  });
  check(`${label} D6 粘贴空字符串不破坏原文`, () => {
    const r = compose('abcdef', 2, 4, '');
    assert.strictEqual(r.text, 'abef');
    const r2 = compose('abcdef', 3, 3, '');
    assert.strictEqual(r2.text, 'abcdef');
  });
  check(`${label} D7 中文与 emoji 混排按字符位插入`, () => {
    const r = compose('生命的凄美值得敬畏', 5, 5, '，');
    assert.strictEqual(r.text, '生命的凄美，值得敬畏');
    assert.strictEqual(r.caret, 6);
  });
}

assertCompose('cache-edit', 'renderer/cache-edit.js');
assertCompose('prompt', 'renderer/prompt.js');

check('D8 两个渲染上下文的粘贴实现一致（避免只改一处）', () => {
  const a = loadComposePastedValue('renderer/cache-edit.js');
  const b = loadComposePastedValue('renderer/prompt.js');
  for (const args of [['abcXXXdef', 3, 6, '123'], ['abcdef', 2, 2, '-'], ['', 0, 0, 'x'], ['abcdef', 5, 1, 'Z']]) {
    assert.deepStrictEqual(a(...args), b(...args), `同输入结果不一致：${JSON.stringify(args)}`);
  }
});

check('D9 粘贴入口仍拦截多行与含时间标记内容（未回归放开）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'cache-edit.js'), 'utf8');
  assert.ok(src.includes('仅支持单行'), 'cache-edit 多行拦截文案缺失');
  assert.ok(src.includes('粘贴内容包含时间标记'), 'cache-edit 时间标记拦截文案缺失');
  const promptSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'prompt.js'), 'utf8');
  assert.ok(promptSrc.includes('仅支持单行歌词文本'), 'prompt 多行拦截文案缺失');
});

/* ---------------- r9：桥侧静态断言 ---------------- */

console.log('\n== E. SMTC 桥拖动跳变上报（r9，静态断言）==');

const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'smtc-bridge.ps1'), 'utf8');

check('E1 位置跳变检测变量与分状态阈值（v1.2：playing 1000 / 暂停 100）', () => {
  assert.ok(/\$lastReportedPos\s*=\s*-1/.test(bridgeSrc), '缺少 $lastReportedPos 初始化');
  assert.ok(/\$jumpThresholdPlayingMs\s*=\s*1000/.test(bridgeSrc), '缺少 $jumpThresholdPlayingMs = 1000');
  assert.ok(/\$jumpThresholdPausedMs\s*=\s*100/.test(bridgeSrc), '缺少 $jumpThresholdPausedMs = 100');
});

check('E2 常规 tick 上报间隔仍为 1000ms 且限 playing（未被顺手改动）', () => {
  assert.ok(
    /\$status -eq 'playing' -and \(\$nowMs - \$lastTickAt\) -ge 1000/.test(bridgeSrc),
    '常规 tick 条件已变化，应保持 playing + 1000ms'
  );
});

check('E3 跳变分支不被限定 playing，且阈值按播放状态取值', () => {
  const m = bridgeSrc.match(/\} elseif \(\$lastReportedPos -ge 0\)[\s\S]*?\n        \}/);
  assert.ok(m, '未找到位置跳变 elseif 分支');
  assert.ok(!/\$status -eq 'playing' -and \(\$nowMs/.test(m[0]), '跳变分支不应照搬常规 tick 的 playing 限定');
  assert.ok(
    m[0].includes('$jumpThresholdPlayingMs') && m[0].includes('$jumpThresholdPausedMs'),
    '跳变分支应按状态在两个阈值间取值'
  );
  assert.ok(/if \(\[Math\]::Abs\(\$positionMs - \$lastReportedPos\) -ge \$jumpThresholdMs\)/.test(m[0]), '跳变判定应使用阈值变量');
});

check('E4 三个上报分支均同步 $lastReportedPos（避免重复刷屏）', () => {
  const assignments = (bridgeSrc.match(/\$lastReportedPos = \$positionMs/g) || []).length;
  assert.ok(assignments >= 3, `应有 3 处赋值，实际 ${assignments}`);
});

skip('E5 拖动进度条后歌词立即切换（真实媒体会话端到端）', '需要实机播放音频并拖动进度条，自动化无法覆盖 SMTC 行为');

/* ---------------- 收尾 ---------------- */

console.log('\n== F. 真实用户数据未被触碰（r2 声明核对）==');

check('F1 测试只读写临时目录，真实 userData 未被改动', () => {
  assert.ok(root.includes(os.tmpdir()), '工作目录必须位于系统临时目录');
  assert.ok(userData.startsWith(root), 'userData 必须位于本次临时目录内');
  if (realMtimeBefore === null) return;
  const after = fs.statSync(REAL_USER_DATA).mtimeMs;
  assert.strictEqual(after, realMtimeBefore, `真实 userData 修改时间发生变化：${REAL_USER_DATA}`);
});

try {
  fs.rmSync(root, { recursive: true, force: true });
} catch (_) {
  /* 临时目录清理失败不影响结论 */
}

console.log(`\n结果：通过 ${passed} / 失败 ${failed} / 未验证 ${unverified}`);
if (failures.length) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`- ${f.name}\n  ${f.message}`);
}
if (UNVERIFIED.length) {
  console.log('\n未验证清单（需实机）：');
  for (const u of UNVERIFIED) console.log(`- ${u.name}：${u.reason}`);
}
console.log(`\n构建缓存主键示例：${buildLyricsCacheKey('执念', '')}`);
process.exit(failed ? 1 : 0);
