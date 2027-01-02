"""L0 歌词库获取（v2.1.0 歌词库驱动识别逻辑；v2.2.0 扩库与版本一致性校验，独立进程 / NDJSON）

用法：
  python -u lyrics-source.py --title <歌名> --artist <歌手> --duration-ms <时长> [--db-dir <歌词库目录>] [--audio-path <音频文件>]

优先级（裁定 A：发布侧 AI 大模型预生成，随包分发）：
  1) 随包权威歌词库：db-dir/index.json + 对应数据文件（零密钥、零新依赖、离线可用）
  2) 客户端兜底三源：lyrics.search_all（酷狗 / lrclib / 网易云）的歌名/歌手/时长校验

替代原「ASR 文本相似度准入门槛」的新校验：歌名 / 歌手 / 时长接近度 + 行数合理性；
逐句匹配率只在 compare.py 写入诊断，不作歌词源准入门槛。

v2.2.0：
  - load_db 支持多条目：去重、稳定排序、最佳命中，并回带候选数等诊断；
  - 命中库后做「版本一致性轻量校验」（时长偏差 + 每行平均时长合理性 + 可选音频指纹），
    不一致即**拒绝固化歌词库文本**，降级 from_fallback 三源或给出明确提示；
  - 新增可选字段全部可缺省，旧条目（无 versionTag / audioFingerprint）按「不校验指纹」向后兼容；
  - 可选 --audio-path 只用于算轻量指纹，不改变 NDJSON result 协议。

输出 result 事件：
  {type:'result', ok, refLines, source, dbFile, removedLines, checks, attempts}
"""

import argparse
import hashlib
import json
import os
import sys
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import credits  # noqa: E402
import lyrics  # noqa: E402

# 版本一致性阈值：与 lyrics.duration_score 的 0.08 档对齐，避免两处口径打架
VERSION_DURATION_RATIO = 0.08
VERSION_MIN_SEC_PER_LINE = 1.0
VERSION_MAX_SEC_PER_LINE = 20.0
# 轻量指纹只读文件头，零新依赖、不读全文件、不改变用户数据
FINGERPRINT_HEAD_BYTES = 256 * 1024


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def audio_fingerprint(path):
    """轻量音频指纹：sha256(文件大小 + 前 256KB)[:16]。

    跨机器/跨路径稳定（同一音频文件内容相同即得同一值），只读、零新依赖；
    取不到文件（运行时未提供路径 / 路径不存在 / 读取失败）时返回空串，调用方跳过指纹校验。
    发布侧生成歌词库与运行时校验共用本函数，避免两处实现漂移。
    """
    if not path or not os.path.isfile(path):
        return ""
    try:
        digest = hashlib.sha256()
        digest.update(str(os.path.getsize(path)).encode("ascii"))
        with open(path, "rb") as handle:
            digest.update(handle.read(FINGERPRINT_HEAD_BYTES))
        return digest.hexdigest()[:16]
    except Exception:  # noqa: BLE001
        return ""


def version_checks(entry, data, duration_ms, audio_path, ref_lines):
    """版本一致性轻量校验，返回 (ok, checks)。

    时长偏差与行数合理性有真值即启用；音频指纹为**可选项**，条目无 audioFingerprint
    或运行时未提供 audio-path 时跳过该项，旧条目缺省不会因此失败（向后兼容）。
    ok=False 表示歌词与音频版本不一致，调用方必须拒绝固化并降级兜底。
    """
    checks = {"versionCheck": "skipped"}
    expected = entry.get("durationMs") or data.get("durationMs")
    if expected and duration_ms:
        ratio = abs(float(expected) - float(duration_ms)) / max(float(expected), 1.0)
        checks["durationDeltaRatio"] = round(ratio, 4)
        checks["versionCheck"] = "checked"
        if ratio > VERSION_DURATION_RATIO:
            checks["versionCheck"] = "rejected"
            checks["reason"] = "duration-mismatch"
            return False, checks

    count = len(ref_lines)
    if count and duration_ms:
        per_line = float(duration_ms) / 1000.0 / count
        checks["secondsPerLine"] = round(per_line, 2)
        checks["versionCheck"] = "checked"
        if per_line < VERSION_MIN_SEC_PER_LINE or per_line > VERSION_MAX_SEC_PER_LINE:
            checks["versionCheck"] = "rejected"
            checks["reason"] = "line-count-implausible"
            return False, checks

    fp = entry.get("audioFingerprint")
    if fp:
        actual = audio_fingerprint(audio_path)
        checks["fingerprintChecked"] = bool(actual)
        if actual:
            checks["fingerprintMatch"] = actual == fp
            checks["versionCheck"] = "checked"
            if actual != fp:
                checks["versionCheck"] = "rejected"
                checks["reason"] = "audio-fingerprint-mismatch"
                return False, checks
    return True, checks


def timing_checks(entry, data, lines, duration_ms, timings):
    """权威时间轴校验（v2.3.0）。返回 (ok, checks)。

    时间轴不通过时只降级时间轴到 VAD 兜底，**绝不拒绝歌词库文本**
    （与 version_checks「版本不一致即拒绝固化文本」口径不同）。
    """
    checks = {"timingCheck": "skipped"}
    if not timings:
        return True, checks
    checks["timingCheck"] = "checked"
    checks["timingCount"] = len(timings)
    if len(timings) != len(lines):
        checks["timingCheck"] = "degraded"
        checks["reason"] = "timing-line-count-mismatch"
        return False, checks
    prev = -1
    for i, t in enumerate(timings):
        a, b = int(t.get("startMs", -1)), int(t.get("endMs", -1))
        if a <= prev or b <= a:
            checks["timingCheck"] = "degraded"
            checks["reason"] = "timing-not-monotonic"
            return False, checks
        prev = a
    if duration_ms and timings[-1]["endMs"] > duration_ms:
        checks["timingCheck"] = "degraded"
        checks["reason"] = "timing-exceeds-duration"
        return False, checks
    fp = entry.get("audioFingerprint")
    if fp:
        checks["timingFingerprintBound"] = True
    anchor = data.get("timingAnchor") or {}
    if anchor:
        i, ms = int(anchor.get("i", -1)), int(anchor.get("ms", 0))
        if 0 <= i < len(timings) and timings[i]["startMs"] != ms:
            checks["timingCheck"] = "degraded"
            checks["reason"] = "timing-anchor-mismatch"
            return False, checks
        checks["timingAnchor"] = anchor
    return True, checks


def load_db(db_dir, title, artist, duration_ms):
    """在随包歌词库中按 title/artist/duration 找最佳条目，返回 (entry, data, checks)。

    v2.2.0 扩库后 entries 可达数十条：按 file 去重、稳定排序（score 相同时按 file），
    保证同一输入恒得同一结果；门槛与加权公式沿用 v2.1.0，不改命中语义。
    """
    index_path = os.path.join(db_dir, "index.json")
    if not os.path.isfile(index_path):
        return None, None, {"indexFound": False}
    try:
        with open(index_path, "r", encoding="utf-8") as handle:
            index = json.load(handle)
    except Exception:
        return None, None, {"indexFound": False, "indexError": True}

    seen = set()
    entries = []
    for entry in index.get("entries") or []:
        key = entry.get("file", "")
        if not key or key in seen:
            continue
        seen.add(key)
        entries.append(entry)
    entries.sort(key=lambda e: str(e.get("file", "")))

    best = None
    best_score = -1.0
    considered = 0
    for entry in entries:
        t = lyrics.title_similarity(entry.get("title", ""), title)
        a = lyrics.artist_similarity(entry.get("artist", ""), artist)
        d = lyrics.duration_score(entry.get("durationMs"), duration_ms)
        if t < 0.82 or (artist and a < 0.6) or d < 0.15:
            continue
        considered += 1
        score = t * 0.55 + a * 0.25 + d * 0.2
        if score > best_score:
            best_score = score
            best = (entry, {
                "titleScore": round(t, 3), "artistScore": round(a, 3),
                "durationScore": round(d, 3), "score": round(score, 4),
            })
    if not best:
        return None, None, {"indexFound": True, "dbMatched": False,
                           "entryCount": len(entries), "considered": considered}

    entry, checks = best
    data_path = os.path.join(db_dir, entry.get("file", ""))
    try:
        with open(data_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return None, None, {"indexFound": True, "dbMatched": True, "dbFileError": data_path}
    checks.update({"indexFound": True, "dbMatched": True, "dbFile": entry.get("file", ""),
                   "entryCount": len(entries), "considered": considered})
    return entry, data, checks


def from_db(db_dir, title, artist, duration_ms, audio_path=""):
    """命中权威歌词库并做版本一致性校验。

    返回 refLines 结果 dict；命中但校验不通过时返回 {'rejected': True, 'checks': ...}，
    由 main 降级兜底，绝不把可能错配的歌词库文本写进 finalUnits。
    """
    entry, data, checks = load_db(db_dir, title, artist, duration_ms)
    if not data:
        return None
    lines, removed = credits.clean_lines("\n".join(data.get("lines") or []), title, artist)
    if not credits.is_usable_lines(lines):
        return None
    ok, vc = version_checks(entry, data, duration_ms, audio_path, lines)
    checks.update(vc)
    checks["lineCount"] = len(lines)
    if not ok:
        return {"rejected": True, "checks": checks, "dbFile": entry.get("file", ""),
                "reason": vc.get("reason", "version-mismatch")}
    result = {
        "refLines": lines,
        "source": "lyrics-db",
        "dbFile": entry.get("file", ""),
        "songTitle": data.get("title", ""),
        "songArtist": data.get("artist", ""),
        "removedLines": removed,
        "checks": checks,
        "attempts": [{"source": "lyrics-db", "file": entry.get("file", ""), "accepted": True}],
    }
    # v2.3.0：可选权威时间轴；校验不通过只清除时间轴并标注降级，文本与 refLines 不变
    db_timings = data.get("timings") or []
    tok, tc = timing_checks(entry, data, lines, duration_ms, db_timings)
    checks.update(tc)
    if tok and db_timings:
        result["timings"] = db_timings
        result["timingChecks"] = tc
        checks["timelineSource"] = "db-timing"
    else:
        checks["timelineSource"] = "vad-align"
        if not tok:
            checks["timingDegradeReason"] = tc.get("reason")
    return result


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
    # v2.2.0 可选：仅用于计算轻量音频指纹，不参与歌词检索
    parser.add_argument("--audio-path", default="")
    args = parser.parse_args()

    db_dir = args.db_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)), "lyrics-db")
    title, artist = args.title.strip(), args.artist.strip()
    try:
        picked = from_db(db_dir, title, artist, args.duration_ms, args.audio_path)
        rejection = None
        if picked and picked.get("rejected"):
            rejection = picked
            emit({"type": "log", "level": "warn",
                  "message": "歌词库命中但版本一致性校验不通过（%s），拒绝固化并降级三源：%s"
                             % (rejection.get("reason"), json.dumps(rejection.get("checks"), ensure_ascii=False))})
            picked = None
        if picked:
            emit({"type": "log", "level": "info",
                  "message": "命中随包歌词库 %s（%d 行）" % (picked["dbFile"], len(picked["refLines"]))})
        else:
            emit({"type": "log", "level": "info", "message": "歌词库未命中或被拒绝，走客户端兜底三源"})
            picked = from_fallback(title, artist, args.duration_ms)

        if not picked:
            emit({"type": "result", "ok": False,
                  "error": "版本不一致且兜底源无可用歌词" if rejection else "歌词库与兜底三源均无可用歌词",
                  "checks": rejection.get("checks", {}) if rejection else {}})
            return
        if rejection:
            # 可选诊断字段：NDJSON result 协议不变，js/pipeline.js 无需改动
            picked["checks"]["dbRejected"] = rejection.get("checks", {})
        emit({"type": "result", "ok": True, **picked})
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()
