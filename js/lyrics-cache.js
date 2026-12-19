'use strict';

/**
 * 歌词持久缓存
 *
 * 位置：userData/lyrics-cache/（App 专属可写目录，不写安装目录与临时目录）
 * 主键：歌名 + 歌手；歌手为空时只用歌名
 * 规则：一首歌一条记录，同一主键再次保存直接覆盖旧数据
 *
 * 阶段 3-1：只写不读（save）
 * 阶段 3-2：新增只读加载（load），切歌时按主键精准命中；损坏/不匹配一律视为未命中
 * 阶段 3-3：容错加固（不改动正常命中/写入语义）
 *   - 写入：临时文件 + 回读校验 + 原子 rename；任一步失败保留旧缓存，不写坏文件
 *   - IO 异常归类（权限不足 / 磁盘空间不足 / 文件被占用 / 一般读写失败）
 *   - 同一主键同一时间只允许一次写入；相同内容自动去重，避免连续识别反复写盘
 *   - 写入前校验主键与文件名一致，防止串歌
 *   - 读取：补充空文件 / 关键字段缺失判定；损坏文件只拒绝加载，绝不自动删除
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CACHE_VERSION = 1;

// v1.1.3（r8）：覆盖已有缓存前先备份原文件，每个主键最多保留的备份份数
const MAX_BACKUPS = 5;

function normalizeText(value) {
  return String(value == null ? '' : value).trim();
}

function buildLyricsCacheKey(title, artist) {
  const name = normalizeText(title);
  const singer = normalizeText(artist);
  if (!name) return '';
  return singer ? `${name}|${singer}` : name;
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 单条音轨（主音轨 / 副音轨）结构校验，返回错误描述，合法时返回空串 */
function validateTrack(track) {
  if (!track || typeof track !== 'object' || Array.isArray(track)) return '不是对象';
  if (typeof track.text !== 'string') return 'text 不是字符串';
  if (!isNonNegativeNumber(track.startMs)) return 'startMs 非法';
  if (!isNonNegativeNumber(track.endMs)) return 'endMs 非法';
  return '';
}

/** 单元数组结构校验：任何一条不合法都视为缓存损坏，避免渲染进程崩溃 */
function validateUnits(units) {
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    const at = `第 ${i + 1} 个单元`;
    if (!unit || typeof unit !== 'object' || Array.isArray(unit)) return `${at}不是对象`;
    if (typeof unit.text !== 'string') return `${at}text 不是字符串`;
    if (!isNonNegativeNumber(unit.startMs)) return `${at}startMs 非法`;
    if (!isNonNegativeNumber(unit.endMs)) return `${at}endMs 非法`;
    if (unit.mainTrack !== undefined && unit.mainTrack !== null) {
      const err = validateTrack(unit.mainTrack);
      if (err) return `${at}主音轨${err}`;
    }
    if (unit.subTracks !== undefined) {
      if (!Array.isArray(unit.subTracks)) return `${at}subTracks 不是数组`;
      for (const sub of unit.subTracks) {
        const err = validateTrack(sub);
        if (err) return `${at}副音轨${err}`;
      }
    }
  }
  return '';
}

/**
 * 阶段 3-3：把底层 IO 错误归类，便于界面区分「权限不足 / 磁盘空间不足 / 文件被占用 / 一般读写失败」
 * @returns {{kind:'permission'|'space'|'busy'|'io', code:string, message:string}}
 */
function classifyIoError(err) {
  const code = err && err.code ? String(err.code) : '';
  const raw = err && err.message ? err.message : String(err);
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return { kind: 'permission', code, message: '权限不足，无法读写缓存文件' };
    case 'ENOSPC':
    case 'EDQUOT':
      return { kind: 'space', code, message: '磁盘空间不足，无法写入缓存' };
    case 'EBUSY':
    case 'EAGAIN':
    case 'EMFILE':
    case 'ENFILE':
      return { kind: 'busy', code, message: '缓存文件被占用或资源繁忙，请稍后重试' };
    default:
      return { kind: 'io', code, message: raw };
  }
}

class LyricsCache {
  constructor(userDataDir) {
    if (!userDataDir) throw new Error('LyricsCache 需要 userData 目录');
    this.dir = path.join(userDataDir, 'lyrics-cache');
    fs.mkdirSync(this.dir, { recursive: true });
    // 阶段 3-3：进程内写锁，保证同一首歌同一时间只执行一次写缓存
    this._writingKeys = new Set();
  }

  keyOf(title, artist) {
    return buildLyricsCacheKey(title, artist);
  }

  pathOf(key) {
    const name = crypto.createHash('sha1').update(String(key), 'utf8').digest('hex').slice(0, 20);
    return path.join(this.dir, `${name}.json`);
  }

  /** 阶段 3-3：用于「相同内容去重」的签名（忽略 savedAt 等易变字段） */
  _contentSignature(record) {
    return JSON.stringify({
      version: record.version,
      key: record.key,
      title: record.title,
      artist: record.artist,
      source: record.source,
      mode: record.mode,
      units: record.units,
    });
  }

  /**
   * 保存（或覆盖）一首歌的歌词缓存
   * @param {{title:string, artist?:string}} track 播放中的曲目，作为主键来源
   * @param {{units:Array, source?:string, mode?:string}} lyrics 当前采用的歌词
   * @returns {{ok:boolean, reason?:string, message?:string, filePath?:string, key?:string, unitCount?:number, code?:string, skipped?:boolean}}
   */
  save(track, lyrics) {
    const title = normalizeText(track && track.title);
    const artist = normalizeText(track && track.artist);
    const key = buildLyricsCacheKey(title, artist);
    if (!key) return { ok: false, reason: 'no-key', message: '缺少歌名，未写入缓存' };

    const units = lyrics && Array.isArray(lyrics.units) ? lyrics.units : [];
    if (!units.length) return { ok: false, reason: 'empty-lyrics', message: '歌词单元为空，未写入缓存' };

    const record = {
      version: CACHE_VERSION,
      key,
      title,
      artist,
      savedAt: new Date().toISOString(),
      source: normalizeText(lyrics.source),
      mode: normalizeText(lyrics.mode),
      unitCount: units.length,
      units,
    };

    // 阶段 3-3：主键与文件名必须匹配（文件名由主键哈希派生，防止主键被篡改导致串歌）
    const filePath = this.pathOf(key);
    if (this.pathOf(record.key) !== filePath || !filePath.endsWith('.json')) {
      return { ok: false, reason: 'key-mismatch', message: '主键与缓存文件名不匹配，拒绝写入' };
    }

    // 阶段 3-3：同一首歌同一时间只允许一次写入
    if (this._writingKeys.has(key)) {
      return { ok: false, reason: 'busy', message: '该歌曲缓存正在写入，跳过重复写入' };
    }
    this._writingKeys.add(key);
    try {
      // 相同内容去重：已有合法缓存且内容一致则跳过，避免连续识别时反复写盘
      const existing = this._readRecordQuiet(filePath);
      if (
        existing &&
        existing.version === CACHE_VERSION &&
        existing.key === key &&
        this._contentSignature(existing) === this._contentSignature(record)
      ) {
        return { ok: true, skipped: true, filePath, key, unitCount: units.length };
      }

      // v1.1.3（r8）：覆盖已有缓存前先备份原文件；备份失败一律放弃写入，原缓存保持不变
      let backupPath = '';
      if (fs.existsSync(filePath)) {
        const bk = this._backupFile(filePath);
        if (!bk.ok) {
          return {
            ok: false,
            reason: 'backup-failed',
            message: `备份原缓存失败，未写入：${bk.message}`,
            filePath,
          };
        }
        backupPath = bk.path;
      }

      // 原子写入：先写临时文件 -> 回读校验 -> 原子 rename 覆盖；任一步失败均保留旧缓存
      const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto
        .randomBytes(4)
        .toString('hex')}`;

      try {
        fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf8');
      } catch (err) {
        this._safeUnlink(tmpPath);
        const io = classifyIoError(err);
        return { ok: false, reason: io.kind, message: `写入缓存失败：${io.message}`, code: io.code };
      }

      // 写入后立刻回读校验，确认写入成功
      const verify = this._verifyFile(tmpPath, key, units.length);
      if (!verify.ok) {
        this._safeUnlink(tmpPath);
        return { ok: false, reason: 'verify-failed', message: `写入校验失败：${verify.message}`, filePath };
      }

      try {
        fs.renameSync(tmpPath, filePath);
      } catch (err) {
        this._safeUnlink(tmpPath);
        const io = classifyIoError(err);
        return { ok: false, reason: io.kind, message: `写入缓存失败：${io.message}`, code: io.code };
      }

      return { ok: true, filePath, key, unitCount: units.length, backupPath };
    } finally {
      this._writingKeys.delete(key);
    }
  }

  /** 读取并解析已有记录，失败一律返回 null（仅用于去重判断，不影响主流程） */
  _readRecordQuiet(filePath) {
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      if (!text || !text.trim()) return null;
      const rec = JSON.parse(text);
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
      return rec;
    } catch (_) {
      return null;
    }
  }

  /** 写入后回读校验：能解析、版本/主键/单元数一致且结构合法 */
  _verifyFile(filePath, key, unitCount) {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      const io = classifyIoError(err);
      return { ok: false, message: `回读失败（${io.message}）` };
    }
    let rec;
    try {
      rec = JSON.parse(text);
    } catch (_) {
      return { ok: false, message: '回读内容不是合法 JSON' };
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { ok: false, message: '回读结构非法' };
    if (rec.version !== CACHE_VERSION) return { ok: false, message: '回读版本不一致' };
    if (rec.key !== key) return { ok: false, message: '回读主键不一致' };
    if (!Array.isArray(rec.units) || rec.units.length !== unitCount) {
      return { ok: false, message: '回读歌词单元数不一致' };
    }
    const invalid = validateUnits(rec.units);
    if (invalid) return { ok: false, message: `回读歌词结构非法：${invalid}` };
    return { ok: true };
  }

  /**
   * v1.1.3（r8）：覆盖前备份原缓存，命名为 `<缓存文件名>.bak-<时间戳>`。
   * 备份失败返回 ok:false，调用方必须放弃写入以保留原文件。
   */
  _backupFile(filePath) {
    try {
      const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
      const backupPath = `${filePath}.bak-${stamp}`;
      fs.copyFileSync(filePath, backupPath);
      this._pruneBackups(path.dirname(filePath), path.basename(filePath));
      return { ok: true, path: backupPath };
    } catch (err) {
      const io = classifyIoError(err);
      return { ok: false, message: io.message };
    }
  }

  /** 只清理本类自己生成的 `<base>.bak-*`，保留最近 MAX_BACKUPS 份；绝不触碰 .json 缓存本体 */
  _pruneBackups(dir, base) {
    try {
      const prefix = `${base}.bak-`;
      const names = fs
        .readdirSync(dir)
        .filter((n) => n.startsWith(prefix))
        .sort();
      const excess = names.length - MAX_BACKUPS;
      if (excess <= 0) return;
      for (const stale of names.slice(0, excess)) {
        this._safeUnlink(path.join(dir, stale));
      }
    } catch (_) {
      /* 清理失败不影响本次写入 */
    }
  }

  _safeUnlink(filePath) {
    try {
      fs.unlinkSync(filePath);
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * 按播放中的曲目读取歌词缓存（阶段 3-2 / 3-3）
   * - 只认同一主键：record.key 必须与歌名|歌手 完全一致，不做模糊匹配
   * - 文件不存在 / 为空 / JSON 解析失败 / 关键字段缺失 / 版本不符 / 结构非法 → ok=false，调用方回退正常识别
   * - 本方法不抛异常，任何异常都转换为 ok=false；损坏文件只拒绝加载，绝不删除
   * @param {{title:string, artist?:string}} track
   * @returns {{ok:boolean, reason?:string, message?:string, filePath?:string, key?:string, lyrics?:object}}
   */
  load(track) {
    const title = normalizeText(track && track.title);
    const artist = normalizeText(track && track.artist);
    const key = buildLyricsCacheKey(title, artist);
    if (!key) return { ok: false, reason: 'no-key', message: '缺少歌名，无法查找缓存' };

    const filePath = this.pathOf(key);
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return { ok: false, reason: 'miss', filePath };
      const io = classifyIoError(err);
      return {
        ok: false,
        reason: 'read-error',
        ioKind: io.kind,
        message: io.message,
        code: io.code,
        filePath,
      };
    }

    // 阶段 3-3：空文件直接判定无效（保留文件，不删除）
    if (!text || !text.trim()) {
      return { ok: false, reason: 'empty-file', message: '缓存文件为空', filePath };
    }

    let record;
    try {
      record = JSON.parse(text);
    } catch (err) {
      return { ok: false, reason: 'corrupt', message: err && err.message ? err.message : 'JSON 解析失败', filePath };
    }

    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return { ok: false, reason: 'corrupt', message: '缓存结构非法', filePath };
    }
    // 阶段 3-3：关键字段缺失单独判定
    if (!('version' in record) || !('key' in record) || !('units' in record)) {
      return { ok: false, reason: 'missing-field', message: '缓存缺少关键字段', filePath };
    }
    if (record.version !== CACHE_VERSION) {
      return { ok: false, reason: 'version', message: `缓存版本不匹配（${record.version}）`, filePath };
    }
    if (record.key !== key) {
      return { ok: false, reason: 'key-mismatch', message: '缓存主键与当前歌曲不一致', filePath };
    }

    const units = record.units;
    if (!Array.isArray(units) || units.length === 0) {
      return { ok: false, reason: 'empty', message: '缓存歌词为空', filePath };
    }
    const invalid = validateUnits(units);
    if (invalid) {
      return { ok: false, reason: 'invalid', message: `缓存歌词结构非法：${invalid}`, filePath };
    }

    return {
      ok: true,
      key,
      filePath,
      lyrics: {
        units,
        source: normalizeText(record.source),
        similarity: null,
        stats: null,
        removedLines: [],
        mode: normalizeText(record.mode),
        cached: true,
        cachedAt: normalizeText(record.savedAt),
      },
    };
  }

  /**
   * 阶段 4-1：基础缓存查询——列出所有已保存的歌曲缓存条目
   * - 扫描缓存目录下所有 .json 文件，逐条读取并做基础校验
   * - 损坏 / 非法 / 版本不符 / 主键与文件名不一致的条目直接跳过，不影响其它条目
   * - 只返回摘要（歌名 / 歌手 / 单元数 / 来源 / 保存时间），不含完整歌词单元
   * - 本方法不抛异常：目录读取失败时返回 ok=false 与 entries=[]
   * @returns {{ok:boolean, entries:Array, count?:number, reason?:string, message?:string, code?:string}}
   */
  list() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch (err) {
      const io = classifyIoError(err);
      return { ok: false, reason: io.kind, message: io.message, code: io.code, entries: [] };
    }

    const entries = [];
    for (const name of names) {
      if (!String(name).toLowerCase().endsWith('.json')) continue;
      const filePath = path.join(this.dir, name);
      const rec = this._readRecordQuiet(filePath);
      if (!rec) continue;
      if (!('key' in rec) || !('units' in rec)) continue;
      if (rec.version !== CACHE_VERSION) continue;
      if (!Array.isArray(rec.units)) continue;
      const invalid = validateUnits(rec.units);
      if (invalid) continue;
      // 主键与文件名必须一致，跳过被篡改/串歌的异常条目
      if (this.pathOf(rec.key) !== filePath) continue;

      entries.push({
        key: normalizeText(rec.key),
        title: normalizeText(rec.title),
        artist: normalizeText(rec.artist),
        unitCount: rec.units.length,
        source: normalizeText(rec.source),
        mode: normalizeText(rec.mode),
        savedAt: normalizeText(rec.savedAt),
        filePath,
      });
    }

    // 按保存时间倒序（最新在前），时间缺失的排最后
    entries.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
    return { ok: true, entries, count: entries.length };
  }
}

module.exports = { LyricsCache, buildLyricsCacheKey, CACHE_VERSION, classifyIoError };