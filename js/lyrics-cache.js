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
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CACHE_VERSION = 1;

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

class LyricsCache {
  constructor(userDataDir) {
    if (!userDataDir) throw new Error('LyricsCache 需要 userData 目录');
    this.dir = path.join(userDataDir, 'lyrics-cache');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  keyOf(title, artist) {
    return buildLyricsCacheKey(title, artist);
  }

  pathOf(key) {
    const name = crypto.createHash('sha1').update(String(key), 'utf8').digest('hex').slice(0, 20);
    return path.join(this.dir, `${name}.json`);
  }

  /**
   * 保存（或覆盖）一首歌的歌词缓存
   * @param {{title:string, artist?:string}} track 播放中的曲目，作为主键来源
   * @param {{units:Array, source?:string, mode?:string}} lyrics 当前采用的歌词
   * @returns {{ok:boolean, message?:string, filePath?:string, key?:string, unitCount?:number}}
   */
  save(track, lyrics) {
    const title = normalizeText(track && track.title);
    const artist = normalizeText(track && track.artist);
    const key = buildLyricsCacheKey(title, artist);
    if (!key) return { ok: false, message: '缺少歌名，未写入缓存' };

    const units = lyrics && Array.isArray(lyrics.units) ? lyrics.units : [];
    if (!units.length) return { ok: false, message: '歌词单元为空，未写入缓存' };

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

    const filePath = this.pathOf(key);
    try {
      fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
    } catch (err) {
      return { ok: false, message: `写入缓存失败：${err.message}` };
    }
    return { ok: true, filePath, key, unitCount: units.length };
  }

  /**
   * 按播放中的曲目读取歌词缓存（阶段 3-2）
   * - 只认同一主键：record.key 必须与歌名|歌手 完全一致，不做模糊匹配
   * - 文件不存在 / JSON 解析失败 / 版本不符 / 结构非法 → ok=false，调用方回退正常识别
   * - 本方法不抛异常，任何异常都转换为 ok=false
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
      return { ok: false, reason: 'read-error', message: err && err.message ? err.message : String(err), filePath };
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
}

module.exports = { LyricsCache, buildLyricsCacheKey, CACHE_VERSION };