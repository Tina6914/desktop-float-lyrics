'use strict';

/**
 * 更新窗（v1.8.6：状态机与文案重构）
 *
 * 时序：检查 → 发现新版本 → 点【立即更新】进入下载阶段（窗内持续上报进度，主程序不退出、不弹退出提示）
 *       → 增量：拉清单 / 解包 / 打补丁（staging，不确定进度）
 *       → 「文件完整 + 大小 + SHA-256」三重校验通过 → 主进程弹「需要关闭桌面悬浮歌词」确认框
 *       → 用户确认后才退出并拉起安装 / 替换脚本。
 * 失败：按 phase（manifest / download / delta / install）分派文案，
 *       保留临时件并在窗内提供【重试下载】，旧版继续运行。
 *
 * v1.8.6 结构要点（《v1.8.6-状态机与文案-改动清单与测试计划.md》14 项）：
 *  - 界面状态唯一来源 viewMode（VIEW.*），按钮语义走 btnIntent，不再从按钮文字反推；
 *  - 状态行由 setStageStatus(stage, …) 按 STAGE_RANK 写入，低优先级事件不覆盖高优先级文案；
 *  - 右下按钮显隐与文案统一由 renderFooter(view) 决定，文案常量集中在 FOOTER_TEXT；
 *  - 包信息由 renderPkgInfo(view, res) 随阶段重算；失败文案由 downloadErrorText 按 phase 分派。
 */

const VIEW = {
  IDLE: 'idle',
  CHECKING: 'checking',
  UP_TO_DATE: 'up-to-date',
  HAS_UPDATE: 'has-update',
  DOWNLOADING: 'downloading',
  STAGING: 'staging',
  VERIFIED: 'verified',
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
  PREPARING: 'preparing',
  CHECK_FAILED: 'check-failed',
};

const BTN_INTENT = {
  UPDATE: 'update',
  RETRY: 'retry',
  COMMIT: 'commit',
};

/** 状态行优先级：checking 1 < downloading 2 < retry/resume/fallback 3 < staging 4 < verified 5 < failed/interrupted 6 < preparing 7 */
const STAGE_RANK = {
  checking: 1,
  downloading: 2,
  retry: 3,
  resume: 3,
  'fallback-full': 3,
  staging: 4,
  verified: 5,
  failed: 6,
  interrupted: 6,
  preparing: 7,
};

/** 右下按钮文案集中一处，不再散落在各失败分支（v1.8.6 M16；v1.8.7 M13 补主按钮文案） */
const FOOTER_TEXT = {
  CLOSE: '关闭',
  LATER: '以后再说',
  BACKGROUND: '后台继续，稍后再看',
  RETRY: '重试下载',
  RESUME: '继续下载',
  APPLY: '立即更新',
};

const els = {
  // v1.8.7 M19：主体容器——内容少的态用它挂 compact 类垂直居中
  body: document.querySelector('main.body'),
  closeBtn: document.getElementById('closeBtn'),
  currentVersion: document.getElementById('currentVersion'),
  modeBadge: document.getElementById('modeBadge'),
  sourcePath: document.getElementById('sourcePath'),
  sourceBadge: document.getElementById('sourceBadge'),
  // v1.5.8 纠偏（r92）：chooseSourceBtn 已随「更新源可配置」能力移除
  updateSummary: document.getElementById('updateSummary'),
  logDetails: document.getElementById('logDetails'),
  statusText: document.getElementById('statusText'),
  statusNote: document.getElementById('statusNote'),
  skeleton: document.getElementById('skeleton'),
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
let viewMode = VIEW.IDLE;
let btnIntent = BTN_INTENT.UPDATE;
/** 最近一次检查 / 下载结果：阶段切换时据此重算包信息与按钮 */
let lastResult = null;
/** 本次是否已确定改用完整安装包（增量回退后置 true） */
let pkgUseFull = false;
/** 状态行当前优先级（粘性文案用） */
let stageStatusRank = 0;

/* ---------------- 状态行 ---------------- */

function setStatus(text, kind) {
  els.statusText.textContent = text;
  els.statusText.className = `status${kind ? ' ' + kind : ''}`;
}

/**
 * 按 stage 写状态行：rank 低于当前的不覆盖（v1.8.6 M8）。
 * force=true 时无条件写入（状态回退或同阶段重写用）。
 */
function setStageStatus(stage, text, kind, opts) {
  const rank = STAGE_RANK[stage] || 0;
  const force = !!(opts && opts.force);
  if (!force && rank < stageStatusRank) return false;
  stageStatusRank = rank;
  setStatus(text, kind);
  return true;
}

function resetStageStatus() {
  stageStatusRank = 0;
}

function setStatusNote(text) {
  if (els.statusNote) els.statusNote.textContent = String(text || '');
}

function setSkeleton(on) {
  if (els.skeleton) els.skeleton.hidden = !on;
}

/* ---------------- 说明区 ---------------- */

function showError(message) {
  els.errorBox.className = 'error-box';
  els.errorBox.textContent = String(message || '');
  els.errorBox.hidden = false;
}

/** 中性说明（不是错误）：校验通过后的「这次改了什么」用它，不再写完就藏（v1.8.6 M6） */
function showInfo(message) {
  els.errorBox.className = 'error-box info';
  els.errorBox.textContent = String(message || '');
  els.errorBox.hidden = false;
}

function hideError() {
  els.errorBox.hidden = true;
  els.errorBox.textContent = '';
  els.errorBox.className = 'error-box';
}

function setBusy(value) {
  busy = value;
  els.recheckBtn.disabled = value;
}

/* ---------------- 小工具 ---------------- */

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 散文句里表示「大约多少」：只给大概量级，返回空串表示没有数据（v1.8.6 M5） */
function approxSize(bytes) {
  const s = formatSize(bytes);
  return s ? '约 ' + s : '';
}

function baseName(p) {
  return String(p || '').split(/[\\/]/).pop();
}

function hostOf(url) {
  const m = String(url || '').match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i);
  return m ? m[1] : '';
}

/** 「替换 3 个文件、删除 1 个旧文件」；无变化时返回空串 */
function changesText(stats) {
  const st = stats || {};
  const w = Number(st.writeFiles) > 0 ? Number(st.writeFiles) : 0;
  const d = Number(st.deleteFiles) > 0 ? Number(st.deleteFiles) : 0;
  if (!w && !d) return '';
  const parts = [];
  if (w) parts.push('替换 ' + w + ' 个文件');
  if (d) parts.push('删除 ' + d + ' 个旧文件');
  return parts.join('、');
}

/* ---------------- 下载速度与剩余时间（v1.6.5） ---------------- */

const RATE = (typeof window !== 'undefined' && window.DFLRate) || null;
let rateSamples = [];

function resetRate() {
  rateSamples = [];
}

/* ---------------- 下载进度（v1.5.8） ---------------- */

/** 不确定进度（staging 阶段没有可预期的百分比，v1.8.6 M9） */
function setIndeterminate(on) {
  if (!els.progressFill) return;
  els.progressFill.classList.toggle('indeterminate', !!on);
}

function showProgress() {
  setSkeleton(false);
  els.progressWrap.hidden = false;
}

function hideProgress() {
  setSkeleton(false);
  els.progressWrap.hidden = true;
  setIndeterminate(false);
  if (els.progressFill) els.progressFill.style.width = '0%';
  resetRate();
}

function renderProgress(s) {
  setIndeterminate(false);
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

/* ---------------- 生效更新源展示（v1.5.8 / v1.8.6 M17） ---------------- */

/**
 * 来源行改「源名 · 域名」两段式：镜像的完整 URL 只进 title。
 * 镜像 URL 本身是代理形式（https://gh-proxy.com/https://github.com/…），
 * 直接展示会二次拼接前缀并被单行省略号截断，看不到有效信息。
 */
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

  let shown = '';
  let full = '';
  if (isDebug) {
    shown = res.sourceKind === 'remote' ? res.sourceUrl || '' : res.sourceDir || '';
    full = shown;
  } else if (isMirror) {
    const label = String(res.sourceLabel || '国内镜像 ' + srcName).replace(/[：:]\s*$/, '');
    const host = hostOf(res.sourceUrl);
    // M17：一律「源名 · 域名」两段式；源名自带域名（如「国内镜像 gh-proxy.com」）时先剥掉，避免域名重复
    if (host) {
      const bare = label.split(host).join(' ').replace(/\s+/g, ' ').trim();
      shown = bare && bare !== host ? bare + ' · ' + host : host;
    } else {
      shown = label;
    }
    full = String(res.sourceUrl || '');
  } else {
    // v1.8.7 M20：官方态与镜像态统一为「源名 · 域名」两段式，完整 URL 仍进 title
    const host = hostOf(res.sourceUrl) || 'github.com';
    shown = '官方服务器 · ' + host;
    full = String(res.sourceUrl || '');
  }

  if (shown) {
    els.sourcePath.textContent = shown;
    els.sourcePath.title = full || shown;
  }
  if (els.sourceBadge) {
    els.sourceBadge.hidden = false;
    els.sourceBadge.textContent = isDebug ? '开发者调试源' : isMirror ? '国内镜像' : '官方服务器';
  }
}

/* ---------------- 包信息（v1.8.6 M1/M12） ---------------- */

function pkgKind(r) {
  if (!r) return null;
  if (r.mode === 'portable') return 'portable';
  if (pkgUseFull || r.fullOnly === true || !(Number(r.packSize) > 0)) return 'full';
  return 'delta';
}

function packageName(r) {
  return baseName(r.portablePath) || baseName(r.setupPath);
}

/**
 * 包信息随阶段重算：同一时刻只说一件事，不出现「正在下载完整安装包」与
 * 「不再下载完整安装包」并存（U1）。
 */
function renderPkgInfo(view, res) {
  const r = res || lastResult || null;
  if (!els.pkgInfo) return;
  const kind = pkgKind(r);
  if (!kind) {
    els.pkgInfo.textContent = '';
    return;
  }
  if (kind === 'portable') {
    const name = packageName(r);
    const size = r.portableSize != null ? formatSize(r.portableSize) : '';
    els.pkgInfo.textContent = `新版便携版文件：${name}${size ? '（' + size + '）' : ''}，校验通过并确认关闭后才替换当前 portable exe`;
    return;
  }
  if (kind === 'full') {
    const name = baseName(r.setupPath);
    const size = approxSize(r.fileSize);
    const tail = name ? '：' + name + (size ? '（' + size + '）' : '') : size ? '（' + size + '）' : '';
    if (view === VIEW.DOWNLOADING) els.pkgInfo.textContent = '已改用完整安装包，正在下载' + tail;
    else if (view === VIEW.STAGING) els.pkgInfo.textContent = '正在解包完整安装包' + tail;
    else if (view === VIEW.VERIFIED) els.pkgInfo.textContent = '完整安装包已下载并校验' + tail;
    else if (view === VIEW.FAILED || view === VIEW.INTERRUPTED) els.pkgInfo.textContent = '完整安装包' + tail;
    else els.pkgInfo.textContent = '安装包' + tail;
    return;
  }
  // 增量
  const packSize = approxSize(r.packSize);
  const changes = changesText(r.delta && r.delta.stats);
  if (view === VIEW.DOWNLOADING) {
    els.pkgInfo.textContent = '增量更新：正在下载变化部分' + (packSize ? '（' + packSize + '）' : '') + '，不再下载完整安装包';
  } else if (view === VIEW.STAGING) {
    els.pkgInfo.textContent = '正在准备增量文件' + (changes ? '（' + changes + '）' : '') + '，不会再下载完整安装包';
  } else if (view === VIEW.VERIFIED) {
    els.pkgInfo.textContent = '本次只' + (changes || '替换少量文件') + (packSize ? '（' + packSize + '）' : '') + '，不下载完整安装包';
  } else if (view === VIEW.FAILED || view === VIEW.INTERRUPTED) {
    els.pkgInfo.textContent = '增量更新' + (packSize ? '（' + packSize + '）' : '');
  } else {
    els.pkgInfo.textContent = '增量更新：只下载变化部分' + (packSize ? '（' + packSize + '）' : '') + '，不再下载完整安装包';
  }
}

/* ---------------- 失败文案（v1.8.6 M2 / v1.9.0 UX） ---------------- */

/**
 * v1.9.0（UX）：主进程的失败说明里带内部 reason 码（remote-timeout / remote-dns…），直接甩给用户等于没说。
 * 统一转人话；未知码原样保留在括号里，不丢定位信息。
 */
const REASON_HUMAN = {
  'remote-timeout': '连接超时',
  'remote-dns': '域名解析失败',
  'remote-refused': '连接被拒绝',
  'remote-aborted': '连接被中断',
  'remote-network': '网络不可达',
  'remote-http-404': '文件不存在',
  'remote-http-403': '访问被拒绝',
  'remote-http-5xx': '服务端错误',
  'remote-json': '响应格式异常',
};

function humanizeReasons(text) {
  return String(text == null ? '' : text).replace(/([A-Za-z0-9.\-]+)\((remote-[a-z0-9-]+)\)/gi, (all, host, code) => {
    const human = REASON_HUMAN[String(code).toLowerCase()];
    return host + '（' + (human || code) + '）';
  });
}

/**
 * 按 phase 分派：检查阶段的失败不能套「下载不完整」，
 * 增量阶段与安装阶段各有各的说法；有已下字节时明确「不会白下」。
 */
function downloadErrorText(res) {
  const r = res || {};
  const phase = String(r.phase || '');
  const got = Number(r.loadedBytes) > 0 ? Number(r.loadedBytes) : 0;

  if (phase === 'manifest' || phase === 'check') {
    return { status: '更新检查失败，尚未开始下载', note: '这次没有取到更新清单，还没有开始下载，重试只会重新检查一次。' };
  }
  if (phase === 'delta') {
    return {
      status: got ? '增量准备失败，已下 ' + formatSize(got) + '，可继续' : '增量准备失败，可改用完整安装包',
      note: '增量阶段失败不影响旧版运行；点【重试下载】会重新尝试，必要时自动改用完整安装包。',
    };
  }
  if (phase === 'install') {
    return { status: '安装没能启动，旧版继续运行', note: '安装包已保留，可用【打开安装包】手动完成安装。' };
  }
  if (!got) {
    return { status: '下载中断（未收到数据）', note: '这次一个字节都没收到，多半是网络或镜像不可达；点【重试下载】会重新开始。' };
  }
  return {
    status: '下载中断，已下 ' + formatSize(got) + '，可继续',
    note: '已下载 ' + formatSize(got) + '，点【' + FOOTER_TEXT.RESUME + '】会从断点继续，不会从头重下。',
  };
}

/* ---------------- 按钮区（v1.8.6 M16 / v1.8.7 M13） ---------------- */

/**
 * v1.8.7 M13：失败态按 phase 选唯一主按钮——
 *  - install 等不可重试 → 【立即更新】（apply 路径）
 *  - download 且已有已下字节 → 【继续下载】（retry，断点续传）
 *  - 其余（manifest / delta / download 无字节 / 无 phase）→ 【重试下载】（retry）
 */
function failedPrimary(res) {
  const r = res || {};
  const phase = String(r.phase || '');
  const got = Number(r.loadedBytes) > 0 ? Number(r.loadedBytes) : 0;
  if (phase === 'install') return { kind: 'update', text: FOOTER_TEXT.APPLY };
  if (phase === 'download' && got > 0) return { kind: 'retry', text: FOOTER_TEXT.RESUME };
  return { kind: 'retry', text: FOOTER_TEXT.RETRY };
}

/** 主按钮只有一个槽位（右下最右）：retryBtn 与 updateBtn 互斥显隐，类与文案一同切换 */
function setPrimaryButton(kind, text) {
  els.retryBtn.className = kind === 'retry' ? 'btn primary' : 'btn ghost';
  els.updateBtn.className = kind === 'update' ? 'btn primary' : 'btn ghost';
  els.retryBtn.hidden = kind !== 'retry';
  els.updateBtn.hidden = kind !== 'update';
  if (kind === 'retry') els.retryBtn.textContent = text;
  else if (kind === 'update') els.updateBtn.textContent = text;
}

/**
 * 右下按钮显隐与文案的唯一出口：无更新 / 检查失败 / 下载失败 / 升级未完成 → 【关闭】，
 * 下载中 / 准备文件 → 【后台继续，稍后再看】，就绪 → 【以后再说】，准备安装 → 全部隐藏。
 */
function renderFooter(view) {
  // 兜底入口只给「走不通」的路径：检查失败 / 下载失败 / 升级未完成
  if (view === VIEW.CHECK_FAILED || view === VIEW.FAILED || view === VIEW.INTERRUPTED) {
    els.openPageBtn.hidden = false;
  } else {
    els.openPageBtn.hidden = true;
  }

  if (els.copyLinkBtn) els.copyLinkBtn.hidden = view !== VIEW.FAILED;
  if (els.openInstallerBtn) els.openInstallerBtn.hidden = view !== VIEW.INTERRUPTED;

  // v1.8.7 M19：内容少的三个状态把主体垂直居中，收起整片空白
  if (els.body) {
    els.body.classList.toggle(
      'compact',
      view === VIEW.UP_TO_DATE || view === VIEW.CHECK_FAILED || view === VIEW.INTERRUPTED
    );
  }

  // v1.8.7 M13：失败态只给一个主按钮；其余状态主按钮沿用【立即更新】/【下载中…】/【立即升级】
  if (view === VIEW.FAILED) {
    const primary = failedPrimary(lastResult);
    setPrimaryButton(primary.kind, primary.text);
    els.updateBtn.disabled = false;
  } else {
    let text = '';
    if (view === VIEW.HAS_UPDATE) text = FOOTER_TEXT.APPLY;
    else if (view === VIEW.DOWNLOADING) text = '下载中…';
    else if (view === VIEW.VERIFIED) text = '立即升级';
    const showUpdate = view === VIEW.HAS_UPDATE || view === VIEW.DOWNLOADING || view === VIEW.VERIFIED;
    setPrimaryButton(showUpdate ? 'update' : 'none', text);
    els.updateBtn.disabled = view === VIEW.DOWNLOADING;
  }

  let laterText = '';
  if (view === VIEW.UP_TO_DATE || view === VIEW.CHECK_FAILED || view === VIEW.FAILED || view === VIEW.INTERRUPTED) {
    laterText = FOOTER_TEXT.CLOSE;
  } else if (view === VIEW.DOWNLOADING || view === VIEW.STAGING) {
    laterText = FOOTER_TEXT.BACKGROUND;
  } else if (view === VIEW.VERIFIED || view === VIEW.HAS_UPDATE) {
    laterText = FOOTER_TEXT.LATER;
  }
  els.laterBtn.hidden = !laterText;
  if (laterText) els.laterBtn.textContent = laterText;
}

function resetActions() {
  els.updateBox.hidden = true;
  els.retryBtn.hidden = true;
  if (els.copyLinkBtn) els.copyLinkBtn.hidden = true;
  if (els.openInstallerBtn) els.openInstallerBtn.hidden = true;
  hideProgress();
  hideError();
  setStatusNote('');
  setSkeleton(false);
}

/* ---------------- 结果态 ---------------- */

function renderResult(res) {
  resetActions();
  resetStageStatus();
  pkgUseFull = !!(res && res.ok && res.fullOnly === true);

  if (!res || !res.ok) {
    lastResult = res || null;
    viewMode = VIEW.CHECK_FAILED;
    btnIntent = BTN_INTENT.RETRY;
    setStageStatus('check-failed', '检查更新失败', 'error', { force: true });
    // v1.5.8：本地源与远程源的失败原因已拆细，直接展示主进程给到的具体说明
    // v1.9.0（UX）：内部 reason 码转人话（remote-timeout → 连接超时），别把英文码甩给用户
    showError(humanizeReasons((res && res.message) || '无法读取更新信息，请确认更新源地址或本地文件夹可用'));
    // v1.5.8 修订：检查失败时给一条能自己走通的路（打开发布页手动下载），不再让用户对着红字卡死
    renderFooter(VIEW.CHECK_FAILED);
    return;
  }

  lastResult = res;
  renderSourceMeta(res);

  if (!res.hasUpdate) {
    // v1.8.6 M18：只有一句「已是最新版本」分不清是刚查过还是缓存，补一行收尾信息
    viewMode = VIEW.UP_TO_DATE;
    btnIntent = BTN_INTENT.UPDATE;
    setStageStatus('up-to-date', '已是最新版本', 'up-to-date', { force: true });
    setStatusNote('刚刚完成检查 · 远端最新 v' + (res.latestVersion || res.currentVersion || ''));
    renderFooter(VIEW.UP_TO_DATE);
    return;
  }

  viewMode = VIEW.HAS_UPDATE;
  btnIntent = BTN_INTENT.UPDATE;
  els.updateBox.hidden = false;
  els.curVer.textContent = 'v' + res.currentVersion;
  els.latestVer.textContent = 'v' + res.latestVersion;
  // v1.5.8 纠偏（r83）：首屏显示简略更新内容（一句话），完整更新日志收在折叠区里
  els.updateSummary.textContent = res.summary || '修复若干问题并优化使用体验';
  els.changelog.textContent = res.changelog || '（无更新日志）';
  if (els.logDetails) els.logDetails.open = false;

  renderPkgInfo(VIEW.HAS_UPDATE, res);
  // v1.8.8（N7）：notifyOnMismatch 触发的提示改说「版本不一致」，不与「新版本」混词
  setStageStatus('has-update', res.mismatch ? '版本不一致，是否立即更新？' : '发现新版本，是否立即更新？', 'has-update', { force: true });
  renderFooter(VIEW.HAS_UPDATE);
}

/* ---------------- 下载 / 准备 / 就绪 / 失败 / 中断 ---------------- */

function enterDownloading(s) {
  setBusy(true);
  hideError();
  showProgress();
  viewMode = VIEW.DOWNLOADING;
  btnIntent = BTN_INTENT.UPDATE;
  if (s) renderProgress(s);
  renderPkgInfo(VIEW.DOWNLOADING, lastResult);
  // v1.8.6 N1：下载期间关窗不影响下载，右下按钮文案与这句保持一致
  setStageStatus('downloading', '正在后台下载安装包，可继续使用软件（未关闭程序）', 'has-update');
  setStatusNote('关闭本窗口不影响下载，可随时回来查看进度。');
  renderFooter(VIEW.DOWNLOADING);
}

function enterRetrying(s) {
  showProgress();
  viewMode = VIEW.DOWNLOADING;
  btnIntent = BTN_INTENT.UPDATE;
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
  renderPkgInfo(VIEW.DOWNLOADING, lastResult);
  setStageStatus('retry', `${reason}，正在从断点继续（第 ${nth}/${max} 次）…`, 'has-update');
  setStatusNote('关闭本窗口不影响下载，可随时回来查看进度。');
  renderFooter(VIEW.DOWNLOADING);
}

/** 增量准备阶段（拉清单 / 解包 / 打补丁）：没有可预期的百分比，用不确定进度（v1.8.6 M9） */
function enterStaging(status) {
  setBusy(true);
  hideError();
  showProgress();
  setIndeterminate(true);
  if (els.progressText) els.progressText.textContent = '正在替换文件，不会重新下载';
  viewMode = VIEW.STAGING;
  btnIntent = BTN_INTENT.UPDATE;

  const st = status || {};
  const files = Number(st.files) > 0 ? Number(st.files) : Number(st.writeFiles) > 0 ? Number(st.writeFiles) : 0;
  if (files > 0) {
    lastResult = Object.assign({}, lastResult || {}, {
      updateMode: 'delta',
      delta: Object.assign({}, (lastResult && lastResult.delta) || {}, {
        stats: Object.assign({}, (lastResult && lastResult.delta && lastResult.delta.stats) || {}, { writeFiles: files }),
      }),
    });
  }

  renderPkgInfo(VIEW.STAGING, lastResult);
  setStageStatus('staging', st.message || '正在准备增量文件（解包与替换）…', 'has-update');
  setStatusNote('这一步只处理已下载的变化部分，不会重新下载。');
  renderFooter(VIEW.STAGING);
}

function enterVerified(res, opts) {
  const r = Object.assign({}, lastResult || {}, res || {});
  lastResult = r;
  if (r.updateMode === 'delta') pkgUseFull = false;

  setBusy(false);
  hideProgress();
  viewMode = VIEW.VERIFIED;
  btnIntent = BTN_INTENT.COMMIT;
  resetStageStatus();

  const size = r.size ? formatSize(r.size) : '';
  const delta = r.updateMode === 'delta' ? r.delta || {} : null;
  const deferred = !!(opts && opts.deferred);

  if (delta) {
    // v1.6.6：把「这次到底改了什么」讲清楚——用户才敢点升级
    const what = changesText(delta.stats) || '少量文件';
    if (deferred) {
      setStageStatus('verified', '增量更新已就绪（' + what + '），点【立即升级】继续', 'has-update', { force: true });
    } else {
      setStageStatus('verified', '增量更新已就绪（' + what + '）', 'has-update', { force: true });
    }
    // v1.8.6 M6：这段说明不再写完就藏起来，用中性样式常显
    showInfo(
      '本次只下载了变化部分' + (size ? '（' + size + '）' : '') + '：' + what + '。\n' +
        '确认关闭桌面悬浮歌词后开始替换；歌词缓存、曲库配置与设置都不在替换范围内。\n' +
        '替换失败会自动恢复旧版，并改用完整安装包下载。'
    );
  } else {
    if (deferred) {
      setStageStatus('verified', '安装包已就绪，点【立即升级】继续', 'has-update', { force: true });
    } else {
      setStageStatus('verified', '校验通过，等待确认关闭程序升级', 'has-update', { force: true });
    }
    showInfo(
      '安装包已下载并完成大小与 SHA-256 校验' + (size ? '（' + size + '）' : '') +
        '。确认关闭桌面悬浮歌词后即可安装；歌词缓存与曲库配置不会丢失。'
    );
  }
  renderPkgInfo(VIEW.VERIFIED, r);
  renderFooter(VIEW.VERIFIED);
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
  // v1.9.0（F1）：安装目录含空格是「不许自动装」，不是助手没起来——文案必须说清原因与出路
  if (res && res.reason === 'install-dir-space') {
    enterInstallDirSpace(res);
    return;
  }
  if (isHelperFail(res && res.reason)) {
    enterInterrupted(res);
    return;
  }
  lastResult = Object.assign({}, lastResult || {}, res || {});
  setBusy(false);
  hideProgress();
  viewMode = VIEW.FAILED;
  btnIntent = BTN_INTENT.RETRY;

  // v1.8.6 M2：状态行与红框按 phase 同源生成，检查失败不再套用「下载不完整」
  const detail = downloadErrorText(res);
  setStageStatus('failed', detail.status, 'error', { force: true });
  renderPkgInfo(VIEW.FAILED, lastResult);
  const kept = res && res.keptPath ? '\n保留的临时包：' + baseName(res.keptPath) : '';
  const note = detail.note ? '\n' + detail.note : '';
  showError(((res && res.message) || '下载安装包失败，旧版继续运行') + note + kept);
  renderFooter(VIEW.FAILED);
}

/** 准备安装：这一阶段界面全锁，标题栏关闭也禁用，避免用户以为还能取消（v1.8.6 N2） */
function enterPreparing() {
  setBusy(true);
  hideProgress();
  viewMode = VIEW.PREPARING;
  btnIntent = BTN_INTENT.COMMIT;
  if (els.closeBtn) {
    els.closeBtn.disabled = true;
    els.closeBtn.title = '正在安装新版本，请勿关闭';
  }
  setStageStatus('preparing', '正在关闭程序并安装新版本…', 'preparing', { force: true });
  setStatusNote('安装开始后窗口会自动关闭，无需操作。');
  renderFooter(VIEW.PREPARING);
}

/**
 * v1.6.0：升级没能启动时的状态（助手未跑起来 / 被安全软件拦截 / 拉起即失败）。
 * 不静默、不假装成功：明确告知旧版仍在运行、安装包在哪、下一步怎么做。
 */
function enterInterrupted(res) {
  setBusy(false);
  hideProgress();
  els.updateBox.hidden = true;
  viewMode = VIEW.INTERRUPTED;
  btnIntent = BTN_INTENT.RETRY;
  setStageStatus('interrupted', '升级未完成，旧版继续运行', 'error', { force: true });
  if (els.openInstallerBtn) els.openInstallerBtn.hidden = false;
  renderFooter(VIEW.INTERRUPTED);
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

/**
 * v1.9.0（F1）：安装目录含空格——commitInstaller 直接拒绝自动安装（NSIS 的 /D= 不能带空格）。
 * 这里把真实原因讲清楚，并给出唯一可行出路：手动装到不含空格的目录。
 */
function enterInstallDirSpace(res) {
  setBusy(false);
  hideProgress();
  els.updateBox.hidden = true;
  viewMode = VIEW.INTERRUPTED;
  btnIntent = BTN_INTENT.RETRY;
  setStageStatus('interrupted', '安装目录含空格，无法自动升级', 'error', { force: true });
  renderFooter(VIEW.INTERRUPTED);
  showError(
    ((res && res.message) || '安装目录含空格，无法自动安装。') +
      '\n手动安装：点【打开安装包】把它复制到「下载」文件夹，双击后把安装目录改到不含空格的路径（例如 D:\\desktop-float-lyrics）。' +
      '\n旧版继续运行，数据不受影响。'
  );
}

/**
 * v1.9.0（F4）：上次退出时留下的半截安装包——开窗即提示，并保留【继续下载】入口（断点续传）。
 */
function enterResumePending(pend) {
  const loaded = Number(pend && pend.loaded) || 0;
  const total = Number(pend && pend.total) || 0;
  pkgUseFull = /installer/i.test(String((pend && pend.fileName) || ''));
  lastResult = Object.assign({}, lastResult || {}, {
    phase: 'download',
    loadedBytes: loaded,
    size: total,
  });
  setBusy(false);
  hideProgress();
  viewMode = VIEW.FAILED;
  btnIntent = BTN_INTENT.RETRY;
  resetStageStatus();
  setStageStatus('failed', '上次下载未完成，已下 ' + formatSize(loaded) + '，可继续', 'error', { force: true });
  renderPkgInfo(VIEW.FAILED, lastResult);
  showError(
    '上次下载在关闭程序时被打断：已下载 ' +
      formatSize(loaded) +
      (total ? ' / ' + formatSize(total) : '') +
      '。\n点【' + FOOTER_TEXT.RESUME + '】会从断点继续，不会从头重下。'
  );
  renderFooter(VIEW.FAILED);
}

/* ---------------- 首帧 / 检查 / 下载入口 ---------------- */

/** 首帧：不写死「正在检查更新…」，给空状态 + 骨架，等真实结果再落文案（v1.8.6 N10） */
function enterChecking() {
  viewMode = VIEW.CHECKING;
  btnIntent = BTN_INTENT.UPDATE;
  resetStageStatus();
  setBusy(true);
  setStatus('', '');
  setStatusNote('');
  hideError();
  hideProgress();
  setSkeleton(true);
  renderFooter(VIEW.CHECKING);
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
    setSkeleton(false);
    viewMode = VIEW.CHECK_FAILED;
    setStageStatus('check-failed', '更新接口不可用', 'error', { force: true });
    showError('更新接口未就绪，请重启程序后重试');
    renderFooter(VIEW.CHECK_FAILED);
    return;
  }
  resetActions();
  pkgUseFull = false;
  enterChecking();
  setStageStatus('checking', '正在检查更新…', 'has-update', { force: true });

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
      // 已经是最新：退回无更新态，不留一个「下载中」的空壳
      setBusy(false);
      hideProgress();
      viewMode = VIEW.UP_TO_DATE;
      setStageStatus('up-to-date', '当前已是最新版本', 'up-to-date', { force: true });
      renderFooter(VIEW.UP_TO_DATE);
    }
    return;
  }
  // 下载并校验通过：主进程已弹确认框，此处按用户选择落界面状态
  if (res.stage === 'preparing') enterPreparing();
  else if (res.stage === 'deferred') enterVerified(res, { deferred: true });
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
  // v1.9.0（F4）：上次退出留下的半截安装包优先——先给「上次下载未完成，已下 XX MB，可继续」
  if (st && st.ok && st.pending && st.pending.ok) {
    enterResumePending(st.pending);
    return st;
  }
  if (!st || !st.ok || st.state === 'idle') return null;
  if (st.result) lastResult = st.result;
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

/* ---------------- 事件绑定 ---------------- */

document.addEventListener('DOMContentLoaded', () => {
  els.closeBtn.addEventListener('click', dismiss);
  els.laterBtn.addEventListener('click', dismiss);
  els.recheckBtn.addEventListener('click', runCheck);
  els.updateBtn.addEventListener('click', () => {
    // v1.8.6 M7：按钮语义走 btnIntent，不再从按钮文字反推
    if (btnIntent === BTN_INTENT.COMMIT) onCommit();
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
        setStageStatus('resume', '发现上次未下完的安装包，从断点继续下载（已下部分不会作废）', 'has-update');
        return;
      }
      if (status.stage === 'retry') {
        enterRetrying(status);
        return;
      }
      // v1.8.6 M9：增量拉清单 / 解包 / 打补丁单独成阶段，界面给不确定进度
      if (status.stage === 'staging') {
        enterStaging(status);
        return;
      }
      if (status.stage === 'verified') {
        setStageStatus('verified', '正在校验文件大小与 SHA-256…', 'has-update');
        return;
      }
      // v1.6.6：增量不可用时静默切换全量——用户只需知道「正在下完整安装包」，不当作失败
      if (status.stage === 'fallback-full') {
        // v1.8.1：显示主进程按 reason 生成的具体原因，不再笼统说“不可用”
        // v1.8.6 M9 修复：此分支必须切回 DOWNLOADING 视图（否则视图停在 staging，
        // 主按钮不显示「下载中…」、进度条也停在不确定态）
        pkgUseFull = true;
        enterDownloading(null);
        setIndeterminate(false);
        if (els.progressFill) els.progressFill.style.width = '0%';
        els.progressText.textContent = '准备下载完整安装包…';
        renderPkgInfo(VIEW.DOWNLOADING, lastResult);
        setStageStatus('fallback-full', status.message || '增量更新不可用，正在下载完整安装包…', 'has-update', { force: true });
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
      }
    });
  }

  // 首帧空状态 + 骨架（v1.8.6 N10），结果回来再落文案
  enterChecking();
  loadSource();
  restoreState().then((st) => {
    // 正在下载或已有结果时不再重跑检查，避免覆盖当前状态
    if (!st) runCheck();
  });
});