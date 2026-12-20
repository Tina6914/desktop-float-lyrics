'use strict';

/**
 * 悬浮窗布局验证（v1.1.2 第二轮微调：430×190 + 24px 靠左 + 单行滚动 + 暂停）
 *
 * 使用真实 renderer/index.html + style.css + renderer.js，配合专用 mock preload，
 * 在独立临时 userData 下用 Electron 加载并断言：
 *   - 主歌词 24px / 行高 1.2 / 描边 1px / 阴影 6px，靠左对齐
 *   - 副音轨 17px（v1.5.6 由 11px 调大，仍小于主音轨 24px）、与主音轨统一靠左对齐
 *   - 短句靠左静止；超长句单行无缝滚动（约 70px/s）；切换立即重置
 *   - 暂停时滚动动画停止
 *   - 主副音轨 / 识别中 / 无歌词 状态
 *   - 文字不溢出、不截断、不重叠；底部按钮/进度条完整可见；窗口尺寸 430×190；控制台无 error
 *
 * 运行（需清除全局 ELECTRON_RUN_AS_NODE）：
 *   ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron.exe scripts/verify-layout.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-layout-userdata-'));
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

let win = null;
const consoleErrors = [];
let pass = 0;
let fail = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function feed(kind, data) {
  win.webContents.send('test:' + kind, data);
}

function evalJS(code) {
  return win.webContents.executeJavaScript(code, true);
}

async function scenario(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail++;
    console.log(`  ✗ ${name}\n      ${err && err.message ? err.message : err}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function approx(a, b, tol) {
  return Math.abs(a - b) <= tol;
}

const PLAYING = {
  hasSession: true,
  title: '测试歌曲',
  artist: '测试歌手',
  album: '',
  status: 'playing',
  positionMs: 0,
  durationMs: 200000,
  sampleTime: Date.now(),
  errorMessage: '',
};

async function main() {
  await app.whenReady();

  win = new BrowserWindow({
    width: 430,
    height: 190,
    useContentSize: true,
    x: 30,
    y: 30,
    show: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'test-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  win.webContents.on('console-message', (_e, level, message) => {
    if (level === 3) consoleErrors.push(message);
  });

  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  await delay(250);

  console.log('悬浮窗布局验证');

  /* ---------- 1. 普通短句：字体 / 描边 / 阴影 / 行为 ---------- */
  console.log('\n[普通短句]');
  await scenario('主歌词 24px、描边 1px、阴影 6px、行高 1.2、靠左静止、无截断', async () => {
    feed('state', PLAYING);
    feed('lyrics', { mode: 'single', units: [{ text: '普通短句歌词', startMs: 0, endMs: 200000 }] });
    await delay(150);
    const r = await evalJS(`(() => {
      const row = document.querySelector('.lyric-row.main');
      const cs = getComputedStyle(row);
      const linesEl = document.querySelector('.lyric-lines');
      const lines = getComputedStyle(linesEl);
      const span = row.querySelector('.lyric-text');
      const fsPx = parseFloat(cs.fontSize);
      const lhPx = parseFloat(cs.lineHeight);
      const rowRect = row.getBoundingClientRect();
      const spanRect = span.getBoundingClientRect();
      const linesRect = linesEl.getBoundingClientRect();
      return {
        fontSize: cs.fontSize,
        stroke: cs.webkitTextStrokeWidth,
        shadow: cs.textShadow,
        ratio: lhPx / fsPx,
        justify: cs.justifyContent,
        linesJustify: lines.justifyContent,
        padTop: lines.paddingTop,
        padBottom: lines.paddingBottom,
        hasScroll: row.classList.contains('scroll'),
        clipped: span.scrollWidth > row.clientWidth + 1,
        leftGap: spanRect.left - rowRect.left,
        withinSafe: spanRect.left >= linesRect.left - 1 && spanRect.right <= linesRect.right + 1,
      };
    })()`);
    assert(r.fontSize === '24px', `主歌词字号应为 24px，实际 ${r.fontSize}`);
    assert(r.stroke === '1px', `描边应为 1px，实际 ${r.stroke}`);
    assert(r.shadow.includes('6px'), `阴影应含 6px，实际 ${r.shadow}`);
    assert(approx(r.ratio, 1.2, 0.02), `行高比应约 1.2，实际 ${r.ratio}`);
    assert(r.justify === 'flex-start', `主歌词应靠左（flex-start），实际 ${r.justify}`);
    assert(r.linesJustify === 'center', '歌词区应垂直居中');
    assert(r.padTop === '0px' && r.padBottom === '0px', '歌词区上下 padding 应为 0');
    assert(r.hasScroll === false, '短句不应滚动');
    assert(r.clipped === false, '短句不应被截断');
    assert(r.leftGap <= 2, `靠左时文本应贴近行左缘（安全边距内），leftGap=${r.leftGap}`);
    assert(r.withinSafe === true, '文本应在歌词区安全边距内，不压左右边缘');
  });

  /* ---------- 2. 超长歌词单行无缝滚动 ---------- */
  console.log('\n[超长歌词滚动]');
  let firstDuration = 0;
  await scenario('超长句触发单行滚动、双份文本、约 70px/s、动画名正确', async () => {
    const longText = '这是一段非常非常长的歌词用来触发单行无缝循环滚动效果的测试文本一二三四五六七八九十';
    feed('lyrics', { mode: 'single', units: [{ text: longText, startMs: 0, endMs: 200000 }] });
    await delay(200);
    const r = await evalJS(`(() => {
      const row = document.querySelector('.lyric-row.main');
      const track = row.querySelector('.lyric-scroll-track');
      const spans = row.querySelectorAll('.lyric-scroll-track .lyric-text');
      const w = spans[0] ? spans[0].getBoundingClientRect().width : 0;
      const dur = parseFloat(getComputedStyle(row).getPropertyValue('--scroll-duration'));
      return {
        hasScroll: row.classList.contains('scroll'),
        hasTrack: !!track,
        spanCount: spans.length,
        spanWidth: w,
        duration: dur,
        animName: track ? getComputedStyle(track).animationName : '',
        overflow: row.scrollWidth > row.clientWidth + 1,
      };
    })()`);
    assert(r.hasScroll === true, '超长句应带 scroll 类');
    assert(r.hasTrack === true, '应使用滚动轨道');
    assert(r.spanCount === 2, `滚动轨道应为双份文本，实际 ${r.spanCount}`);
    assert(r.animName === 'lyric-marquee', `动画名应为 lyric-marquee，实际 ${r.animName}`);
    // 期望时长 = max(3, (文本宽+48)/70/(1-0.12))
    const unit = r.spanWidth + 48;
    const expected = Math.max(3, unit / 70 / 0.88);
    assert(approx(r.duration, expected, 0.35), `滚动时长应约 ${expected.toFixed(2)}s（约 70px/s），实际 ${r.duration}`);
    firstDuration = r.duration;
  });

  await scenario('切换歌词立即重置动画（重建节点、时长按新文本重算）', async () => {
    const anotherLong = '换一首更长的歌词让它的宽度与上一句不同以便验证切换后重新计算滚动时长的一二三四五六七八九十甲';
    feed('lyrics', { mode: 'single', units: [{ text: anotherLong, startMs: 0, endMs: 200000 }] });
    await delay(200);
    const r = await evalJS(`(() => {
      const row = document.querySelector('.lyric-row.main');
      const track = row.querySelector('.lyric-scroll-track');
      return {
        text: track ? track.querySelector('.lyric-text').textContent : '',
        duration: parseFloat(getComputedStyle(row).getPropertyValue('--scroll-duration')),
      };
    })()`);
    assert(r.text.indexOf('换一首更长') === 0, '切换后应渲染新歌词文本');
    assert(r.duration !== firstDuration, '切换后滚动时长应重新计算');
  });

  /* ---------- 3. 暂停：滚动动画停止 ---------- */
  console.log('\n[暂停]');
  await scenario('暂停时滚动动画停顿（animation-play-state=paused），恢复后继续', async () => {
    feed('state', Object.assign({}, PLAYING, { status: 'paused' }));
    await delay(180);
    const paused = await evalJS(`(() => {
      const card = document.getElementById('card');
      const track = document.querySelector('.lyric-scroll-track');
      return {
        cardPaused: card.classList.contains('is-paused'),
        playState: track ? getComputedStyle(track).animationPlayState : 'none',
      };
    })()`);
    assert(paused.cardPaused === true, '暂停时卡片应带 is-paused');
    assert(paused.playState === 'paused', `暂停时滚动动画应为 paused，实际 ${paused.playState}`);

    feed('state', Object.assign({}, PLAYING, { status: 'playing' }));
    await delay(150);
    const resumed = await evalJS(`(() => {
      const card = document.getElementById('card');
      const track = document.querySelector('.lyric-scroll-track');
      return { cardPaused: card.classList.contains('is-paused'), playState: track ? getComputedStyle(track).animationPlayState : 'none' };
    })()`);
    assert(resumed.cardPaused === false, '恢复播放后 is-paused 应移除');
    assert(resumed.playState === 'running', '恢复播放后动画应 running');
  });

  /* ---------- 4. 主副音轨 ---------- */
  console.log('\n[主副音轨]');
  await scenario('主音轨 24px、副音轨 17px（v1.5.6）、主轨高亮', async () => {
    feed('state', PLAYING);
    feed('lyrics', {
      mode: 'manual',
      units: [
        {
          text: '',
          startMs: 0,
          endMs: 200000,
          mainTrack: { text: '主歌词示例文字', startMs: 0, endMs: 200000 },
          subTracks: [{ text: '副音轨示例文字', startMs: 0, endMs: 200000 }],
        },
      ],
    });
    await delay(180);
    const r = await evalJS(`(() => {
      const main = document.querySelector('.lyric-row.main');
      const sub = document.querySelector('.lyric-row.sub');
      return {
        mainFont: getComputedStyle(main).fontSize,
        subFont: getComputedStyle(sub).fontSize,
        mainActive: main.classList.contains('active'),
        subCount: document.querySelectorAll('.lyric-row.sub').length,
      };
    })()`);
    assert(r.mainFont === '24px', `主音轨应 24px，实际 ${r.mainFont}`);
    assert(r.subFont === '17px', `副音轨应 17px（v1.5.6 调大），实际 ${r.subFont}`);
    assert(parseFloat(r.subFont) < parseFloat(r.mainFont), `副音轨字号应小于主音轨，实际 ${r.subFont} vs ${r.mainFont}`);
    assert(r.mainActive === true, '主音轨应高亮 active');
    assert(r.subCount >= 1, '应渲染副音轨');
  });

  await scenario('仅副音轨时段：保持副音轨自身 17px / 400 / 0.5px，仅文字高亮（v1.5.6 不再升主大字）', async () => {
    feed('lyrics', {
      mode: 'manual',
      units: [
        {
          text: '',
          startMs: 0,
          endMs: 200000,
          subTracks: [{ text: '仅副音轨文字', startMs: 0, endMs: 200000 }],
        },
      ],
    });
    await delay(180);
    const r = await evalJS(`(() => {
      const el = document.querySelector('.lyric-row.sub.as-main');
      if (!el) return { found: false };
      const cs = getComputedStyle(el);
      return { found: true, font: cs.fontSize, stroke: cs.webkitTextStrokeWidth, weight: cs.fontWeight, color: cs.color, justify: cs.justifyContent };
    })()`);
    assert(r.found === true, '仅副音轨时应带 as-main 标记');
    assert(r.font === '17px', `仅副音轨应保持副音轨自身 17px（不得放大为 24px），实际 ${r.font}`);
    assert(r.weight === '400', `as-main 不得改字重，应保持副音轨 400，实际 ${r.weight}`);
    assert(r.stroke === '0.5px', `as-main 不得改描边，应保持副音轨 0.5px，实际 ${r.stroke}`);
    assert(r.color === 'rgb(255, 255, 255)', `as-main 文字应高亮为纯白，实际 ${r.color}`);
    assert(r.justify === 'flex-start', `副音轨应与主音轨统一靠左，实际 ${r.justify}`);
  });

  /* ---------- 5. 识别中 ---------- */
  console.log('\n[识别中 / 无歌词]');
  await scenario('识别中占位显示进度百分比', async () => {
    feed('lyrics', null);
    feed('pipeline', { state: 'running', stageText: '识别中', percent: 0.42 });
    await delay(150);
    const text = await evalJS(`document.querySelector('.lyric-placeholder') ? document.querySelector('.lyric-placeholder').textContent : ''`);
    assert(text.indexOf('42%') >= 0, `识别中应显示 42%，实际「${text}」`);
  });

  await scenario('无歌词显示“暂无歌词”', async () => {
    feed('pipeline', null);
    feed('lyrics', null);
    await delay(150);
    const text = await evalJS(`document.querySelector('.lyric-placeholder') ? document.querySelector('.lyric-placeholder').textContent : ''`);
    assert(text === '暂无歌词', `无歌词应显示“暂无歌词”，实际「${text}」`);
  });

  /* ---------- 6. 文字不溢出 / 不截断 / 不重叠 ---------- */
  console.log('\n[排版完整性]');
  await scenario('主副音轨多行不溢出、不截断、不重叠', async () => {
    feed('pipeline', null);
    feed('state', PLAYING);
    feed('lyrics', {
      mode: 'manual',
      units: [
        {
          text: '',
          startMs: 0,
          endMs: 200000,
          mainTrack: { text: '主歌词短句', startMs: 0, endMs: 200000 },
          subTracks: [
            { text: '副音轨一号', startMs: 0, endMs: 200000 },
            { text: '副音轨二号较长一点点', startMs: 0, endMs: 200000 },
          ],
        },
      ],
    });
    await delay(200);
    const r = await evalJS(`(() => {
      const rows = [...document.querySelectorAll('.lyric-row')].filter((el) => el.offsetParent !== null);
      const linesRect = document.querySelector('.lyric-lines').getBoundingClientRect();
      let overflow = false;
      let clip = false;
      const rects = [];
      for (const row of rows) {
        const rr = row.getBoundingClientRect();
        rects.push(rr);
        if (rr.right > linesRect.right + 1 || rr.left < linesRect.left - 1) overflow = true;
        const span = row.querySelector('.lyric-text');
        if (span && !row.classList.contains('scroll') && span.scrollWidth > row.clientWidth + 1) clip = true;
      }
      let overlap = false;
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (!(a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5)) overlap = true;
        }
      }
      return { rowCount: rows.length, overflow, clip, overlap };
    })()`);
    assert(r.rowCount >= 2, `应渲染多行，实际 ${r.rowCount}`);
    assert(r.overflow === false, '文字不应溢出容器');
    assert(r.clip === false, '非滚动行不应被截断');
    assert(r.overlap === false, '行之间不应重叠');
  });

  /* ---------- 6.5 底部按钮 / 进度条完整可见 ---------- */
  console.log('\n[底部可见性]');
  await scenario('底部按钮与进度条完整可见、不截断、不重叠、不溢出', async () => {
    feed('pipeline', null);
    feed('state', PLAYING);
    feed('lyrics', { mode: 'single', units: [{ text: '底部可见性检查歌词', startMs: 0, endMs: 200000 }] });
    await delay(180);
    const r = await evalJS(`(() => {
      const cardEl = document.getElementById('card');
      const card = cardEl.getBoundingClientRect();
      const cs = getComputedStyle(cardEl);
      const padBottom = parseFloat(cs.paddingBottom);
      const progress = document.querySelector('.progress-track').getBoundingClientRect();
      const foot = document.querySelector('.foot').getBoundingClientRect();
      const lines = document.querySelector('.lyric-lines').getBoundingClientRect();
      const items = [...document.querySelector('.foot').querySelectorAll('.time, .identify-btn, .badge')]
        .filter((el) => el.offsetParent !== null && el.getBoundingClientRect().width > 0);
      let hOverlap = false;
      let outX = false;
      const rects = items.map((el) => el.getBoundingClientRect());
      for (const rr of rects) {
        if (rr.left < card.left - 0.5 || rr.right > card.right + 0.5) outX = true;
      }
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (!(a.right <= b.left + 0.5 || b.right <= a.left + 0.5)) hOverlap = true;
        }
      }
      return {
        progressBottom: progress.bottom,
        cardBottom: card.bottom,
        padBottom,
        footBottom: foot.bottom,
        progressTop: progress.top,
        progressH: progress.height,
        linesBottom: lines.bottom,
        footTop: foot.top,
        footH: foot.height,
        outX,
        hOverlap,
        itemCount: items.length,
        docH: document.documentElement.scrollHeight,
        innerH: window.innerHeight,
      };
    })()`);
    assert(r.progressH >= 2 && r.progressH <= 6, `进度条高度异常：${r.progressH}`);
    assert(
      r.progressBottom <= r.cardBottom - r.padBottom + 1,
      `进度条被截断：bottom=${r.progressBottom} (cardBottom-padding=${r.cardBottom - r.padBottom})`
    );
    assert(r.footBottom <= r.progressTop + 1, `底部按钮与进度条重叠：footBottom=${r.footBottom} progressTop=${r.progressTop}`);
    assert(r.linesBottom <= r.footTop + 1, `歌词区与底部重叠：linesBottom=${r.linesBottom} footTop=${r.footTop}`);
    assert(r.footH > 0 && r.itemCount >= 3, `底部元素缺失：footH=${r.footH} itemCount=${r.itemCount}`);
    assert(r.outX === false, '底部元素横向溢出卡片');
    assert(r.hOverlap === false, '底部元素横向重叠');
    assert(r.docH <= r.innerH + 1, `页面纵向溢出：docH=${r.docH} innerH=${r.innerH}`);
  });

  /* ---------- 7. 窗口尺寸 ---------- */
  console.log('\n[窗口尺寸]');
  await scenario('悬浮窗尺寸常量为 430×190，视口测量一致', async () => {
    // 1) 静态确认主进程窗口尺寸常量
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert(/WINDOW_WIDTH\s*=\s*430/.test(mainSrc), 'WINDOW_WIDTH 应为 430');
    assert(/WINDOW_HEIGHT\s*=\s*190/.test(mainSrc), 'WINDOW_HEIGHT 应为 190');

    // 2) 渲染视口实测：宽度必须 430；高度允许 Windows 无边框客户区常见的 +2px 边框偏差
    const size = win.getContentSize();
    const page = await evalJS('({ w: window.innerWidth, h: window.innerHeight })');
    assert(page.w === 430 && size[0] === 430, `宽度应为 430，实测 viewport=${page.w} window=${size[0]}`);
    assert(
      page.h >= 190 && page.h <= 192,
      `高度应约 190（Windows 无边框客户区常见 +2px），实测 ${page.h}`
    );
  });

  /* ---------- 7.5 更新窗口冒烟 ---------- */
  console.log('\n[更新窗口]');
  await scenario('更新窗口正常加载、显示当前版本、无 console error', async () => {
    const updErrors = [];
    const uw = new BrowserWindow({
      width: 580,
      height: 480,
      show: false,
      frame: false,
      webPreferences: {
        preload: path.join(__dirname, 'test-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    uw.webContents.on('console-message', (_e, level, message) => {
      if (level === 3) updErrors.push(message);
    });
    await uw.loadFile(path.join(__dirname, '..', 'renderer', 'update.html'));
    await delay(500);
    const info = await uw.webContents.executeJavaScript(
      `({ status: document.getElementById('statusText').textContent, current: document.getElementById('currentVersion').textContent })`,
      true
    );
    assert(info.current === 'v1.2.0', `更新窗口应显示当前版本 v1.2.0，实际 ${info.current}`);
    assert(info.status.indexOf('最新') >= 0, `无更新时应显示“已是最新版本”，实际「${info.status}」`);
    assert(updErrors.length === 0, `更新窗口出现 console error：${updErrors.join(' | ')}`);
    uw.destroy();
  });

  /* ---------- 8. 控制台无 error ---------- */
  console.log('\n[控制台]');
  await scenario('控制台无新增 error', () => {
    assert(consoleErrors.length === 0, `出现 console error：${consoleErrors.join(' | ')}`);
  });

  console.log('\n================= 汇总 =================');
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) console.log('（存在失败项，详见上方）');

  if (win && !win.isDestroyed()) win.destroy();
  try {
    fs.rmSync(tempUserData, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }

  const code = fail ? 1 : 0;
  // 兜底：确保进程一定退出，避免透明窗口在部分环境残留
  setTimeout(() => process.exit(code), 300);
  app.exit(code);
}

main().catch((err) => {
  console.error('[verify-layout] 运行失败:', err && err.stack ? err.stack : err);
  app.exit(2);
});