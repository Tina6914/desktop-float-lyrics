"""多源歌词搜索与校验（阶段 2 需求 2）

源顺序：酷狗（通用网页源） -> lrclib -> 网易云（兜底）
每个源拿到的候选都要通过：
  1) 歌名相似度校验（含同名歌曲过滤）
  2) 歌手相似度校验（容错同音/形近字，例如 毛量 / 毛亮）
  3) 时长接近度加权（若已知音频时长）
ASR 完成后还要做 4) 文本相似度校验，未达阈值视为该源匹配失败，继续下一个源。
"""

import base64
import re
import time
import unicodedata
from typing import Dict, List, Optional, Tuple

import requests

UA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
}

LRC_TAG_RE = re.compile(r"\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]")
META_LINE_RE = re.compile(r"^\s*\[(ar|ti|al|by|hash|sign|qq|total|offset|id|kana|length|re|ve):[^\]]*\]\s*$", re.I)
PRELUDE_OUTRO_RE = re.compile(r"^[【\[（(]?\s*(前奏|尾声)\s*[】\]）)]?$")
PUNCT_RE = re.compile(r"[\s，。！？、,.!?;；:：'\"“”‘’（）()《》〈〉【】\[\]{}<>\-—…~·`@#$%^&*+=|\\/]")
EMPTY_HINTS = ("纯音乐", "请欣赏", "暂无歌词", "无歌词", "没有歌词")


def norm_text(text: str) -> str:
    return PUNCT_RE.sub("", unicodedata.normalize("NFKC", str(text or "")).lower())


def levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def bigram_similarity(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    A = [a[i : i + 2] for i in range(max(1, len(a) - 1))]
    B = [b[i : i + 2] for i in range(max(1, len(b) - 1))]
    pool = {}
    for g in A:
        pool[g] = pool.get(g, 0) + 1
    inter = 0
    for g in B:
        if pool.get(g, 0) > 0:
            pool[g] -= 1
            inter += 1
    return 2 * inter / (len(A) + len(B))


def title_similarity(candidate: str, target: str) -> float:
    a = norm_text(candidate)
    b = norm_text(target)
    if not a or not b:
        return 0.0
    # 去掉括号版本信息后再比一次，兼容「天下劫 (先行版)」这类命名
    a_core = norm_text(re.sub(r"[（(\[][^）)\]]*[）)\]]", "", candidate))
    b_core = norm_text(re.sub(r"[（(\[][^）)\]]*[）)\]]", "", target))
    best = 0.0
    for x, y in ((a, b), (a_core, b_core), (a_core, b), (a, b_core)):
        if not x or not y:
            continue
        if x == y:
            return 1.0
        if x in y or y in x:
            best = max(best, 0.82 + 0.15 * min(len(x), len(y)) / max(len(x), len(y)))
        else:
            best = max(best, bigram_similarity(x, y))
    return best


def artist_similarity(candidate: str, target: str) -> float:
    if not target:
        return 0.0
    target_norm = norm_text(target)
    if not target_norm:
        return 0.0
    parts = [p for p in re.split(r"[、,&/]|feat\.?|ft\.?", str(candidate or ""), flags=re.I) if norm_text(p)]
    best = 0.0
    for part in parts or [candidate]:
        p = norm_text(part)
        if not p:
            continue
        if p == target_norm:
            best = max(best, 1.0)
        elif p in target_norm or target_norm in p:
            best = max(best, 0.9)
        else:
            dist = levenshtein(p, target_norm)
            base = 1 - dist / max(len(p), len(target_norm))
            # 中文同音/形近字容错：等长且仅 1 字不同（如 毛量 / 毛亮）
            if len(p) == len(target_norm) and dist <= 1 and len(p) >= 2:
                base = max(base, 0.68)
            best = max(best, base)
    return best


def duration_score(candidate_ms: Optional[float], target_ms: Optional[float]) -> float:
    if not candidate_ms or not target_ms:
        return 0.5
    diff = abs(float(candidate_ms) - float(target_ms))
    ratio = diff / max(float(target_ms), 1.0)
    if ratio <= 0.03:
        return 1.0
    if ratio <= 0.08:
        return 0.85
    if ratio <= 0.15:
        return 0.6
    if ratio <= 0.3:
        return 0.3
    return 0.0


def strip_lrc(raw: str) -> Tuple[str, List[str]]:
    lines = []
    for line in str(raw or "").replace("\r\n", "\n").lstrip("\ufeff").split("\n"):
        line = line.lstrip("\ufeff")
        if META_LINE_RE.match(line):
            continue
        cleaned = LRC_TAG_RE.sub("", line).strip()
        if cleaned:
            lines.append(cleaned)
    return "\n".join(lines), lines


def is_usable_text(text: str) -> bool:
    if not text or not text.strip():
        return False
    if any(hint in text for hint in EMPTY_HINTS) and len(text.strip()) < 30:
        return False
    return len(norm_text(text)) >= 8


CREDIT_WORDS = (
    "词", "曲", "编曲", "作词", "作曲", "制作人", "音乐总监", "音乐制作", "弦乐", "铜管",
    "合唱", "混音", "录音", "吉他", "贝斯", "鼓", "键盘", "和声", "监制", "发行", "出品",
    "母带", "统筹", "企划", "艺术指导", "演唱", "原唱", "翻唱", "词曲", "录音棚", "制作",
)


def clean_credits(text: str, title: str = "") -> str:
    """清除歌词正文之外的制作信息（词：/曲：/编曲：/录音棚：…）与首行「歌名 - 歌手」。"""
    credit_re = re.compile(r"^\s*([^：:]{1,12})[：:]\s*\S+")
    title_norm = norm_text(title)
    core_title = norm_text(re.sub(r"[（(\[][^）)\]]*[）)\]]", "", str(title or "")))
    kept = []
    raw_lines = str(text or "").replace("\r\n", "\n").lstrip("\ufeff").split("\n")
    for idx, raw_line in enumerate(raw_lines):
        line = raw_line.strip().lstrip("\ufeff")
        if not line:
            continue
        if idx <= 2 and " - " in line:
            line_norm = norm_text(line)
            if (title_norm and title_norm in line_norm) or (core_title and core_title in line_norm):
                continue
        match = credit_re.match(line)
        if match:
            label = match.group(1).strip()
            if any(word in label for word in CREDIT_WORDS) and len(line) < 60:
                continue
        kept.append(line)
    return "\n".join(kept)


def filter_prelude_outro(text: str) -> Tuple[str, List[str]]:
    kept = []
    removed = []
    for line in str(text or "").replace("\r\n", "\n").split("\n"):
        stripped = line.strip()
        if not stripped:
            continue
        compact = re.sub(r"\s+", "", stripped)
        if PRELUDE_OUTRO_RE.match(compact):
            removed.append(stripped)
        else:
            kept.append(stripped)
    return "\n".join(kept), removed


def text_similarity(lyric_text: str, asr_text: str) -> float:
    lyric_chars = set(norm_text(lyric_text))
    asr_chars = set(norm_text(asr_text))
    if not lyric_chars or not asr_chars:
        return 0.0
    covered = len(lyric_chars & asr_chars) / len(lyric_chars)
    return round(covered, 4)


# ---------------- 酷狗（通用源，HTTP 更稳定） ----------------


def search_kugou(title: str, artist: str, duration_ms: Optional[float], timeout: int = 12) -> Dict:
    keyword = (title + " " + artist).strip()
    attempt = {"source": "kugou", "query": keyword, "hits": 0, "accepted": 0, "reason": ""}
    candidates = []
    try:
        r = requests.get(
            "http://mobilecdn.kugou.com/api/v3/search/song",
            params={"format": "json", "page": 1, "pagesize": 10, "keyword": keyword},
            headers=UA,
            timeout=timeout,
        )
        info = ((r.json() or {}).get("data") or {}).get("info") or []
        attempt["hits"] = len(info)
        for item in info:
            t_score = title_similarity(item.get("songname", ""), title)
            a_score = artist_similarity(item.get("singername", ""), artist)
            if t_score < 0.6 or (artist and a_score < 0.6):
                continue
            d_score = duration_score(float(item.get("duration") or 0) * 1000, duration_ms)
            if d_score < 0.15:
                continue
            attempt["accepted"] += 1
            candidates.append(
                {
                    "source": "kugou",
                    "songTitle": item.get("songname", ""),
                    "songArtist": item.get("singername", ""),
                    "hash": item.get("hash", ""),
                    "durationMs": float(item.get("duration") or 0) * 1000,
                    "titleScore": round(t_score, 3),
                    "artistScore": round(a_score, 3),
                    "durationScore": round(d_score, 3),
                    "score": round(t_score * 0.55 + a_score * 0.25 + d_score * 0.2, 3),
                }
            )
    except Exception as exc:  # noqa: BLE001
        attempt["reason"] = f"network_error: {type(exc).__name__}"
        return {"attempt": attempt, "candidates": []}

    if not candidates:
        attempt["reason"] = "title/artist/duration validation failed"
    return {"attempt": attempt, "candidates": candidates}


def fetch_kugou_lyric(candidate: Dict, timeout: int = 15) -> str:
    hash_value = candidate.get("hash", "")
    if not hash_value:
        return ""
    duration = int(candidate.get("durationMs") or 0)
    lyric_candidates = []
    for scheme in ("http", "https"):
        try:
            r = requests.get(
                scheme + "://krcs.kugou.com/search",
                params={"ver": 1, "man": "yes", "client": "mobi", "keyword": "", "duration": duration, "hash": hash_value},
                headers=UA,
                timeout=timeout,
            )
            lyric_candidates = (r.json() or {}).get("candidates") or []
            if lyric_candidates:
                break
        except Exception:  # noqa: BLE001
            continue

    # 优先选时长最接近的歌词候选
    if not lyric_candidates:
        return ""
    lyric_candidates.sort(key=lambda c: abs(int(c.get("duration") or 0) - duration))
    for cand in lyric_candidates[:3]:
        for scheme in ("http", "https"):
            try:
                r = requests.get(
                    scheme + "://lyrics.kugou.com/download",
                    params={
                        "ver": 1,
                        "client": "pc",
                        "id": cand.get("id"),
                        "accesskey": cand.get("accesskey"),
                        "fmt": "lrc",
                        "charset": "utf8",
                    },
                    headers=UA,
                    timeout=timeout,
                )
                payload = r.json() or {}
                content = payload.get("content") or ""
                if content:
                    text = base64.b64decode(content).decode("utf-8", "replace")
                    plain, _ = strip_lrc(text)
                    if is_usable_text(plain):
                        return plain
            except Exception:  # noqa: BLE001
                continue
    return ""


# ---------------- lrclib ----------------


def search_lrclib(title: str, artist: str, duration_ms: Optional[float], timeout: int = 15) -> Dict:
    keyword = (title + " " + artist).strip()
    attempt = {"source": "lrclib", "query": keyword, "hits": 0, "accepted": 0, "reason": ""}
    candidates = []
    payload = None
    last_error = ""
    for _ in range(2):
        try:
            r = requests.get(
                "https://lrclib.net/api/search",
                params={"q": keyword},
                headers={"User-Agent": "desktop-float-lyrics/1.0"},
                timeout=timeout,
            )
            payload = r.json()
            break
        except Exception as exc:  # noqa: BLE001
            last_error = f"{type(exc).__name__}"
            time.sleep(1)

    if payload is None:
        attempt["reason"] = f"network_error: {last_error}"
        return {"attempt": attempt, "candidates": []}

    items = payload if isinstance(payload, list) else []
    attempt["hits"] = len(items)
    for item in items:
        t_score = title_similarity(item.get("trackName", ""), title)
        a_score = artist_similarity(item.get("artistName", ""), artist)
        if t_score < 0.6 or (artist and a_score < 0.6):
            continue
        d_score = duration_score(float(item.get("duration") or 0) * 1000, duration_ms)
        if d_score < 0.15:
            continue
        plain = item.get("plainLyrics") or ""
        if not is_usable_text(plain):
            plain, _ = strip_lrc(item.get("syncedLyrics") or "")
        if not is_usable_text(plain):
            continue
        attempt["accepted"] += 1
        candidates.append(
            {
                "source": "lrclib",
                "songTitle": item.get("trackName", ""),
                "songArtist": item.get("artistName", ""),
                "durationMs": float(item.get("duration") or 0) * 1000,
                "plainText": plain,
                "titleScore": round(t_score, 3),
                "artistScore": round(a_score, 3),
                "durationScore": round(d_score, 3),
                "score": round(t_score * 0.55 + a_score * 0.25 + d_score * 0.2, 3),
            }
        )

    if not candidates:
        attempt["reason"] = "title/artist/duration validation failed"
    return {"attempt": attempt, "candidates": candidates}


# ---------------- 网易云（兜底） ----------------


def search_netease(title: str, artist: str, duration_ms: Optional[float], timeout: int = 12) -> Dict:
    keyword = (title + " " + artist).strip()
    attempt = {"source": "netease", "query": keyword, "hits": 0, "accepted": 0, "reason": ""}
    candidates = []
    try:
        r = requests.post(
            "https://music.163.com/api/search/get",
            data={"s": keyword, "type": 1, "limit": 10, "offset": 0},
            headers=dict(UA, Referer="https://music.163.com/"),
            timeout=timeout,
        )
        songs = ((r.json() or {}).get("result") or {}).get("songs") or []
        attempt["hits"] = len(songs)
    except Exception as exc:  # noqa: BLE001
        attempt["reason"] = f"network_error: {type(exc).__name__}"
        return {"attempt": attempt, "candidates": []}

    for song in songs:
        singer = "、".join([a.get("name", "") for a in (song.get("artists") or []) if a.get("name")])
        t_score = title_similarity(song.get("name", ""), title)
        a_score = artist_similarity(singer, artist)
        if t_score < 0.6 or (artist and a_score < 0.6):
            continue
        d_score = duration_score(float(song.get("duration") or 0), duration_ms)
        if d_score < 0.15:
            continue
        attempt["accepted"] += 1
        candidates.append(
            {
                "source": "netease",
                "songId": song.get("id"),
                "songTitle": song.get("name", ""),
                "songArtist": singer,
                "durationMs": float(song.get("duration") or 0),
                "titleScore": round(t_score, 3),
                "artistScore": round(a_score, 3),
                "durationScore": round(d_score, 3),
                "score": round(t_score * 0.55 + a_score * 0.25 + d_score * 0.2, 3),
            }
        )

    if not candidates:
        attempt["reason"] = "title/artist/duration validation failed"
    return {"attempt": attempt, "candidates": candidates}


def fetch_netease_lyric(candidate: Dict, timeout: int = 12) -> str:
    song_id = candidate.get("songId")
    if not song_id:
        return ""
    try:
        r = requests.get(
            "https://music.163.com/api/song/lyric",
            params={"id": song_id, "lv": 1, "kv": 1, "tv": -1},
            headers=dict(UA, Referer="https://music.163.com/"),
            timeout=timeout,
        )
        payload = r.json() or {}
        if payload.get("nolyric"):
            return ""
        raw = (payload.get("lrc") or {}).get("lyric") or ""
        plain, _ = strip_lrc(raw)
        if is_usable_text(plain):
            return plain
    except Exception:  # noqa: BLE001
        pass
    return ""


SOURCE_ORDER = ("kugou", "lrclib", "netease")

# 实测不可用的源，仅记录在日志里，避免每次请求都白等
UNAVAILABLE_SOURCES = {
    "qq": "音乐接口返回 500（本机不可用）",
}


def search_all(title: str, artist: str, duration_ms: Optional[float]) -> Dict:
    attempts = []
    candidates = []
    for source in SOURCE_ORDER:
        try:
            if source == "kugou":
                result = search_kugou(title, artist, duration_ms)
            elif source == "lrclib":
                result = search_lrclib(title, artist, duration_ms)
            elif source == "netease":
                result = search_netease(title, artist, duration_ms)
            else:
                continue
        except Exception as exc:  # noqa: BLE001
            attempts.append({"source": source, "query": title, "hits": 0, "accepted": 0, "reason": f"exception: {exc}"})
            continue
        attempts.append(result["attempt"])
        for cand in result["candidates"]:
            cand["sourceRank"] = len(attempts)
        candidates.extend(result["candidates"])

    for name, reason in UNAVAILABLE_SOURCES.items():
        attempts.append({"source": name, "query": "", "hits": 0, "accepted": 0, "reason": "skipped: " + reason})

    candidates.sort(key=lambda c: (c["sourceRank"], -c["score"]))
    return {"attempts": attempts, "candidates": candidates}


def fetch_lyric_text(candidate: Dict) -> str:
    text = ""
    if candidate.get("plainText"):
        text = candidate["plainText"]
    elif candidate["source"] == "kugou":
        text = fetch_kugou_lyric(candidate)
    elif candidate["source"] == "netease":
        text = fetch_netease_lyric(candidate)
    if not text:
        return ""
    return clean_credits(text, candidate.get("songTitle", ""))


def pick_verified_candidate(candidates: List[Dict], asr_text: str, threshold: float) -> Dict:
    """按源顺序逐条做文本相似度校验，返回第一个通过的候选。"""
    trace = []
    for cand in candidates:
        text = fetch_lyric_text(cand)
        if not is_usable_text(text):
            trace.append({"source": cand["source"], "title": cand.get("songTitle"), "similarity": 0.0, "result": "no_text"})
            continue
        filtered, removed = filter_prelude_outro(text)
        if not is_usable_text(filtered):
            trace.append({"source": cand["source"], "title": cand.get("songTitle"), "similarity": 0.0, "result": "empty_after_filter"})
            continue
        sim = text_similarity(filtered, asr_text)
        passed = sim >= threshold
        trace.append(
            {
                "source": cand["source"],
                "title": cand.get("songTitle"),
                "artist": cand.get("songArtist"),
                "similarity": sim,
                "result": "accepted" if passed else "low_similarity",
            }
        )
        if passed:
            return {
                "accepted": True,
                "candidate": cand,
                "plainText": filtered,
                "rawText": text,
                "removedLines": removed,
                "similarity": sim,
            }
    return {"accepted": False, "trace": trace}