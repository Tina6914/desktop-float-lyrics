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
import re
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
# v2.4.0 L1 本地 .lrc 通道：标签解析与离线留白口径（P0-4 / P0-5）
LRC_TAG_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
LOCAL_LRC_GAP_MS = 250
LOCAL_LRC_MIN_INTERVAL_MS = 700
LOCAL_LRC_HARD_GAP_MS = 50
# L1 直接用 .lrc 自带行做 refLines，故对「标签：值」型制作信息行做一次更强的兜底，
# 只认冒号前的英文角色词（credits 的通用规则对超长英文制作行会放行）
LRC_CREDIT_LABEL_RE = re.compile(
    r"^(lyrics?|composed?|composer|published?|mixing|mixed|mastered?|produced?|"
    r"executive producer|recorded?|recorded at|vocals?|background vocals?|"
    r"additional vocal\w*|vocal engineer|repertoire\w*|arranged?|written)\b", re.I)
LRC_CREDIT_SPLIT_RE = re.compile(r"^([^：:]{1,30})[：:]")
# v2.4.1：L1 实测（曲库 91 首）暴露的两类残留，credits 的「标签 ≤12 字 + 词表」口径拦不住：
#   1) 超长制作标签（作词 : 一长串英文作者 / 人声编辑 Vocal Editor：… / 营销 : 索尼音乐…）；
#   2) 只唱一两句的嘉宾行（"李晨：" "郑恺：" "AB+郑恺："）——credits 的 ROLE_PREFIX_RE 只认
#      女/男/合/童/齐/和声/合唱，真人名会原样变成 0.5 s 的闪句。
LRC_CREDIT_ZH_WORDS = (
    "词", "曲", "编曲", "改编", "制作", "监制", "出品", "混音", "母带", "录音", "人声",
    "配唱", "和声", "合声", "营销", "发行", "统筹", "企划", "文案", "设计", "封面", "导演",
    "版权", "乐团", "乐队", "吉他", "贝斯", "鼓", "打击乐", "弦乐", "钢琴", "键盘", "管乐",
    "MV", "OP", "SP", "ISRC",
)
# 冒号后必须有内容（纯「角色/人名：」由下面的 SPEAKER 规则单独处理）
LRC_CREDIT_ZH_RE = re.compile(r"^\s*([^：:]{1,30})[：:]\s*\S")
# 「人名：」独立成行（冒号后为空、前缀无空格）：演唱者标记，不是歌词
LRC_SPEAKER_ONLY_RE = re.compile(r"^[^\s：:]{1,20}\s*[：:]$")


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
    # v2.4.0：相邻句间隙校验（紧贴会让渲染层没有淡出窗口），间隙为负即重叠，直接降级
    gaps = [int(timings[i]["startMs"]) - int(timings[i - 1]["endMs"]) for i in range(1, len(timings))]
    if gaps:
        checks["minGapMs"] = min(gaps)
        checks["tightBoundaries"] = sum(1 for g in gaps if g <= 0)
        if min(gaps) < 0:
            checks["timingCheck"] = "degraded"
            checks["reason"] = "timing-overlap"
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


def find_local_lrc(audio_path):
    """在同目录找同名 .lrc（v2.4.0 L1 本地权威通道）。

    先按文件名精确匹配（忽略大小写），再按 NFKC 归一 + 去空白比较
    （曲库里「知己（国语版）.lrc」对「知己 (国语版).mp3」这种全/半角差异）。
    """
    if not audio_path:
        return ""
    folder = os.path.dirname(os.path.abspath(audio_path))
    stem = os.path.splitext(os.path.basename(audio_path))[0]
    try:
        names = sorted(os.listdir(folder))
    except Exception:  # noqa: BLE001
        return ""
    exact = [n for n in names if n.lower() == (stem + ".lrc").lower()]
    if exact:
        return os.path.join(folder, exact[0])
    target = credits.norm_text(stem)
    # 曲库常见命名：音频「歌名-歌手.mp3」配「歌名.lrc」，故除全等外还允许 .lrc 名被音频名包含，
    # 并列时取最长者（越长越具体），过短的 .lrc 名（1 个字）不参与，避免误配。
    loose = []
    for name in names:
        if not name.lower().endswith(".lrc"):
            continue
        lrc_norm = credits.norm_text(os.path.splitext(name)[0])
        if len(lrc_norm) < 2:
            continue
        if lrc_norm == target or lrc_norm in target:
            loose.append((len(lrc_norm), name))
    if loose:
        loose.sort(key=lambda x: (-x[0], x[1]))
        return os.path.join(folder, loose[0][1])
    return ""


def read_text_any(path):
    """.lrc 常见 UTF-8(BOM) / GBK 两种编码；先 utf-8-sig，失败再 gbk。"""
    with open(path, "rb") as handle:
        raw = handle.read()
    for encoding in ("utf-8-sig", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def parse_lrc_items(text):
    """解析 LRC 为 [{ms, text}]，按时间稳定排序；无时间标签的行（元数据）自然被跳过。"""
    items = []
    for raw in str(text or "").replace("\r\n", "\n").split("\n"):
        line = raw.lstrip("\ufeff").strip()
        if not line:
            continue
        tags = list(LRC_TAG_RE.finditer(line))
        if not tags:
            continue
        body = LRC_TAG_RE.sub("", line).strip()
        for match in tags:
            mm, ss, frac = int(match.group(1)), int(match.group(2)), match.group(3) or "0"
            items.append({"ms": mm * 60000 + ss * 1000 + int((frac + "000")[:3]), "text": body})
    items.sort(key=lambda x: x["ms"])
    return items


def lrc_extra_removal_reason(text):
    """L1 专用二次清洗：返回剔除原因串（'' 表示保留）。

    只作用于 L1（.lrc 自带行直接当 refLines），不动 credits.clean_lines 的通用口径，
    避免影响随包歌词库（库文本 + timings 成对，误删一行会让时间轴整条降级）。
    """
    stripped = str(text or "").strip()
    if not stripped:
        return "empty"
    # 「李晨：」「AB+郑恺：」这类演唱者标记行（冒号后为空）
    if LRC_SPEAKER_ONLY_RE.match(stripped) and len(stripped) <= 22:
        return "speaker-label"
    match = LRC_CREDIT_ZH_RE.match(stripped)
    # 长作者列表行（"作曲 : A/B/C/…"）可达 200+ 字符，故总长上限放到 400；
    # 真正的判据是「冒号前 ≤30 字的标签命中制作词表」。
    if match and len(stripped) < 400:
        label = match.group(1).strip()
        if any(word in label for word in LRC_CREDIT_ZH_WORDS):
            return "credit-label-zh"
        # 「Lyrics by：…」「Composed by：…」这类超长英文制作行（credits 通用规则会放行）
        if LRC_CREDIT_LABEL_RE.match(label):
            return "credit-label-en"
    return ""


def clean_lrc_items(items, title, artist):
    """复用 credits 的清洗口径：先整份清洗取保留行，再按顺序回填到带时间标签的条目上。"""
    texts = [item["text"] for item in items]
    kept, removed = credits.clean_lines("\n".join(texts), title, artist)
    kept_norms = [credits.norm_text(x) for x in kept]
    out = []
    cursor = 0
    seen_ms = set()
    for item in items:
        if not item["text"]:
            continue
        norm = credits.norm_text(item["text"])
        if cursor < len(kept_norms) and norm == kept_norms[cursor]:
            cursor += 1
            reason = lrc_extra_removal_reason(kept[cursor - 1])
            if reason:
                removed.append({"line": kept[cursor - 1], "reason": reason})
                continue
            # 同毫秒多标签（重复行）：只保留第一条，保证 startMs 严格递增
            if item["ms"] in seen_ms:
                removed.append({"line": kept[cursor - 1], "reason": "duplicate-timestamp"})
                continue
            seen_ms.add(item["ms"])
            out.append({"ms": item["ms"], "text": kept[cursor - 1]})
    return out, removed, kept


def build_local_timings(items, duration_ms):
    """L1 时间轴：起点取标签，终点取「下一标签 − 250 ms」（P0-5 的离线留白口径）。

    相邻标签间隔 <700 ms（快歌连句）时改为 50 ms 硬留白，避免出现负时长；
    末行取 `durationMs − 250`，拿不到时长时给 4 s。
    """
    out = []
    for i, item in enumerate(items):
        start = int(item["ms"])
        if i + 1 < len(items):
            nxt = int(items[i + 1]["ms"])
            gap = LOCAL_LRC_GAP_MS if (nxt - start) >= LOCAL_LRC_MIN_INTERVAL_MS else LOCAL_LRC_HARD_GAP_MS
            end = nxt - gap
        else:
            end = int(duration_ms - LOCAL_LRC_GAP_MS) if duration_ms else start + 4000
        if end <= start:
            end = start + 100
        if duration_ms and end > duration_ms:
            end = int(duration_ms)
        out.append({"startMs": start, "endMs": int(end)})
    return out


def local_lrc_checks(items, timings, duration_ms):
    """L1 可用性校验：行数、时长覆盖、每秒行数合理性、时间轴单调。"""
    checks = {"indexFound": False, "dbMatched": False, "lrcFound": True,
              "lineCount": len(timings), "lrcTags": len(items),
              "localGapMs": LOCAL_LRC_GAP_MS}
    if len(timings) < 3 or not credits.is_usable_lines([x["text"] for x in items]):
        checks["reason"] = "lrc-too-few-lines"
        return False, checks
    last_start = timings[-1]["startMs"]
    if duration_ms:
        checks["durationDeltaRatio"] = round(abs(duration_ms - last_start) / float(duration_ms), 4)
        checks["secondsPerLine"] = round(duration_ms / 1000.0 / len(timings), 2)
        if last_start > duration_ms + 2000 or last_start < duration_ms * 0.5:
            checks["reason"] = "lrc-duration-mismatch"
            return False, checks
        if checks["secondsPerLine"] < VERSION_MIN_SEC_PER_LINE or checks["secondsPerLine"] > VERSION_MAX_SEC_PER_LINE:
            checks["reason"] = "lrc-line-count-implausible"
            return False, checks
    if any(timings[i]["startMs"] <= timings[i - 1]["startMs"] for i in range(1, len(timings))):
        checks["reason"] = "lrc-not-monotonic"
        return False, checks
    gaps = [timings[i]["startMs"] - timings[i - 1]["endMs"] for i in range(1, len(timings))]
    checks["minGapMs"] = min(gaps) if gaps else None
    checks["tightBoundaries"] = sum(1 for g in gaps if g <= 0)
    return True, checks


def from_local_lrc(audio_path, title, artist, duration_ms):
    """v2.4.0 L1：曲库同名 .lrc 的本地权威通道（文本 + 时间轴，离线，不访问网络）。

    命中并校验通过即直接产出 refLines + timings；未命中 / 校验不通过返回 None
    （或 {'rejected': True, ...} 供 main 记录降级原因），由调用方继续走三源兜底。
    """
    path = find_local_lrc(audio_path)
    if not path:
        return None
    try:
        items, removed, _ = clean_lrc_items(parse_lrc_items(read_text_any(path)), title, artist)
    except Exception:  # noqa: BLE001
        return {"rejected": True, "checks": {"lrcFound": True, "reason": "lrc-parse-error"},
                "dbFile": "", "lrcFile": os.path.basename(path)}
    if not items:
        return {"rejected": True, "checks": {"lrcFound": True, "reason": "lrc-empty"},
                "dbFile": "", "lrcFile": os.path.basename(path)}
    timings = build_local_timings(items, duration_ms)
    ok, checks = local_lrc_checks(items, timings, duration_ms)
    if not ok:
        return {"rejected": True, "checks": checks, "dbFile": "",
                "lrcFile": os.path.basename(path), "reason": checks.get("reason")}
    checks["timelineSource"] = "local-lrc"
    return {
        "refLines": [x["text"] for x in items],
        "source": "local-lrc",
        "dbFile": "",
        "lrcFile": os.path.basename(path),
        "songTitle": title,
        "songArtist": artist,
        "removedLines": removed,
        "checks": checks,
        "attempts": [{"source": "local-lrc", "file": os.path.basename(path), "accepted": True}],
        "timings": timings,
        "timingChecks": {"timingCheck": "checked", "timingCount": len(timings),
                         "localGapMs": LOCAL_LRC_GAP_MS},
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
            # v2.4.0 L1：先试曲库同名 .lrc（本地权威通道，离线），再退客户端三源
            emit({"type": "log", "level": "info",
                  "message": "歌词库未命中或被拒绝，尝试本地同名 .lrc"})
            picked = from_local_lrc(args.audio_path, title, artist, args.duration_ms)
            if picked and picked.get("rejected"):
                emit({"type": "log", "level": "warn",
                      "message": "本地 .lrc 不可用（%s），降级三源：%s"
                                 % (picked.get("reason"), json.dumps(picked.get("checks"), ensure_ascii=False))})
                picked = None
            if picked:
                emit({"type": "log", "level": "info",
                      "message": "命中本地 lrc %s（%d 行，时间轴 local-lrc）"
                                 % (picked.get("lrcFile"), len(picked["refLines"]))})
            else:
                emit({"type": "log", "level": "info", "message": "本地 .lrc 未命中，走客户端兜底三源"})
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
