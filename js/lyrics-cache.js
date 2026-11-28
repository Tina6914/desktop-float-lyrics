'use strict';

/**
 * 阶段 3-1 基础歌词缓存
 *
 * 位置：userData/lyrics-cache/（App 专属可写目录，不写安装目录与临时目录）
 * 主键：歌名 + 歌手；歌手为空时只用歌名
 * 规则：一首歌一条记录，同一主键再次保存直接覆盖旧数据
 * 边界：本批次不做缓存校验、原子写入保护，也不做播放/切歌自动读取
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
}

module.exports = { LyricsCache, buildLyricsCacheKey, CACHE_VERSION };