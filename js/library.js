'use strict';

/**
 * 曲库扫描与匹配（阶段 2 需求 1）
 * 曲库文件命名约定：【歌名-歌手】，实际曲库同时存在「——」「 - 」「目录/文件」等形态，
 * 因此文件名与目录名都会生成歌名/歌手候选，匹配时取最高分。
 */

const fs = require('node:fs');
const path = require('node:path');

const AUDIO_EXT = new Set(['.mp3', '.flac', '.wav', '.m4a', '.ogg', '.aac', '.wma', '.opus']);
const SEPARATORS = ['——', ' -- ', ' - ', ' – ', '-'];
const VERSION_NOISE_RE = /\s*[（(\[][^）)\] ]*(remix|live|版|版本|dj|伴奏|cover|翻唱|inst)[^）)\]]*[）)\]]/gi;
const TRAILING_BRACKET_RE = /\s*[（(\[][^）)\]]*[）)\]]/g;
const FEAT_RE = /\s*(feat\.?|ft\.?)\s*.*$/i;

function normalize(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[·•・]/g, '')
    .trim();
}

function cleanForCompare(text) {
  return normalize(String(text || '').replace(VERSION_NOISE_RE, '').replace(TRAILING_BRACKET_RE, '').replace(FEAT_RE, ''));
}

function bigrams(str) {
  const chars = Array.from(str);
  if (chars.length < 2) return chars.length ? [chars[0]] : [];
  const out = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
  return out;
}

function bigramSimilarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.length || !B.length) return a && a === b ? 1 : 0;
  const map = new Map();
  for (const g of A) map.set(g, (map.get(g) || 0) + 1);
  let inter = 0;
  for (const g of B) {
    const n = map.get(g) || 0;
    if (n > 0) {
      inter++;
      map.set(g, n - 1);
    }
  }
  return (2 * inter) / (A.length + B.length);
}

function titleScore(candidate, target) {
  const a = cleanForCompare(candidate);
  const b = cleanForCompare(target);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return 0.72 + ratio * 0.2;
  }
  return bigramSimilarity(a, b);
}

function splitName(baseName) {
  const cleaned = String(baseName || '').trim();
  const candidates = [{ title: cleaned, artist: '' }];
  for (const sep of SEPARATORS) {
    const idx = cleaned.indexOf(sep);
    if (idx > 0) {
      const left = cleaned.slice(0, idx).trim();
      const right = cleaned.slice(idx + sep.length).trim();
      if (left && right) {
        candidates.push({ title: left, artist: right });
        candidates.push({ title: right, artist: left });
      }
      break;
    }
  }
  return candidates;
}

function walkAudioFiles(root, maxDepth = 3) {
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!AUDIO_EXT.has(ext)) continue;
      const base = path.basename(entry.name, ext);
      const dirName = path.basename(dir);
      const nameCandidates = splitName(base);
      const parentCandidates = dir !== root ? splitName(dirName) : [];
      out.push({
        filePath: full,
        fileName: entry.name,
        candidates: [...nameCandidates, ...parentCandidates],
        dirName,
      });
    }
  }
  return out;
}

class LibraryIndex {
  constructor(rootPath) {
    this.rootPath = rootPath;
    this.files = [];
    this.scannedAt = 0;
  }

  refresh(force = false) {
    const ttl = 60 * 1000;
    if (!force && Date.now() - this.scannedAt < ttl) return this.files;
    this.files = walkAudioFiles(this.rootPath);
    this.scannedAt = Date.now();
    return this.files;
  }

  /**
   * @param {{title:string, artist?:string, album?:string}} track
   * @returns {{best: object|null, candidates: object[]}}
   */
  match(track) {
    const title = String(track.title || '').trim();
    const artist = String(track.artist || '').trim();
    if (!title) return { best: null, candidates: [] };

    const files = this.refresh();
    const scored = [];

    for (const file of files) {
      let bestTitle = 0;
      let bestArtist = 0;
      let bestPair = null;
      let bestWithArtist = null;

      for (const cand of file.candidates) {
        const ts = titleScore(cand.title, title);
        let as = 0;
        if (artist && cand.artist) {
          const na = cleanForCompare(cand.artist);
          const target = cleanForCompare(artist);
          as = na.includes(target) || target.includes(na) ? 1 : bigramSimilarity(na, target);
        }
        if (ts > bestTitle || (Math.abs(ts - bestTitle) < 0.02 && as > bestArtist)) {
          bestTitle = ts;
          bestArtist = as;
          bestPair = cand;
        }
        // 同一文件里优先使用「歌名-歌手」拆分结果，便于后续用规范歌名搜索歌词
        if (cand.artist && ts >= 0.6 && (!bestWithArtist || ts > bestWithArtist.ts)) {
          bestWithArtist = { ts, as, pair: cand };
        }
      }

      if (bestWithArtist) {
        bestTitle = bestWithArtist.ts;
        bestArtist = bestWithArtist.as;
        bestPair = bestWithArtist.pair;
      }

      if (bestTitle < 0.35) continue;

      let score = bestTitle * 0.75 + bestArtist * 0.25;
      if (!artist) score = bestTitle * 0.9;
      if (bestTitle >= 0.72 && artist && bestArtist < 0.35) score -= 0.18;

      scored.push({
        filePath: file.filePath,
        fileName: file.fileName,
        title: bestPair ? bestPair.title : '',
        artist: bestPair ? bestPair.artist : '',
        titleScore: Number(bestTitle.toFixed(3)),
        artistScore: Number(bestArtist.toFixed(3)),
        score: Number(score.toFixed(3)),
      });
    }

    scored.sort((a, b) => b.score - a.score);
    const candidates = scored.slice(0, 5);
    const best = candidates.find((c) => c.titleScore >= 0.6) || null;
    return { best, candidates };
  }
}

module.exports = {
  LibraryIndex,
  normalize,
  cleanForCompare,
  bigramSimilarity,
  titleScore,
  walkAudioFiles,
  splitName,
};