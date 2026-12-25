'use strict';

/**
 * 更新窗（v1.5.8：下载阶段与安装准备阶段分离）
 *
 * 时序：检查 → 点「立即更新」进入下载阶段（窗内持续上报进度，主程序不退出、不弹退出提示）
 *       → 「文件完整 + 大小 + SHA-256」三重校验通过 → 主进程弹「需要关闭桌面悬浮歌词」确认框
 *       → 用户确认后才退出并拉起安装 / 替换脚本。
 * 失败：按「网络停滞中断 / 文件大小校验不匹配 / 哈希校验失败」给出细分文案，
 *       保留临时件并在窗内提供【重试下载】，旧版继续运行。
 */

const els = {
  closeBtn: document.getElementById('closeBtn'),
  currentVersion: document.getElementById('currentVersion'),
  modeBadge: document.getElementById('modeBadge'),
  sourcePath: document.getElementById('sourcePath'),
  sourceBadge: document.getElementById('sourceBadge'),
  // v1.5.8 纠偏（r92）：chooseSourceBtn 已随「更新源可配置」能力移除
  updateSummary: document.getElementById('updateSummary'),
  logDetails: document.getElementById('logDetails'),
  statusText: document.getElementById('statusText'),
  progressWrap: document.getElementById('progressWrap'),
  progressFill: document.getElementById('progressFill'),
  progressText: document.getElementById('progressText'),
  updateBox: document.getElementById('updateBox'),
  curVer: document.getElementById('curVer'),
  latestVer: document.getElementById('latestVer'),
  changelog: document.getElementById('changelog'),
  pkgInfo: document.getElementById('pkgInfo'),
  errorBox: document.getElementById('errorBox'),
  recheckBtn: document.getElementById('recheckBtn'),
  retryBtn: document.getElementById('retryBtn'),
  // v1.5.8 修订：检查 / 下载失败时的手动兜底入口（打开官方发布页）
  openPageBtn: document.getElementById('openPageBtn'),
  // v1.6.0：升级未能启动时的手动兜底入口（把安装包放到下载文件夹并选中）
  openInstallerBtn: document.getElementById('openInstallerBtn'),
  // v1.6.1：慢网兜底入口（复制下载链接给浏览器 / 下载器续传）
  copyLinkBtn: document.getElementById('copyLinkBtn'),
  laterBtn: document.getElementById('laterBtn'),
  updateBtn: document.getElementById('updateBtn'),
};

let busy = false;

function setStatus(text, kind) {
  els.statusText.textContent = text;
  els.statusText.className = `status${kind ? ' ' + kind : ''}`;
}

function showError(message) {
  els.errorBox.textContent = String(message || '');
  els.errorBox.hidden = false;
}

function hideError() {
  els.errorBox.hidden = true;
  els.errorBox.textContent = '';
}

function setBusy(value) {
  busy = value;
  els.recheckBtn.disabled = value;
  if (!value) els.updateBtn.disabled = false;
}

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function baseName(p) {
  return String(p || '').split(/[\\/]/).pop();
}

/* ---------------- 下载速度与剩余时间（v1.6.5） ---------------- */

const RATE = (typeof window !== 'undefined' && window.DFLRate) || null;
let rateSamples = [];

function resetRate() {
  rateSamples = [];
}

/* ---------------- 下载进度（v1.5.8） ---------------- */

function showProgress() {
  els.progressWrap.hidden = false;
}

function hideProgress() {
  els.progressWrap.hidden = true;
  if (els.progressFill) els.progressFill.style.width = '0%';
  resetRate();
}

function renderProgress(s) {
  const total = Number(s.total) > 0 ? Number(s.total) : 0;
  const loaded = Number(s.loaded) > 0 ? Number(s.loaded) : 0;
  const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
  showProgress();
  els.progressFill.style.width = percent + '%';

  // v1.6.5：实时速度与预计剩余时间。滑动窗口 3 s，跨度不足 800 ms 或进度停滞时不显示，
  // 续传/重试回退由 pushSample 重建窗口，避免出现负速度或虚高速度。
  let rateNote = '';
  if (RATE) {
    const now = Date.now();
    rateSamples = RATE.pushSample(rateSamples, now, loaded).samples;
    const rate = RATE.computeRate(rateSamples, now, total, loaded);
    if (rate) {
      const speed = RATE.formatSpeed(rate.bps);
      const eta = RATE.formatEta(rate.etaSec);
      rateNote = (speed ? ' · ' + speed : '') + (eta ? ' · ' + eta : '');
    }
  }

  const attempt = Number(s.attempt) || 0;
  const retryNote = attempt > 0 ? `（第 ${attempt} 次重试）` : '';
  els.progressText.textContent = total
    ? `${percent}% · ${formatSize(loaded)} / ${formatSize(total)}${rateNote}${retryNote}`
    : `已下载 ${formatSize(loaded)}${rateNote}${retryNote}`;
}

/* ---------------- 生效更新源展示（v1.5.8） ---------------- */

function renderSourceMeta(res) {
  if (!res) return;
  if (res.currentVersion) els.currentVersion.textContent = 'v' + res.currentVersion;
  if (res.mode) {
    els.modeBadge.hidden = false;
    els.modeBadge.textContent = res.mode === 'portable' ? '便携版' : '安装版';
  }
  // v1.5.8 纠偏（r92）：用户侧只有一条网络更新链路，这里只展示来源，不提供修改入口。
  // sourceFrom==='debug' 仅出现在开发者用环境变量注入时，此时如实标出调试来源。
  const isDebug = res.sourceFrom === 'debug';
  // v1.8.4：清单来自国内镜像时如实标出，排障时一眼看出这次走的是哪条路
  const srcName = String(res.sourceName || '');
  const isMirror = !isDebug && !!srcName && srcName !== 'official';
  const shown = isDebug
    ? res.sourceKind === 'remote'
      ? res.sourceUrl || ''
      : res.sourceDir || ''
    : isMirror
      ? (res.sourceLabel || '国内镜像 ' + srcName) + '：' + (res.sourceUrl || '')
      : res.sourceUrl || '官方服务器（GitHub Releases）';
  if (shown) {
    els.sourcePath.textContent = shown;
    els.sourcePath.title = shown;
  }
  if (els.sourceBadge) {
    els.sourceBadge.hidden = false;
    els.sourceBadge.textContent = isDebug ? '开发者调试源' : isMirror ? '国内镜像' : '官方服务器';
  }
}

function resetActions() {
  els.updateBox.hidden = true;
  els.updateBtn.hidden = true;
  els.retryBtn.hidden = true;
  els.openPageBtn.hidden = true;
  if (els.copyLinkBtn) els.copyLinkBtn.hidden = true;
  if (els.openInstallerBtn) els.openInstallerBtn.hidden = true;
  els.laterBtn.hidden = true;
  hideProgress();
}

function renderResult(res) {
  hideError();
  resetActions();

  if (!res || !res.ok) {
    setStatus('检查更新失败', 'error');
    // v1.5.8：本地源与远程源的失败原因已拆细，直接展示主进程给到的具体说明
    showError((res && res.message) || '无法读取更新信息，请确认更新源地址或本地文件夹可用');
    // v1.5.8 修订：检查失败时给一条能自己走通的路（打开发布页手动下载），不再让用户对着红字卡死
    els.openPageBtn.hidden = false;
    els.laterBtn.hidden = false;
    return;
  }

  renderSourceMeta(res);

  if (!res.hasUpdate) {
    setStatus('已是最新版本', 'up-to-date');
    els.laterBtn.hidden = false;
    return;
  }

  els.updateBox.hidden = false;
  els.curVer.textContent = 'v' + res.currentVersion;
  els.latestVer.textContent = 'v' + res.latestVersion;
  // v1.5.8 纠偏（r83）：首屏显示简略更新内容（一句话），完整更新日志收在折叠区里
  els.updateSummary.textContent = res.summary || '修复若干问题并优化使用体验';
  els.changelog.textContent = res.changelog || '（无更新日志）';
  if (els.logDetails) els.logDetails.open = false;

  if (res.mode === 'portable') {
    const name = baseName(res.portablePath) || baseName(res.setupPath);
    const size = res.portableSize != null ? formatSize(res.portableSize) : '';
    els.pkgInfo.textContent = `新版便携版文件：${name}${size ? '（' + size + '）' : ''}，校验通过并确认关闭后才替换当前 portable exe`;
  } else if (res.packSize && res.fullOnly !== true) {
    // v1.6.6：增量可用时先说清楚「不用再下完整安装包」，这是本次改动的核心收益
    els.pkgInfo.textContent = `增量更新：只下载变化部分（约 ${formatSize(res.packSize)}），不再下载完整安装包`;
  } else {
    els.pkgInfo.textContent = `安装包：${baseName(res.setupPath)}（${formatSize(res.fileSize)}）`;
  }

  setStatus('发现新版本，是否立即更新？', 'has-update');
  els.updateBtn.hidden = false;
  els.updateBtn.textContent = '立即更新';
  els.laterBtn.hidden = false;
}

/* ---------------- 下载 / 安装准备两阶段界面状态 ---------------- */

function enterDownloading(s) {
  setBusy(true);
  hideError();
  showProgress();
  if (s) renderProgress(s);
  els.updateBtn.hidden = false;
  els.updateBtn.disabled = true;
  els.updateBtn.textContent = '下载中…';
  els.retryBtn.hidden = true;
  setStatus('正在后台下载安装包，可继续使用软件（未关闭程序）', 'has-update');
}

function enterRetrying(s) {
  showProgress();
  if (s) renderProgress(s);
  const reason =
    s && s.reason === 'size-mismatch'
      ? '文件大小校验不匹配'
      : s && s.reason === 'stalled'
      ? '网络停滞中断'
      : s && s.reason === 'timeout'
      ? '本次尝试超过时长上限'
      : s && s.reason === 'range-mismatch'
      ? '服务端不支持续传区间'
      : '下载中断';
  const nth = s ? Number(s.attempt) || 0 : 0;
  const max = s ? Number(s.maxRetries) || 3 : 3;
  setStatus(`${reason}，正在从断点继续（第 ${nth}/${max} 次）…`, 'has-update');
}

function enterVerified(res) {
  setBusy(false);
  hideProgress();
  els.updateBtn.hidden = false;
  els.updateBtn.disabled = false;
  els.updateBtn.textContent = '立即升级';
  els.retryBtn.hidden = true;
  // 校验通过就不再需要手动兜底入口
  els.openPageBtn.hidden = true;
  els.laterBtn.hidden = false;
  const size = res && res.size ? formatSize(res.size) : '';
  const delta = res && res.updateMode === 'delta' ? (res.delta || {}) : null;
  if (delta) {
    // v1.6.6：把「这次到底改了什么」讲清楚——用户才敢点升级
    const st = delta.stats || {};
    const parts = [];
    if (Number(st.writeFiles) > 0) parts.push('替换 ' + Number(st.writeFiles) + ' 个文件');
    if (Number(st.deleteFiles) > 0) parts.push('删除 ' + Number(st.deleteFiles) + ' 个旧文件');
    const what = parts.length ? parts.join('、') : '少量文件';
    setStatus('增量更新已就绪（' + what + '）', 'has-update');
    showError(
      '本次只下载了变化部分' + (size ? '（' + size + '）' : '') + '：' + what + '。\n' +
        '确认关闭桌面悬浮歌词后开始替换；歌词缓存、曲库配置与设置都不在替换范围内。\n' +
        '替换失败会自动恢复旧版，并改用完整安装包下载。'
    );
    els.errorBox.hidden = true;
    return;
  }
  setStatus('校验通过，等待确认关闭程序升级', 'has-update');
  showError('安装包已下载并完成大小与 SHA-256 校验' + (size ? '（' + size + '）' : '') + '。确认关闭桌面悬浮歌词后即可安装；歌词缓存与曲库配置不会丢失。');
  els.errorBox.hidden = true;
}

/**
 * v1.6.3：安装助手类失败——程序已经准备退出、但助手脚本没跑起来。
 * 这跟「下载不完整」是两回事，不能挂在下载文案下（用户会反复点重试，而重试根本治不了它）。
 */
const HELPER_FAIL_REASONS = {
  'helper-not-started': '安装助手没有写出启动回执（脚本可能一行都没跑）',
  'helper-exit': '安装助手进程提前退出',
  'spawn-error': '无法启动安装助手进程',
  'launch-failed': '启动安装程序失败',
  'no-receipt': '安装助手没有返回启动回执',
};

function isHelperFail(reason) {
  return !!reason && Object.prototype.hasOwnProperty.call(HELPER_FAIL_REASONS, reason);
}

function enterFailed(res) {
  if (isHelperFail(res && res.reason)) {
    enterInterrupted(res);
    return;
  }
  setBusy(false);
  hideProgress();
  els.updateBtn.hidden = false;
  els.updateBtn.disabled = false;
  els.updateBtn.textContent = '立即更新';
  els.retryBtn.hidden = false;
  els.openPageBtn.hidden = false;
  if (els.copyLinkBtn) els.copyLinkBtn.hidden = false;
  els.laterBtn.hidden = false;
  // v1.6.1：已下字节 > 0 时明确说明「不会白下」——慢网用户最怕从头重来
  const got = res && Number(res.loadedBytes) > 0 ? Number(res.loadedBytes) : 0;
  setStatus(got ? '下载中断，已下部分会保留，重试从断点继续' : '下载不完整，旧版继续运行', 'error');
  const kept = res && res.keptPath ? '\n保留的临时包：' + baseName(res.keptPath) : '';
  const resumeNote = got ? '\n已下载 ' + formatSize(got) + '，点【重试下载】会从断点继续，不会从头重下。' : '';
  showError(((res && res.message) || '下载安装包失败，旧版继续运行') + resumeNote + kept);
}

function enterPreparing() {
  setBusy(true);
  hideProgress();
  els.retryBtn.hidden = true;
  els.laterBtn.hidden = true;
  els.updateBtn.hidden = true;
  setStatus('正在关闭程序并安装新版本…', 'preparing');
}

/**
 * v1.6.0：升级没能启动时的状态（助手未跑起来 / 被安全软件拦截 / 拉起即失败）。
 * 不静默、不假装成功：明确告知旧版仍在运行、安装包在哪、下一步怎么做。
 */
function enterInterrupted(res) {
  setBusy(false);
  hideProgress();
  els.updateBox.hidden = true;
  els.updateBtn.hidden = true;
  els.retryBtn.hidden = true;
  els.openPageBtn.hidden = false;
  if (els.openInstallerBtn) els.openInstallerBtn.hidden = false;
  els.laterBtn.hidden = false;
  setStatus('升级未完成，旧版继续运行', 'error');
  const savedPath = res && res.installerPath ? res.installerPath : '';
  const logPath = res && res.logPath ? res.logPath : '';
  const reason = (res && res.message) || '安装助手未能启动';
  showError(
    reason +
      (savedPath ? '\n安装包已保留：' + savedPath : '') +
      (logPath ? '\n助手日志：' + logPath + '（日志为空即说明脚本没有执行）' : '') +
      '\n点击【打开安装包】会把它放到「下载」文件夹并选中；先退出桌面悬浮歌词，再双击该文件完成安装。'
  );
}

async function loadSource() {
  try {
    if (!window.lyricsAPI || !window.lyricsAPI.update) return;
    const res = await window.lyricsAPI.update.source();
    if (res && res.ok) renderSourceMeta(res);
  } catch (_) {
    /* ignore */
  }
}

async function runCheck() {
  if (!window.lyricsAPI || !window.lyricsAPI.update || typeof window.lyricsAPI.update.check !== 'function') {
    setStatus('更新接口不可用', 'error');
    showError('更新接口未就绪，请重启程序后重试');
    return;
  }
  setBusy(true);
  hideError();
  resetActions();
  setStatus('正在检查更新…');

  let res;
  try {
    res = await window.lyricsAPI.update.check();
  } catch (err) {
    res = { ok: false, reason: 'error', message: err && err.message ? err.message : String(err) };
  }
  setBusy(false);
  renderResult(res);
}

/** 下载阶段：调 apply / retry，进度由 update:status 事件持续驱动 */
async function runDownloadPhase(apiMethod, apiArgs) {
  if (busy) return;
  const api = window.lyricsAPI && window.lyricsAPI.update;
  if (!api || typeof api[apiMethod] !== 'function') {
    showError('更新接口未就绪');
    return;
  }
  enterDownloading(null);
  let res;
  try {
    res = apiArgs === undefined ? await api[apiMethod]() : await api[apiMethod](apiArgs);
  } catch (err) {
    res = { ok: false, reason: 'error', message: err && err.message ? err.message : String(err) };
  }

  if (!res) return;
  if (!res.ok) {
    if (res.stage === 'failed' || res.reason !== 'no-update') enterFailed(res);
    else {
      setBusy(false);
      setStatus('当前已是最新版本', 'up-to-date');
    }
    return;
  }
  // 下载并校验通过：主进程已弹确认框，此处按用户选择落界面状态
  if (res.stage === 'preparing') enterPreparing();
  else if (res.stage === 'deferred' || res.stage === 'verified') enterVerified(res);
  else enterVerified(res);
}

function onUpdate() {
  runDownloadPhase('apply');
}

function onRetry() {
  runDownloadPhase('retry');
}

function onCommit() {
  runDownloadPhase('commit');
}

function dismiss() {
  if (window.lyricsAPI && window.lyricsAPI.update) window.lyricsAPI.update.dismiss();
}

/** 重开更新窗时恢复进行中的下载状态：关窗不终止下载，进度也不丢 */
async function restoreState() {
  const api = window.lyricsAPI && window.lyricsAPI.update;
  if (!api || typeof api.state !== 'function') return null;
  let st = null;
  try {
    st = await api.state();
  } catch (_) {
    return null;
  }
  if (!st || !st.ok || st.state === 'idle') return null;
  if (st.state === 'downloading') {
    enterDownloading((st.lastStatus && st.lastStatus.stage === 'downloading' && st.lastStatus) || null);
    return st;
  }
  if (st.state === 'verified') {
    enterVerified(st.result || {});
    return st;
  }
  // v1.6.0：升级没能启动（关窗重开也要能看到，不能退回成普通失败态）
  if (st.state === 'interrupted') {
    enterInterrupted(Object.assign({}, st.lastStatus || {}, st.result || {}));
    return st;
  }
  if (st.state === 'failed') {
    enterFailed(st.result || st.lastStatus || {});
    return st;
  }
  return st;
}

document.addEventListener('DOMContentLoaded', () => {
  els.closeBtn.addEventListener('click', dismiss);
  els.laterBtn.addEventListener('click', dismiss);
  els.recheckBtn.addEventListener('click', runCheck);
  els.updateBtn.addEventListener('click', () => {
    // 已校验通过时该按钮语义为「立即升级」，直接走安装准备阶段
    if (els.updateBtn.textContent === '立即升级') onCommit();
    else onUpdate();
  });
    els.retryBtn.addEventListener('click', onRetry);
  // v1.5.8 修订：失败态【打开发布页】——检查或下载走不通时，用户至少能自己拿到安装包
  els.openPageBtn.addEventListener('click', () => {
    const api = window.lyricsAPI && window.lyricsAPI.update;
    if (api && typeof api.openReleases === 'function') api.openReleases();
  });

  // v1.6.1：慢网兜底——复制下载链接，用户可丢进浏览器 / 下载器断点续传
  if (els.copyLinkBtn) {
    els.copyLinkBtn.addEventListener('click', async () => {
      const api = window.lyricsAPI && window.lyricsAPI.update;
      if (!api || typeof api.copyDownloadUrl !== 'function') {
        showError('更新接口未就绪，请重启程序后重试');
        return;
      }
      let res;
      try {
        res = await api.copyDownloadUrl();
      } catch (err) {
        res = { ok: false, message: err && err.message ? err.message : String(err) };
      }
      if (res && res.ok) setStatus('下载链接已复制，可粘贴到浏览器或下载器里续传', 'has-update');
      else showError((res && res.message) || '复制下载链接失败');
    });
  }

  // v1.6.0：升级未完成时的手动兜底——把已校验的安装包放到「下载」文件夹并选中
  if (els.openInstallerBtn) {
    els.openInstallerBtn.addEventListener('click', async () => {
      const api = window.lyricsAPI && window.lyricsAPI.update;
      if (!api || typeof api.openInstaller !== 'function') {
        showError('更新接口未就绪，请重启程序后重试');
        return;
      }
      let res;
      try {
        res = await api.openInstaller();
      } catch (err) {
        res = { ok: false, message: err && err.message ? err.message : String(err) };
      }
      if (res && res.ok) {
        setStatus('已定位到安装包，退出本程序后双击安装', 'error');
        showError(
          (res.message || '安装包已放到下载文件夹') +
            '\n位置：' +
            res.path +
            '\n先退出桌面悬浮歌词，再双击该文件完成安装。'
        );
      } else if (res && res.message) {
        showError(res.message);
      }
    });
  }

  // v1.5.8 纠偏（r92）：原 chooseSourceBtn「在设置中修改更新源」监听已删除——
  // 更新来源固定为官方服务器，界面无需任何跳过去改源的入口。

  if (window.lyricsAPI && window.lyricsAPI.update && typeof window.lyricsAPI.update.onStatus === 'function') {
    window.lyricsAPI.update.onStatus((status) => {
      if (!status || !status.stage) return;
      if (status.stage === 'downloading') {
        enterDownloading(status);
        return;
      }
      if (status.stage === 'resume') {
        // v1.6.1：跨 App 重启后从断点接着下
        enterDownloading(status);
        setStatus('发现上次未下完的安装包，从断点继续下载（已下部分不会作废）', 'has-update');
        return;
      }
      if (status.stage === 'retry') {
        enterRetrying(status);
        return;
      }
      if (status.stage === 'verified') {
        setStatus('正在校验文件大小与 SHA-256…', 'has-update');
        return;
      }
      // v1.6.6：增量不可用时静默切换全量——用户只需知道「正在下完整安装包」，不当作失败
      if (status.stage === 'fallback-full') {
        // v1.8.1：显示主进程按 reason 生成的具体原因，不再笼统说“不可用”
        setStatus(status.message || '增量更新不可用，正在下载完整安装包…', 'has-update');
        return;
      }
      if (status.stage === 'await-user') {
        enterVerified(status.result || null);
        return;
      }
      if (status.stage === 'preparing') {
        enterPreparing();
        return;
      }
      // v1.6.0：助手没起来——不退出程序，明确报「升级未完成」并给手动安装入口
      if (status.stage === 'interrupted') {
        enterInterrupted(status);
        return;
      }
      if (status.stage === 'failed') {
        enterFailed(status);
        return;
      }
      if (status.stage === 'error') {
        setBusy(false);
        hideProgress();
        els.updateBtn.hidden = false;
        els.updateBtn.disabled = false;
        els.updateBtn.textContent = '立即更新';
        els.openPageBtn.hidden = false;
        setStatus('更新失败，旧版继续运行', 'error');
        showError(status.message || '启动安装程序失败，旧版继续运行');
      }
    });
  }

  loadSource();
  restoreState().then((st) => {
    // 正在下载或已有结果时不再重跑检查，避免覆盖当前状态
    if (!st) runCheck();
  });
});
