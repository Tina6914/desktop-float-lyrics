'use strict';

/**
 * 阶段 2 流水线调度器
 *
 * 职责：
 * - SMTC 切歌 -> 曲库匹配 -> 确认弹窗
 * - spawn Python worker，负责 search / separate / transcribe / verify（全程后台，不阻塞 UI）
 * - 收到 ASR + 歌词后做字粒度对齐与句数校验
 * - 句数不一致时弹手动导入，提交后覆盖结果
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const importer = require('./importer');

// v2.1.0：识别逻辑整体更换为「歌词库驱动逐句回填」。
// 停用 aligner（字粒度对齐 / 句数一致性判定）与 lyrics-split（长句拆分，歌词库本身即短句）；
// 导入弹窗降级为用户主动功能入口，不再是失败兜底，故 STATE 不再有 NEED_IMPORT。
const STATE = {
  IDLE: 'idle',
  CONFIRM: 'confirm',
  RUNNING: 'running',
  // v1.1.3（r8）：识别结果已进 draft，等待用户确认是否覆盖已有缓存
  CONFIRM_SAVE: 'confirm-save',
  DONE: 'done',
  FAILED: 'failed',
};

const STAGE_TEXT = {
  source: '读取歌词库中',
  separate: '人声分离中',
  segment: '短句切分中',
  transcribe: '逐句识别中',
  compare: '逐句比对回填中',
  done: '识别完成',
};

// 裁定④：端到端 5 分钟上限；ASR 通道可降级（默认 off），不新增设置键（避开 DEFAULTS 断言）
const ASR_MODE = 'off';
const ASR_BUDGET_SECONDS = 240;
const FAIL_RESET_MS = 4000;
const SEARCH_ONLY_TIMEOUT_MS = 3 * 60 * 1000;
const FULL_TIMEOUT_MS = 5 * 60 * 1000;

/** v1.8.8（N8）：pipeline.log 单文件上限，超过即轮转为 pipeline.log.1（与 delta-diag 同款） */
const LOG_MAX_BYTES = 256 * 1024;

class PipelineManager {
  /**
   * @param {object} deps
   * @param {string} deps.userDataDir
   * @param {object} deps.settings SettingsStore
   * @param {object} deps.library LibraryIndex
   * @param {(payload:object)=>void} deps.onLyrics 歌词单元推送
   * @param {(state:object)=>void} deps.onStatus 状态推送
   * @param {(mode:string,data:object)=>void} deps.openPrompt 打开弹窗
   * @param {()=>void} deps.closePrompt 关闭弹窗
   */
  constructor(deps) {
    this.deps = deps;
    this.state = STATE.IDLE;
    this.message = '';
    this.stage = '';
    this.percent = 0;
    this.currentTrack = null;
    this.currentEntry = null;
    this.cacheTrack = null;
    this.lyricsCache = deps.lyricsCache || null;
    this.lastHandledKey = '';
    this.confirmAccepted = null;
    this.pendingImport = null;
    // v1.1.3（r8）：识别结果的内存草稿，仅在用户确认后才写入正式缓存
    this.pendingDraft = null;

    this.worker = null;
    this.workerReader = null;
    this.pendingRequestId = null;
    this.requestSeq = 1;
    this.hardTimeout = null;
    this.failResetTimer = null;
    // 阶段 3-3：提示去重表（同文案在窗口期内不重复弹），避免刷屏
    this._noticeLog = new Map();

    this.cacheDir = path.join(deps.userDataDir, 'cache');
    this.modelDir = path.join(deps.userDataDir, 'models');
    this.logDir = path.join(deps.userDataDir, 'logs');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    fs.mkdirSync(this.modelDir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    this.logPath = path.join(this.logDir, 'pipeline.log');
  }

  /* ---------------- 日志 ---------------- */

  log(level, message) {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`;
    // 仅错误 / 告警输出到控制台，info/debug 只写日志文件，避免运行时调试噪声
    if (level === 'error') console.error('[pipeline]', message);
    else if (level === 'warn') console.warn('[pipeline]', message);
try {
      // v1.8.8（N8）：与 delta-diag 同款轮转——超上限就把当前日志备份成 pipeline.log.1，再写新行
      try {
        const st = fs.statSync(this.logPath);
        if (st.size > LOG_MAX_BYTES) {
          fs.rmSync(this.logPath + '.1', { force: true });
          fs.renameSync(this.logPath, this.logPath + '.1');
        }
      } catch (_) {
        /* 文件还不存在：直接追加即可 */
      }
      fs.appendFileSync(this.logPath, line + '\n', 'utf8');
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * 阶段 3-3：统一的用户提示出口（缓存异常 / 保存失败 / 权限不足）
   * - 同一 kind+text 在 dedupeMs 窗口内只提示一次，避免刷屏、重复弹窗
   * - 通过 deps.onNotice 交给主进程展示（悬浮窗内轻量提示条）
   */
  _notice(kind, text, dedupeMs = 10000) {
    const now = Date.now();
    const dedupeKey = `${kind}|${text}`;
    const last = this._noticeLog.get(dedupeKey) || 0;
    if (now - last < dedupeMs) return false;
    this._noticeLog.set(dedupeKey, now);
    if (this._noticeLog.size > 50) {
      for (const [k, ts] of this._noticeLog) {
        if (now - ts >= dedupeMs) this._noticeLog.delete(k);
      }
    }
    try {
      if (typeof this.deps.onNotice === 'function') this.deps.onNotice({ kind, text });
    } catch (_) {
      /* ignore */
    }
    return true;
  }

  /* ---------------- 对外状态 ---------------- */

  snapshot() {
    return {
      state: this.state,
      stage: this.stage,
      stageText: STAGE_TEXT[this.stage] || '',
      message: this.message,
      percent: Number(this.percent.toFixed ? this.percent.toFixed(3) : this.percent),
      track: this.currentTrack,
      enabled: !!this.deps.settings.get('autoPipeline'),
      busy: this.isBusy(),
    };
  }

  /** 任务是否占用中（运行 / 等待确认 / 等待覆盖确认） */
  isBusy() {
    return (
      this.state === STATE.RUNNING ||
      this.state === STATE.CONFIRM ||
      this.state === STATE.CONFIRM_SAVE
    );
  }

  _setState(next, message, extra = {}) {
    this.state = next;
    this.message = message || '';
    if (extra.stage !== undefined) this.stage = extra.stage;
    if (extra.percent !== undefined) this.percent = extra.percent;
    this.deps.onStatus(this.snapshot());
  }

  /* ---------------- 触发 ---------------- */

  /**
   * 终止当前未完成任务，清空旧状态与旧歌词
   */
  abortCurrent(reason) {
    clearTimeout(this.failResetTimer);
    this.failResetTimer = null;
    const hadWork = this.isBusy() || this.pendingRequestId !== null || this.worker !== null;
    this._clearRunTimers();
    this.pendingImport = null;
    // v1.1.3（r8）：切歌 / 重新识别时丢弃未确认的 draft，正式缓存不受影响
    this.pendingDraft = null;
    this.currentEntry = null;
    this.currentOutDir = null;
    this.currentTrack = null;
    this.cacheTrack = null;
    this.currentLyrics = null;
    this.lastPayload = null;
    this.lastAligned = null;
    if (this.worker) {
      try {
        this.worker.kill();
      } catch (_) {
        /* ignore */
      }
      this.worker = null;
      this.workerReader = null;
    }
    if (hadWork) this.log('info', `已终止上一任务：${reason}`);
    this._setState(STATE.IDLE, '');
    try {
      this.deps.closePrompt();
    } catch (_) {
      /* ignore */
    }
    this._pushLyrics(null);
  }

  /** 当前悬浮窗是否正在展示可用歌词（units 非空） */
  _hasShownLyrics() {
    const lyrics = this.currentLyrics;
    return !!(lyrics && Array.isArray(lyrics.units) && lyrics.units.length > 0);
  }

  /**
   * SMTC 切歌时调用
   * @param {{title:string, artist:string, durationMs?:number, key:string}} track
   */
  handleTrack(track) {
    if (!track || !track.title) return;
    // v1.1.3（r10）：同 key 仅在「当前已在显示歌词」时才跳过。从 B 站等其他媒体来源切回时
    // 主进程已清空歌词，此时必须重新走本地缓存加载，否则缓存歌词不再显示。
    if (track.key && track.key === this.lastHandledKey && this._hasShownLyrics()) return;

    this.abortCurrent('切歌');

    // 阶段 3-2：先按「歌名|歌手」精准查本地缓存，命中则跳过搜索/分离/ASR 整条流水线
    const cached = this._loadLyricsCache(track);
    if (cached) {
      this.lastHandledKey = track.key || '';
      this._applyCachedLyrics(track, cached);
      return;
    }

    if (!this.deps.settings.get('autoPipeline')) return;

    const { best } = this.deps.library.match({ title: track.title, artist: track.artist });
    if (!best) {
      this.log('info', `曲库未命中：${track.title} - ${track.artist || '未知歌手'}`);
      return;
    }
    if (best.score < 0.55) {
      this.log('info', `曲库匹配分数过低（${best.score}），忽略：${best.fileName}`);
      return;
    }

    this.lastHandledKey = track.key || '';
    this.requestConfirm({
      title: best.title || track.title,
      artist: best.artist || track.artist || '',
      durationMs: track.durationMs || 0,
      audioPath: best.filePath,
      matchScore: best.score,
      cacheTrack: { title: track.title, artist: track.artist || '' },
    });
  }

  /**
   * 阶段 3-2：读取当前歌曲的缓存
   * 命中返回结果；未命中 / 文件损坏 / 主键不一致一律返回 null，由调用方回退正常识别
   */
  _loadLyricsCache(track) {
    if (!this.lyricsCache || typeof this.lyricsCache.load !== 'function') return null;
    let result = null;
    try {
      result = this.lyricsCache.load(track);
    } catch (err) {
      this.log('warn', `歌词缓存读取异常，按未命中回退正常识别：${err && err.message ? err.message : String(err)}`);
      this._notice('cache-error', '本地缓存异常，重新识别');
      return null;
    }
    if (result && result.ok) return result;

    const label = `${track.title} - ${track.artist || '未知歌手'}`;
    const reason = result ? result.reason : 'unknown';
    const detail = result && result.message ? `：${result.message}` : '';
    if (reason === 'miss') {
      this.log('info', `歌词缓存未命中：${label}`);
    } else if (reason === 'no-key') {
      // 缺少歌名：静默回退，不打扰用户
    } else if (reason === 'read-error' && result && result.ioKind === 'permission') {
      this.log('warn', `歌词缓存读取失败（权限不足${detail}），回退正常识别：${label}`);
      this._notice('cache-permission', '本地缓存读取权限不足，重新识别');
    } else {
      // 阶段 3-3：损坏 / 空文件 / 关键字段缺失 / 版本不符 / 主键不一致等统一友好提示
      this.log('warn', `歌词缓存不可用（${reason}${detail}），回退正常识别：${label}`);
      this._notice('cache-error', '本地缓存异常，重新识别');
    }
    return null;
  }

  /**
   * 阶段 4-2：静默读取当前歌曲已有的歌词单元（供导入弹窗「从本地缓存载入预览列表」）
   * 与 _loadLyricsCache 不同：未命中 / 损坏 / 读取异常一律静默返回 null，不写日志、不弹提示，
   * 交由导入弹窗回退到 ASR 初始行，避免在手动重新识别场景重复打扰用户。
   */
  _peekLyricsCacheUnits(track) {
    if (!this.lyricsCache || typeof this.lyricsCache.load !== 'function') return null;
    if (!track || !track.title) return null;
    try {
      const result = this.lyricsCache.load(track);
      if (result && result.ok && result.lyrics && Array.isArray(result.lyrics.units) && result.lyrics.units.length) {
        return result.lyrics.units;
      }
    } catch (_) {
      /* 静默：读取失败按无缓存处理 */
    }
    return null;
  }

  /**
   * 阶段 4：准备「缓存歌词编辑」窗口数据（悬浮窗【修改】按钮入口）
   * - 仅当当前歌曲存在有效本地缓存时返回数据；否则 { ok:false }（不打扰识别 / 正常流程）
   * - 不改变流水线状态：缓存编辑窗口与识别 / 导入流程互不影响
   * - 返回已缓存歌词单元（units），交由主进程打开独立单栏编辑窗口渲染
   */
  prepareCacheEdit(track) {
    if (this.isBusy()) {
      this.log('warn', `打开缓存编辑被忽略：当前任务进行中（${this.state}）`);
      return { ok: false, reason: 'busy' };
    }
    if (!track || !track.title) {
      this.log('warn', '打开缓存编辑失败：当前没有播放中的曲目');
      return { ok: false, reason: 'no-track' };
    }
    const units = this._peekLyricsCacheUnits(track);
    if (!units || !units.length) {
      this.log('info', `打开缓存编辑跳过：未找到 ${track.title} 的本地缓存`);
      return { ok: false, reason: 'no-cache' };
    }
    // 记录当前曲目，提交缓存编辑时按同一「歌名|歌手」主键写回
    this.currentTrack = { title: track.title, artist: track.artist || '', durationMs: track.durationMs || 0 };
    this.cacheTrack = { title: track.title, artist: track.artist || '' };
    this.log('info', `打开缓存编辑：${track.title} - ${track.artist || '未知歌手'}，${units.length} 组`);
    return { ok: true, title: track.title, artist: track.artist || '', units };
  }

  /**
   * 阶段 4：提交缓存编辑窗口的全部改动（修改 / 删除 / 新增）
   * - 复用 importer 解析校验标准文本（时间解析、格式校验与手动导入同一套），不重复开发解析逻辑
   * - 复用 _saveLyricsCache 写入缓存 + _pushLyrics 刷新悬浮窗显示
   */
  saveCacheEdit(text) {
    const parsed = importer.parseImportText(String(text || ''));
    if (!parsed.ok) {
      this.log('warn', `缓存编辑提交解析失败：${JSON.stringify(parsed.errors)}`);
      return { ok: false, message: parsed.errors.map((e) => `第 ${e.line} 行：${e.message}`).join('；'), errors: parsed.errors };
    }
    // v2.1.0：不再做长句拆分（歌词库本身即短句），导入/编辑格式保持向后兼容
    const units = importer.groupsToUnits(parsed.groups);
    const mainCount = units.filter((u) => u.mainTrack != null).length;
    const totalSubs = units.reduce((acc, u) => acc + (Array.isArray(u.subTracks) ? u.subTracks.length : 0), 0);
    const lyrics = {
      units,
      source: 'manual',
      similarity: null,
      stats: null,
      removedLines: [],
      mode: 'manual',
      groups: parsed.groups.length,
    };
    this.log('info', `缓存编辑提交：${units.length} 组（主音轨 ${mainCount}，副音轨 ${totalSubs}）`);
    this._saveLyricsCache(lyrics, '缓存编辑提交');
    this._pushLyrics(lyrics);
    return { ok: true, unitCount: units.length };
  }

  /** 命中缓存：直接驱动悬浮窗渲染，不启动 worker、不做搜索/分离/ASR */
  _applyCachedLyrics(track, result) {
    const lyrics = result.lyrics;
    this.currentTrack = { title: track.title, artist: track.artist || '', durationMs: track.durationMs || 0 };
    // 手动识别重跑后仍用播放中的原始歌名/歌手覆盖同一主键
    this.cacheTrack = { title: track.title, artist: track.artist || '' };
    this.currentEntry = null;
    this.currentOutDir = null;
    this._setState(STATE.DONE, `已加载本地缓存：${lyrics.units.length} 句`, { stage: 'done', percent: 1 });
    this.log(
      'info',
      `歌词缓存命中：${track.title} - ${track.artist || '未知歌手'}，${lyrics.units.length} 句，` +
        `来源=${lyrics.source || 'cache'}，模式=${lyrics.mode || 'unknown'} -> ${result.filePath}`
    );
    this._pushLyrics(lyrics);
  }

  /** 手动触发（托盘/悬浮窗按钮），忽略自动开关，同样先弹确认 */
  triggerManual(track) {
    if (this.isBusy()) {
      this.log('warn', `手动触发被忽略：当前任务进行中（${this.state}）`);
      return false;
    }
    if (!track || !track.title) {
      this.log('warn', '手动触发失败：当前没有播放中的曲目');
      return false;
    }
    this.abortCurrent('手动重新识别');
    const { best, candidates } = this.deps.library.match({ title: track.title, artist: track.artist });
    if (!best) {
      this.log('warn', `手动触发：曲库未命中 ${track.title} - ${track.artist}`);
      if (candidates.length) this.log('info', `最接近项：${candidates[0].fileName}（${candidates[0].score}）`);
      return false;
    }
    this.lastHandledKey = track.key || '';
    this.requestConfirm({
      title: best.title || track.title,
      artist: best.artist || track.artist || '',
      durationMs: track.durationMs || 0,
      audioPath: best.filePath,
      matchScore: best.score,
      cacheTrack: { title: track.title, artist: track.artist || '' },
    });
    return true;
  }

  /** 仅开发构建（未打包）为 true；正式包内所有调试环境变量失效 */
  _devOnly() {
    try {
      return !!(this.deps && this.deps.app && this.deps.app.isPackaged === false);
    } catch (_) {
      return false;
    }
  }

  requestConfirm(entry) {
    this.currentTrack = { title: entry.title, artist: entry.artist, durationMs: entry.durationMs };
    this.currentEntry = entry;
    // 缓存主键取播放中的原始歌名与歌手，歌手为空时只保留歌名
    this.cacheTrack = entry.cacheTrack
      ? { title: entry.cacheTrack.title, artist: entry.cacheTrack.artist }
      : { title: entry.title, artist: entry.artist };

    if (this._devOnly() && process.env.PIPELINE_AUTO_CONFIRM === '1') {
      this.log('info', `PIPELINE_AUTO_CONFIRM=1，自动确认：${entry.title}`);
      const autoMode = process.env.PIPELINE_AUTO_MODE === 'lyrics-only' ? 'lyrics-only' : 'full';
      this._run(entry, autoMode);
      return;
    }

    this._setState(STATE.CONFIRM, `是否为本曲生成对齐歌词？（${entry.title}）`, { stage: '', percent: 0 });
    this.log('info', `弹出确认：${entry.title} - ${entry.artist} -> ${entry.audioPath}（匹配分 ${entry.matchScore}）`);
    this.deps.openPrompt('confirm', {
      title: entry.title,
      artist: entry.artist,
      audioPath: entry.audioPath,
      durationMs: entry.durationMs,
      matchScore: entry.matchScore,
    });
  }

  /**
   * 处理确认弹窗的三个选项：no / lyrics-only / full
   */
  confirmAnswer(answer) {
    // v1.1.3（r8）：覆盖确认弹窗只接受 overwrite / keep，其它答复（含 false）一律保留原缓存
    if (this.state === STATE.CONFIRM_SAVE) {
      this.resolveDraft(answer === 'overwrite' ? 'overwrite' : 'keep');
      return;
    }
    if (this.state !== STATE.CONFIRM || !this.currentEntry) return;

    const mode = answer === true ? 'full' : answer === 'lyrics-only' ? 'lyrics-only' : answer === 'full' ? 'full' : 'no';
    const entry = this.currentEntry;
    this.currentEntry = null;

    if (mode === 'no') {
      this.log('info', `用户选择「否」，跳过：${entry.title}`);
      this._setState(STATE.IDLE, '', { stage: '', percent: 0 });
      this.deps.closePrompt();
      return;
    }

    if (mode === 'lyrics-only') {
      this.log('info', `用户选择「仅获取歌词」，跳过分离/ASR/对齐：${entry.title}`);
      this._setState(STATE.RUNNING, '仅获取歌词：搜索中…', { stage: 'source', percent: 0.02 });
      this.deps.closePrompt();
      this._run(entry, 'lyrics-only');
      return;
    }

    // 先切状态再关闭弹窗，避免 closed 回调把状态误判为「否」
    this.log('info', `用户选择「是」，开始处理：${entry.title}`);
    this._setState(STATE.RUNNING, '准备启动流水线…', { stage: 'source', percent: 0.02 });
    this.deps.closePrompt();
    this._run(entry, 'full');
  }

  /* ---------------- Worker ---------------- */

  _pythonBin() {
    return this.deps.settings.get('pythonPath') || process.env.PYTHON || 'python';
  }

  _workerScript() {
    if (this.deps.app.isPackaged) {
      return path.join(process.resourcesPath, 'scripts', 'pipeline', 'worker.py');
    }
    return path.join(this.deps.appRoot, 'scripts', 'pipeline', 'worker.py');
  }

  _ensureWorker() {
    if (this.worker && !this.worker.killed) return true;
    const script = this._workerScript();
    if (!fs.existsSync(script)) {
      this.log('error', `找不到 worker 脚本：${script}`);
      return false;
    }
    const env = Object.assign({}, process.env, {
      HF_HOME: path.join(this.modelDir, 'huggingface'),
      TORCH_HOME: path.join(this.modelDir, 'torch'),
      HF_ENDPOINT: 'https://hf-mirror.com',
      HF_HUB_DISABLE_XET: '1',
      HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    });
    const proc = spawn(this._pythonBin(), ['-u', script], {
      windowsHide: true,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.worker = proc;
    this.log('info', `worker 已启动：pid=${proc.pid} script=${script}`);
    proc.on('spawn', () => this.log('info', `worker spawn 事件，pid=${proc.pid}`));
    proc.stdin.on('error', (err) => this.log('error', `worker stdin 异常：${err.message}`));
    this.workerReader = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.workerReader.on('line', (line) => this._onWorkerLine(line));
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.log('debug', text.split('\n').slice(-3).join(' | '));
    });
    proc.on('error', (err) => this.log('error', `worker 启动失败：${err.message}`));
    proc.on('exit', (code) => {
      this.log('warn', `worker 退出 code=${code}`);
      const wasCurrent = this.worker === proc;
      if (wasCurrent) this.worker = null;
      // 仅当前 worker 异常退出才判定任务失败；切歌时被终止的旧 worker 不得影响新任务
      if (wasCurrent && this.pendingRequestId !== null) {
        this._failRun(`worker 异常退出（code=${code}）`);
      }
    });
    // 等待到模型加载等长任务，不设短超时
    return true;
  }

  _onWorkerLine(line) {
    const text = (line || '').trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (_) {
      this.log('debug', `worker 非 JSON 输出：${text.slice(0, 200)}`);
      return;
    }
    if (msg.id !== undefined && this.pendingRequestId !== null && msg.id !== this.pendingRequestId) return;

    if (msg.type === 'stage') {
      const stage = msg.stage || '';
      this._setState(STATE.RUNNING, msg.message || STAGE_TEXT[stage] || '处理中', { stage, percent: msg.percent ?? this.percent });
      return;
    }
    if (msg.type === 'log') {
      this.log(msg.level || 'info', msg.message || '');
      return;
    }
    if (msg.type === 'result') {
      this._finishRun(msg.payload);
      return;
    }
    if (msg.type === 'error') {
      this._failRun(msg.message || 'worker 返回错误');
    }
  }

  _run(entry, mode = 'full') {
    this.currentEntry = entry;
    this.currentTrack = { title: entry.title, artist: entry.artist, durationMs: entry.durationMs };
    this._setState(STATE.RUNNING, '启动后台流水线…', { stage: 'source', percent: 0.02 });

    if (!this._ensureWorker()) {
      this._failRun('Python worker 不可用，请检查 Python 与依赖安装');
      return;
    }

    const reqId = this.requestSeq++;
    this.pendingRequestId = reqId;
    const hash = crypto.createHash('sha1').update(`${entry.audioPath}|${entry.title}|${entry.artist}`).digest('hex').slice(0, 16);
    const outDir = path.join(this.cacheDir, hash);
    fs.mkdirSync(outDir, { recursive: true });
    this.currentOutDir = outDir;

    const request = {
      id: reqId,
      cmd: 'run',
      mode: mode === 'lyrics-only' ? 'search-only' : 'full',
      audioPath: entry.audioPath,
      title: entry.title,
      artist: entry.artist,
      durationMs: entry.durationMs || 0,
      outDir,
      cacheDir: this.modelDir,
      model: this.deps.settings.get('whisperModel') || 'medium',
      separate: this.deps.settings.get('separateVocals') !== false,
      // v2.1.0：相似度阈值准入取消；ASR 降级为可选通道（裁定④），默认 off
      asrMode: ASR_MODE,
      asrBudgetSeconds: ASR_BUDGET_SECONDS,
      dbDir: '', // 空值时 lyrics-source.py 用随包默认歌词库目录
    };

    this.log('info', `启动流水线 #${reqId}：${entry.title} - ${entry.artist}，模式=${request.mode}，模型=${request.model}，分离=${request.separate}`);
    try {
      this.worker.stdin.write(JSON.stringify(request) + '\n', 'utf8');
      this.log('info', `请求已写入 worker（#${reqId}）`);
    } catch (err) {
      this._failRun(`写入 worker 失败：${err.message}`);
      return;
    }

    const timeoutMs = request.mode === 'search-only' ? SEARCH_ONLY_TIMEOUT_MS : FULL_TIMEOUT_MS;
    clearTimeout(this.hardTimeout);
    this.hardTimeout = setTimeout(() => {
      const minutes = Math.round(timeoutMs / 60000);
      this.log('error', `流水线超时（${minutes} 分钟），终止 worker`);
      this._killWorker();
      this._failRun(`流水线超时（${minutes} 分钟）`);
    }, timeoutMs);
  }

  _killWorker() {
    if (this.worker) {
      try {
        this.worker.kill();
      } catch (_) {
        /* ignore */
      }
      this.worker = null;
    }
  }

  _clearRunTimers() {
    clearTimeout(this.hardTimeout);
    this.hardTimeout = null;
    this.pendingRequestId = null;
  }

  _failRun(message) {
    this._clearRunTimers();
    this.log('error', `流水线失败：${message}`);
    this._setState(STATE.FAILED, message, { stage: '', percent: 0 });
    clearTimeout(this.failResetTimer);
    this.failResetTimer = setTimeout(() => {
      this.failResetTimer = null;
      if (this.state === STATE.FAILED) this._setState(STATE.IDLE, '');
    }, FAIL_RESET_MS);
  }

  _finishRun(payload) {
    this._clearRunTimers();
    clearTimeout(this.failResetTimer);
    this.failResetTimer = null;
    try {
      this._saveResult(payload);
      if (payload && payload.searchOnly) {
        this._applySearchOnly(payload);
        return;
      }
      this._applyPayload(payload);
    } catch (err) {
      this.log('error', `结果处理失败：${err.message}`);
      this._failRun(err.message);
    }
  }

  _saveResult(payload) {
    if (!this.currentOutDir) return;
    const file = path.join(this.currentOutDir, 'result.json');
    fs.writeFileSync(file, JSON.stringify({ savedAt: new Date().toISOString(), payload }, null, 2), 'utf8');
    this.log('info', `结果已保存：${file}`);
  }

  /**
   * v2.1.0：直接消费 worker 的 finalUnits（歌词库逐句回填结果）。
   * 已废弃：字粒度对齐 aligner.align、sentencesSame 句数一致性判定、ASR 兜底 / 失败时手动导入。
   * 保留：r8 的 draft + 覆盖确认（已有缓存时不自动覆盖）、缓存写入与悬浮窗推送。
   */
  _applyPayload(payload) {
    const units = Array.isArray(payload.finalUnits) ? payload.finalUnits : [];
    const source = payload.source || {};
    const stats = payload.stats || {};
    const diagnostics = payload.diagnostics || [];
    if (!units.length) {
      this.log('error', '歌词库驱动识别未产出 finalUnits');
      this._failRun('未产出歌词单元');
      return;
    }

    this.log('info', `歌词库来源=${source.source || 'none'}，${units.length} 句；剔除 ${(source.removedLines || []).length} 行；校验 ${JSON.stringify(source.checks || {})}`);
    this.log('info', `逐句比对：字面一致 ${stats.literalEqual ?? 0}，回填 ${stats.replaced ?? 0}；` +
      `VAD 段 ${(payload.vadSegments || []).length}，对齐 ${(payload.align || {}).mode || 'none'}；` +
      `ASR 模式=${(payload.asr || {}).mode || 'off'}，降级=${(payload.asr || {}).degraded === true}`);
    for (const d of diagnostics) {
      this.log('debug', `compare i=${d.i} replaced=${d.replaced} charDist=${d.charDist} asr=${d.asr}`);
    }

    this.lastPayload = payload;
    const lyrics = {
      units,
      source: source.source || 'lyrics-db',
      similarity: null,
      stats,
      removedLines: source.removedLines || [],
      mode: 'auto',
      // 逐句比对诊断随结果走，供预览页展示「歌词句 / 识别句 / 是否回填 / 时间轴」
      compare: { diagnostics, align: payload.align || {}, asrMode: (payload.asr || {}).mode || 'off' },
    };
    const track = this.cacheTrack || this.currentTrack || {};
    const existingUnits = this._peekLyricsCacheUnits(track);

    // v1.1.3（r8）：该曲尚无本地缓存时不打断，直接落库
    if (!existingUnits || !existingUnits.length) {
      this.log('info', `逐句回填完成：${units.length} 个歌词单元`);
      this._setState(STATE.DONE, `识别完成：${units.length} 句`, { stage: 'done', percent: 1 });
      this._saveLyricsCache(lyrics, '歌词库逐句回填');
      this._pushLyrics(lyrics);
      return;
    }

    // 已有缓存：结果只进 draft 内存预览，用户确认后才覆盖正式缓存
    this.pendingDraft = {
      lyrics,
      track: { title: track.title || '', artist: track.artist || '' },
      previousUnits: existingUnits,
    };
    this.log('info', `${track.title || '未知歌曲'} 已有 ${existingUnits.length} 句缓存，进入待确认（未写入）`);
    this._setState(STATE.CONFIRM_SAVE, `识别完成，是否覆盖已有 ${existingUnits.length} 句缓存？`, {
      stage: 'done', percent: 1,
    });
    this._pushLyrics(lyrics);
    this.deps.openPrompt('confirm', {
      confirmKind: 'save-overwrite',
      title: track.title || '',
      artist: track.artist || '',
      cachedCount: existingUnits.length,
      newCount: units.length,
      source: source.source || '',
      compareRows: units.map((u, i) => ({
        index: i,
        ref: u.text,
        asr: (diagnostics[i] || {}).asr || '',
        replaced: (diagnostics[i] || {}).replaced !== false,
        startMs: u.startMs,
        endMs: u.endMs,
      })),
    });
  }

  /**
   * v2.1.0「仅获取歌词」：直接消费 worker 的 finalUnits（新歌词库 + 近似时间轴），
   * 跳过音频侧；不再走 aligner / lyrics-split，且不做缓存写入（与原语义一致）。
   */
  _applySearchOnly(payload) {
    const source = payload.source || {};
    const units = Array.isArray(payload.finalUnits) ? payload.finalUnits : [];
    if (!units.length) {
      this.log('error', '仅获取歌词：歌词库未产出可用短句');
      this._failRun('未获取到可用歌词');
      return;
    }

    this.log('info', `仅获取歌词完成：${units.length} 句，来源=${source.source || 'none'}，` +
      `剔除 ${(source.removedLines || []).length} 行（近似时间轴，未做音频侧切分）`);
    this._setState(STATE.DONE, `已获取歌词（未对齐）：${units.length} 句`, { stage: 'done', percent: 1 });
    this._pushLyrics({
      units,
      source: source.source || 'none',
      similarity: null,
      stats: payload.stats || null,
      removedLines: source.removedLines || [],
      mode: 'lyrics-only',
      approximate: true,
    });
  }

  _pushLyrics(lyrics) {
    this.currentLyrics = lyrics;
    this.deps.onLyrics(lyrics);
  }

  /**
   * 阶段 3-1：把当前采用的歌词写入本地缓存（同一主键覆盖旧数据）
   * 触发场景：手动导入提交 / ASR 自动采用；本批次不做播放时自动读取
   */
  _saveLyricsCache(lyrics, trigger) {
    if (!this.lyricsCache) return;
    const track = this.cacheTrack || this.currentTrack;
    if (!track || !track.title) {
      this.log('warn', `歌词缓存未写入（${trigger}）：缺少当前曲目信息`);
      return;
    }
    let result;
    try {
      result = this.lyricsCache.save(track, lyrics);
    } catch (err) {
      this.log('warn', `歌词缓存写入异常（${trigger}）：${err && err.message ? err.message : String(err)}`);
      this._notice('cache-save-fail', '本地缓存保存失败，已保留原缓存');
      return;
    }
    if (result && result.ok) {
      if (result.skipped) {
        this.log(
          'info',
          `歌词缓存内容未变化，跳过重复写入（${trigger}）：${track.title} - ${track.artist || '未知歌手'}`
        );
      } else {
        this.log(
          'info',
          `歌词缓存已写入（${trigger}）：${track.title} - ${track.artist || '未知歌手'}，${result.unitCount} 个单元 -> ${result.filePath}`
        );
      }
      return;
    }

    // 阶段 3-3：写入失败按类型给出区分提示；原子写保证旧缓存不被破坏
    const reason = result ? result.reason : 'unknown';
    const detail = result && result.message ? result.message : '';
    if (reason === 'permission') {
      this.log('warn', `歌词缓存未写入（${trigger}）：权限不足 ${detail}`);
      this._notice('cache-permission', '本地缓存保存失败：权限不足');
    } else if (reason === 'space') {
      this.log('warn', `歌词缓存未写入（${trigger}）：磁盘空间不足 ${detail}`);
      this._notice('cache-save-fail', '本地缓存保存失败：磁盘空间不足');
    } else if (reason === 'busy') {
      this.log('warn', `歌词缓存未写入（${trigger}）：文件被占用 ${detail}`);
      this._notice('cache-save-fail', '本地缓存保存失败：文件被占用');
    } else if (reason === 'no-key' || reason === 'empty-lyrics') {
      this.log('warn', `歌词缓存未写入（${trigger}）：${detail}`);
    } else {
      this.log('warn', `歌词缓存未写入（${trigger}）：${detail}`);
      this._notice('cache-save-fail', '本地缓存保存失败，已保留原缓存');
    }
  }

  getLyrics() {
    return this.currentLyrics || null;
  }

  /* ---------------- 手动导入 ---------------- */

  submitImport(text) {
    // v2.1.0：导入降级为用户主动功能入口（不再是失败兜底），只禁止在运行/确认态提交
    if (this.state === STATE.RUNNING || this.state === STATE.CONFIRM) {
      return { ok: false, message: '当前流水线忙，请稍后再导入' };
    }
    const parsed = importer.parseImportText(text);
    if (!parsed.ok) {
      this.log('warn', `导入解析失败：${JSON.stringify(parsed.errors)}`);
      return { ok: false, message: parsed.errors.map((e) => `第 ${e.line} 行：${e.message}`).join('；'), errors: parsed.errors };
    }

    // v2.1.0：不再做长句拆分，导入标准格式保持向后兼容
    const units = importer.groupsToUnits(parsed.groups);
    const mainCount = units.filter((u) => u.mainTrack != null).length;
    const totalSubs = units.reduce((acc, u) => acc + (Array.isArray(u.subTracks) ? u.subTracks.length : 0), 0);
    this.log('info', `手动导入成功：${units.length} 组（主音轨 ${mainCount}，副音轨 ${totalSubs}）`);
    this.pendingImport = null;

    this._setState(STATE.IDLE, '');
    const lyrics = {
      units,
      source: 'manual',
      similarity: null,
      stats: null,
      removedLines: [],
      mode: 'manual',
      groups: parsed.groups.length,
    };
    this._saveLyricsCache(lyrics, '手动导入提交');
    this._pushLyrics(lyrics);
    this.deps.closePrompt();
    return { ok: true };
  }

  cancelImport() {
    // v2.1.0：仅供显式取消导入调用；不再作为失败兜底状态
    if (this.state === STATE.RUNNING || this.state === STATE.CONFIRM) return;

    this.log('info', '手动导入弹窗关闭，本次修改作废');
    const info = this.pendingImport;
    this.pendingImport = null;
    const reason = info ? info.reason : '';
    this._setState(STATE.IDLE, '');
    this._pushLyrics({ units: [], source: 'none', similarity: null, stats: null, removedLines: [], mode: 'none' });
    if (reason) this.log('info', `取消原因：${reason}`);
  }

  /**
   * v1.1.3（r8）：结算识别结果 draft。
   * - overwrite：由缓存层备份后原子写入正式缓存
   * - keep（含点 X / 取消）：丢弃 draft，恢复展示原缓存，正式缓存文件保持不变
   */
  resolveDraft(action) {
    const draft = this.pendingDraft;
    if (!draft) {
      this._setState(STATE.IDLE, '');
      this.deps.closePrompt();
      return;
    }
    this.pendingDraft = null;
    const track = draft.track || {};
    const label = `${track.title || '未知歌曲'} - ${track.artist || '未知歌手'}`;

    if (action === 'overwrite') {
      this.log('info', `用户确认覆盖已有缓存：${label}`);
      this._saveLyricsCache(draft.lyrics, '识别结果确认覆盖');
      this._pushLyrics(draft.lyrics);
      this._setState(STATE.DONE, `已覆盖缓存：${draft.lyrics.units.length} 句`, { stage: 'done', percent: 1 });
      this.deps.closePrompt();
      return;
    }

    this.log('info', `用户选择保留原缓存，本次识别结果作废：${label}`);
    const previous = Array.isArray(draft.previousUnits) ? draft.previousUnits : [];
    this._pushLyrics({
      units: previous,
      source: 'cache',
      similarity: null,
      stats: null,
      removedLines: [],
      mode: 'manual',
    });
    this._setState(STATE.DONE, previous.length ? `已保留原缓存：${previous.length} 句` : '', {
      stage: 'done',
      percent: previous.length ? 1 : 0,
    });
    this.deps.closePrompt();
  }

  /** 弹窗被系统关闭（点 X）时的统一入口 */
  handlePromptClosed() {
    if (this.state === STATE.CONFIRM_SAVE) {
      this.log('info', '覆盖确认弹窗关闭，视为保留原缓存');
      this.resolveDraft('keep');
    } else if (this.state === STATE.CONFIRM) {
      this.log('info', '确认弹窗关闭，视为「否」');
      this.confirmAnswer(false);
    }
  }

  /* ---------------- 设置 ---------------- */

  setAutoEnabled(enabled) {
    this.deps.settings.set('autoPipeline', !!enabled);
    this.log('info', `自动对齐流水线已${enabled ? '开启' : '关闭'}`);
    this._setState(this.state, this.message);
  }

  shutdown() {
    clearTimeout(this.failResetTimer);
    this.failResetTimer = null;
    if (this.worker && this.worker.stdin.writable) {
      try {
        this.worker.stdin.write(JSON.stringify({ cmd: 'shutdown' }) + '\n');
      } catch (_) {
        /* ignore */
      }
    }
    setTimeout(() => this._killWorker(), 500);
  }
}

module.exports = { PipelineManager, STATE, STAGE_TEXT, LOG_MAX_BYTES };