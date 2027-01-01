"""L0 歌词库获取（v2.1.0 歌词库驱动识别逻辑，独立进程 / NDJSON）

用法：
  python -u lyrics-source.py --title <歌名> --artist <歌手> --duration-ms <时长> [--db-dir <歌词库目录>]

优先级（裁定 A：发布侧 AI 大模型预生成，随包分发）：
  1) 随包权威歌词库：db-dir/index.json + 对应数据文件（零密钥、零新依赖、离线可用）
  2) 客户端兜底三源：lyrics.search_all（酷狗 / lrclib / 网易云）的歌名/歌手/时长校验

替代原「ASR 文本相似度准入门槛」的新校验：歌名 / 歌手 / 时长接近度 + 行数合理性；
逐句匹配率只在 compare.py 写入诊断，不作歌词源准入门槛。

输出 result 事件：
  {type:'result', ok, refLines, source, dbFile, removedLines, checks, attempts}
"""

import argparse
import json
import os
import sys
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import credits  # noqa: E402
import lyrics  # noqa: E402


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def load_db(db_dir, title, artist, duration_ms):
    """在随包歌词库中按 title/artist/duration 找最佳条目，返回 (entry, data, checks)。"""
    index_path = os.path.join(db_dir, "index.json")
    if not os.path.isfile(index_path):
        return None, None, {"indexFound": False}
    try:
        with open(index_path, "r", encoding="utf-8") as handle:
            index = json.load(handle)
    except Exception:
        return None, None, {"indexFound": False, "indexError": True}

    best = None
    best_score = -1.0
    for entry in index.get("entries") or []:
        t = lyrics.title_similarity(entry.get("title", ""), title)
        a = lyrics.artist_similarity(entry.get("artist", ""), artist)
        d = lyrics.duration_score(entry.get("durationMs"), duration_ms)
        if t < 0.82 or (artist and a < 0.6) or d < 0.15:
            continue
        score = t * 0.55 + a * 0.25 + d * 0.2
        if score > best_score:
            best_score = score
            best = (entry, {"titleScore": round(t, 3), "artistScore": round(a, 3), "durationScore": round(d, 3)})
    if not best:
        return None, None, {"indexFound": True, "dbMatched": False}

    entry, checks = best
    data_path = os.path.join(db_dir, entry.get("file", ""))
    try:
        with open(data_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return None, None, {"indexFound": True, "dbMatched": True, "dbFileError": data_path}
    checks.update({"indexFound": True, "dbMatched": True, "dbFile": entry.get("file", "")})
    return entry, data, checks


def from_db(db_dir, title, artist, duration_ms):
    entry, data, checks = load_db(db_dir, title, artist, duration_ms)
    if not data:
        return None
    lines, removed = credits.clean_lines("\n".join(data.get("lines") or []), title, artist)
    if not credits.is_usable_lines(lines):
        return None
    checks["lineCount"] = len(lines)
    return {
        "refLines": lines,
        "source": "lyrics-db",
        "dbFile": entry.get("file", ""),
        "songTitle": data.get("title", ""),
        "songArtist": data.get("artist", ""),
        "removedLines": removed,
        "checks": checks,
        "attempts": [{"source": "lyrics-db", "file": entry.get("file", ""), "accepted": True}],
    }


def from_fallback(title, artist, duration_ms):
    """客户端兜底三源：保留原有歌名/歌手/时长校验，不做 ASR 文本相似度准入。"""
    result = lyrics.search_all(title, artist, duration_ms)
    attempts = result["attempts"]
    picked = lyrics.pick_first_usable_text(result["candidates"])
    if not picked.get("accepted"):
        return None
    cand = picked["candidate"]
    lines, removed = credits.clean_lines(picked["plainText"], title, artist)
    if not credits.is_usable_lines(lines):
        return None
    return {
        "refLines": lines,
        "source": cand.get("source", "unknown"),
        "dbFile": "",
        "songTitle": cand.get("songTitle", ""),
        "songArtist": cand.get("songArtist", ""),
        "removedLines": removed,
        "checks": {
            "indexFound": False,
            "dbMatched": False,
            "lineCount": len(lines),
            "titleScore": cand.get("titleScore"),
            "artistScore": cand.get("artistScore"),
            "durationScore": cand.get("durationScore"),
        },
        "attempts": attempts,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--title", default="")
    parser.add_argument("--artist", default="")
    parser.add_argument("--duration-ms", type=int, default=0)
    parser.add_argument("--db-dir", default="")
    args = parser.parse_args()

    db_dir = args.db_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)), "lyrics-db")
    title, artist = args.title.strip(), args.artist.strip()
    try:
        picked = from_db(db_dir, title, artist, args.duration_ms)
        if picked:
            emit({"type": "log", "level": "info",
                  "message": "命中随包歌词库 %s（%d 行）" % (picked["dbFile"], len(picked["refLines"]))})
        else:
            emit({"type": "log", "level": "info", "message": "歌词库未命中，走客户端兜底三源"})
            picked = from_fallback(title, artist, args.duration_ms)

        if not picked:
            emit({"type": "result", "ok": False, "error": "歌词库与兜底三源均无可用歌词"})
            return
        emit({"type": "result", "ok": True, **picked})
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()
