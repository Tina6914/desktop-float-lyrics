"""L1 短句切分（v2.1.0 歌词库驱动识别逻辑，T2 VAD 对齐；v2.2.0 T2.5 句内能量峰细分，独立进程 / NDJSON）

用法：
  python -u segment.py --audio <vocals.wav|原音频> --lines <refLines.json> --out <cuts.json>

T2：在人声 wav 上用能量包络检测人声活跃段（纯 wave + numpy，不引入新依赖），
把活跃段按序与 refLines 对齐（N 段 ↔ N 行，段数不足在段内按字符数比例补全），
段边界直接作为每句短句的时间轴；不再用整段「字符比例摊分」的近似时间轴（实验漂移
中位数 -4 行）。输出 cuts 单调、无重叠、end > start。

v2.2.0 T2.5：段内需分出多行时，不再只用字符数比例，而是在比例边界附近用能量包络
局部低谷（句间停顿）校正边界；只有低谷显著且不会破坏单调性时才采纳，否则回退比例切分。
零新依赖、ASR 仍 off、5 分钟上限不变；cuts 契约与两条退化路径原样保留，
align 增加可选细分标识（refine / refinedBoundaries）。

v2.4.0：VAD 兜底硬化（无随包库曲目对齐差、出现 1 秒句）——
  ① 短于最小句时长的 VAD 碎段先并入最近的邻段（咳嗽/鼓点不再独占一句）；
  ② 行数分配由「只看段时长」改为双因素（段时长 × 已分配行字数权重）；
  ③ 段内细分后强制最小句时长 1.2 s，不足则向同段余量最大的邻句重分配，
     仍偏短的句子占用紧随的静音（绝不与下一句重叠）；
  ④ 能量细分窗口由 ±0.8 s 放宽到 ±35% 段长。
  `--timings`（db-timing）与 `no-vad-fallback` 两段比例退化路径原样保留。

result 事件：{type:'result', ok, cuts, vadSegments, align, elapsed}
"""

import argparse
import json
import os
import sys
import time
import traceback
import wave

import numpy as np

# v2.4.0（R2 兜底硬化）：段内细分窗口占比、最小句时长
REFINE_WINDOW_RATIO = 0.35
MIN_LINE_SEC = 1.2


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def read_wav_mono(path):
    with wave.open(path, "rb") as handle:
        rate = handle.getframerate()
        channels = handle.getnchannels()
        sampwidth = handle.getsampwidth()
        raw = handle.readframes(handle.getnframes())
    if sampwidth != 2:
        raise RuntimeError("仅支持 16-bit PCM wav，实际 sampwidth=%d" % sampwidth)
    data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        usable = (len(data) // channels) * channels
        data = data[:usable].reshape(-1, channels).mean(axis=1)
    return data, rate


def detect_vad(data, rate):
    """20ms 帧 RMS 能量包络 → 人声活跃段；自适应阈值 + 去毛刺 + 合并短间隙。"""
    hop = max(1, int(rate * 0.02))
    frames = len(data) // hop
    if frames < 5:
        return [], {"reason": "audio-too-short"}
    grid = data[: frames * hop].reshape(frames, hop)
    rms = np.sqrt((grid * grid).mean(axis=1) + 1e-12)
    noise = float(np.percentile(rms, 20))
    peak = float(np.percentile(rms, 95))
    threshold = max(noise * 2.5, peak * 0.08, 0.002)
    active = rms > threshold

    # 开运算：丢掉 <120ms 的孤立活跃块；闭运算：填 <250ms 的静音间隙
    def morph(flags, min_len, fill_gap):
        out = list(flags)
        n = len(out)
        i = 0
        while i < n:
            j = i
            while j < n and out[j] == flags[i]:
                j += 1
            if (j - i) * 0.02 < min_len:
                for k in range(i, j):
                    out[k] = not flags[i] if fill_gap else False
            i = j
        return out

    active = morph(active, 0.12, False)
    active = morph(active, 0.25, True)
    active = morph(active, 0.12, False)

    segments = []
    i = 0
    while i < len(active):
        if not active[i]:
            i += 1
            continue
        j = i
        while j < len(active) and active[j]:
            j += 1
        segments.append([i * hop / rate, j * hop / rate])
        i = j
    # v2.2.0：返回帧能量包络供 T2.5 段内细分使用（不写进 result，避免 NDJSON 体积膨胀）
    return segments, {
        "threshold": round(threshold, 6),
        "noise": round(noise, 6),
        "peak": round(peak, 6),
        "frameMs": 20,
        "frames": frames,
        "rawSegments": len(segments),
    }, rms


def char_weights(line):
    """可视字符数（NFKC 归一后去掉空白），用于段内按比例切分。"""
    import unicodedata

    compact = "".join(unicodedata.normalize("NFKC", str(line or "")).split())
    return max(1, len(compact))


def split_segment(seg, weights):
    """在 VAD 段内部按歌词行字符数比例切开，段边界仍来自真实音频。"""
    total = sum(weights)
    span = seg[1] - seg[0]
    out = []
    cursor = seg[0]
    for idx, w in enumerate(weights):
        end = seg[1] if idx == len(weights) - 1 else cursor + span * w / total
        out.append([cursor, end])
        cursor = end
    return out


def refine_boundaries(seg, weights, rms, frame_sec):
    """T2.5：在字符数比例边界附近，用能量包络局部低谷校正句边界。

    只采纳「显著低谷」（低于窗口均值 0.75 倍）且不会破坏单调性 / 越界的候选；
    找不到就沿用比例边界。返回 (切分对, 采纳的低谷边界数)。
    """
    base = split_segment(seg, weights)
    if rms is None or len(rms) < 8 or len(base) < 2:
        return base, 0
    start_f = max(0, int(seg[0] / frame_sec))
    end_f = min(len(rms), int(seg[1] / frame_sec))
    if end_f - start_f < 8:
        return base, 0
    smooth = np.convolve(rms[start_f:end_f], np.ones(5) / 5.0, mode="same")
    span = seg[1] - seg[0]
    # v2.4.0：校正窗口由「最多 ±0.8s」放宽到 ±35% 段长（R2 兜底硬化 ③），
    # 两句连唱、段过短时原窗口够不到真实边界；仍只采纳显著低谷，且清洗时强制单调。
    win = max(3, int(span * REFINE_WINDOW_RATIO / frame_sec))
    bounds = []
    refined = 0
    for pair in base[:-1]:
        edge = pair[1]
        center = int((edge - seg[0]) / frame_sec)
        lo = max(1, center - win)
        hi = min(len(smooth) - 1, center + win)
        if hi <= lo:
            bounds.append(edge)
            continue
        local = smooth[lo:hi]
        k = int(np.argmin(local)) + lo
        cand = seg[0] + k * frame_sec
        if smooth[k] < float(np.mean(local)) * 0.75 and seg[0] + 0.15 < cand < seg[1] - 0.15:
            bounds.append(cand)
            refined += 1
        else:
            bounds.append(edge)
    # 强制单调递增、段内、每段最短 0.1s
    cleaned = []
    prev = seg[0]
    remaining = len(bounds)
    for idx, b in enumerate(bounds):
        upper = seg[1] - 0.1 * (remaining - idx)
        b = min(max(b, prev + 0.1), upper)
        cleaned.append(b)
        prev = b
    out = []
    cursor = seg[0]
    for b in cleaned + [seg[1]]:
        out.append([cursor, b])
        cursor = b
    return out, refined


def enforce_min_duration(pairs, min_sec=MIN_LINE_SEC, max_iter=20):
    """v2.4.0：把 <最小句时长 的短句向同段内余量最大的邻句借时间。

    只在同一 VAD 段内借（段间是静音，跨段借会把句子拖进静音里）；
    借出方的余量（时长 − min_sec）不足时不借，宁可留短句也不破坏真实边界。
    返回 (切分对, 被调整的短句数)。
    """
    n = len(pairs)
    if n < 2:
        return pairs, 0
    fixed = 0
    for _ in range(max_iter):
        changed = False
        for i in range(n):
            dur = pairs[i][1] - pairs[i][0]
            if dur >= min_sec - 1e-9:
                continue
            need = min_sec - dur
            best, best_surplus = -1, 0.0
            for j in (i - 1, i + 1):
                if 0 <= j < n:
                    surplus = (pairs[j][1] - pairs[j][0]) - min_sec
                    if surplus > best_surplus:
                        best, best_surplus = j, surplus
            if best < 0:
                continue
            take = min(need, best_surplus)
            if take <= 0:
                continue
            if best < i:
                pairs[i][0] -= take
                pairs[i - 1][1] -= take
            else:
                pairs[i][1] += take
                pairs[i + 1][0] += take
            fixed += 1
            changed = True
        if not changed:
            break
    return pairs, fixed


def merge_short_segments(segs, min_sec=MIN_LINE_SEC):
    """v2.4.0：把短于最小句时长的 VAD 碎段并入最近的邻段。

    咳嗽 / 鼓点 / 门限抖动会切出 0.1–0.6 s 的碎段；段数与行数相当时这类碎段会
    独占一行，`enforce_min_duration` 在「单句段」里无邻句可借，于是出现 1 秒句。
    这里先按「与相邻段间隙更小者」合并，合并后的段再参与行数分配。
    """
    n = len(segs)
    i = 0
    while i < len(segs) and len(segs) > 1:
        if segs[i][1] - segs[i][0] >= min_sec:
            i += 1
            continue
        left_gap = segs[i][0] - segs[i - 1][1] if i > 0 else None
        right_gap = segs[i + 1][0] - segs[i][1] if i + 1 < len(segs) else None
        if left_gap is None:
            segs[i] = [segs[i][0], segs[i + 1][1]]
            del segs[i + 1]
        elif right_gap is None:
            segs[i - 1] = [segs[i - 1][0], segs[i][1]]
            del segs[i]
            i = max(0, i - 1)
        elif left_gap <= right_gap:
            segs[i - 1] = [segs[i - 1][0], segs[i][1]]
            del segs[i]
            i = max(0, i - 1)
        else:
            segs[i] = [segs[i][0], segs[i + 1][1]]
            del segs[i + 1]
    return segs, n - len(segs)


def stretch_short_cuts(cuts, duration, min_sec=MIN_LINE_SEC):
    """v2.4.0：兜底保证单句不短于 min_sec——不够就占用紧随其后的静音，绝不与下一句重叠。"""
    fixed = 0
    for i, cut in enumerate(cuts):
        dur = cut["end"] - cut["start"]
        if dur >= min_sec - 1e-9:
            continue
        limit = cuts[i + 1]["start"] if i + 1 < len(cuts) else (duration or cut["start"] + min_sec)
        if duration:
            limit = min(limit, duration)
        target = round(min(limit, cut["start"] + min_sec), 2)
        if target > cut["end"]:
            cut["end"] = target
            fixed += 1
    return cuts, fixed


def align_to_lines(segments, lines, duration, rms=None, frame_sec=0.02):
    """N 段 ↔ N 行：段多则合并间隔最小相邻段；段少则在段内按权重补全。

    v2.2.0：段内多行时优先用 T2.5 能量低谷细分，退化时仍用字符数比例。
    v2.4.0：碎段先并入邻段；分配改为双因素（段时长 × 已分配行字数权重）；
            段内细分后再做最小句时长（1.2 s）重分配，并对仍偏短的句子做静音占用兜底。
    """
    n = len(lines)
    if not segments:
        cuts = proportional(lines, 0.0, duration or n * 4.0)
        return cuts, {"mode": "no-vad-fallback", "vadSegments": 0, "lines": n,
                      "refine": "none", "refinedBoundaries": 0,
                      "allocationMode": "none", "minLineFixed": 0}

    segs, merged_short = merge_short_segments([list(s) for s in segments])
    while len(segs) > n:
        gaps = [segs[k + 1][0] - segs[k][1] for k in range(len(segs) - 1)]
        k = int(np.argmin(gaps))
        segs[k] = [segs[k][0], segs[k + 1][1]]
        del segs[k + 1]

    # 每段至少分配 1 行；v2.4.0 双因素：贪心给「每字可分到的时长」最大的段补行，
    # 即 (段时长 / 该段已分配行的字数权重和)，短段不会再被塞满短句。
    weights = [char_weights(x) for x in lines]
    allocation = [1] * len(segs)
    while sum(allocation) < n:
        cursor = 0
        cursors = []
        for count in allocation:
            cursors.append(cursor)
            cursor += count
        scores = []
        for k, seg in enumerate(segs):
            used = sum(weights[cursors[k]: cursors[k] + allocation[k]]) or 1
            span = seg[1] - seg[0]
            scores.append(span / used if cursors[k] + allocation[k] <= n else 0.0)
        k = int(np.argmax(scores))
        allocation[k] += 1

    expanded = []
    refined_total = 0
    min_fixed = 0
    cursor = 0
    for seg, count in zip(segs, allocation):
        pairs, refined = refine_boundaries(seg, weights[cursor : cursor + count], rms, frame_sec)
        pairs, fixed = enforce_min_duration(pairs)
        expanded.extend(pairs)
        refined_total += refined
        min_fixed += fixed
        cursor += count

    cuts = []
    for i, (line, pair) in enumerate(zip(lines, expanded)):
        start, end = float(pair[0]), float(pair[1])
        if end <= start:
            end = start + 0.1
        cuts.append({"i": i, "start": round(start, 2), "end": round(end, 2), "ref": line})
    cuts, stretched = stretch_short_cuts(cuts, duration)
    return cuts, {"mode": "vad-align", "vadSegments": len(segments), "lines": n,
                  "allocation": allocation, "allocationMode": "two-factor",
                  "refine": "energy-peak" if refined_total else "proportional",
                  "refinedBoundaries": refined_total, "minLineFixed": min_fixed,
                  "mergedShortSegments": merged_short, "stretchedShortCuts": stretched}


def proportional(lines, start, end):
    weights = [char_weights(x) for x in lines]
    total = sum(weights)
    cuts = []
    cursor = start
    span = max(0.1, end - start)
    for i, line in enumerate(lines):
        nxt = end if i == len(lines) - 1 else cursor + span * weights[i] / total
        cuts.append({"i": i, "start": round(cursor, 2), "end": round(nxt, 2), "ref": line})
        cursor = nxt
    return cuts


def load_lines(path):
    with open(path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    if isinstance(payload, dict):
        # 兼容 lyrics-source 的 refLines、本阶段 cuts.json 与随包歌词库数据文件的 lines
        payload = payload.get("refLines") or payload.get("lines") or []
    return [str(x) for x in payload if str(x).strip()]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--lines", required=True)
    parser.add_argument("--out", default="")
    parser.add_argument("--duration-ms", type=int, default=0)
    # v2.3.0：可选权威时间轴（发布侧预生成），有则直接产出 cuts，无则沿用 T2.5 VAD
    parser.add_argument("--timings", default="")
    args = parser.parse_args()

    started = time.time()
    try:
        lines = load_lines(args.lines)
        if not lines:
            raise RuntimeError("refLines 为空，无法切分短句")
        duration = args.duration_ms / 1000.0 if args.duration_ms else 0.0
        db_timings = []
        if args.timings and os.path.isfile(args.timings):
            with open(args.timings, "r", encoding="utf-8") as handle:
                payload = json.load(handle)
            db_timings = payload.get("timings") if isinstance(payload, dict) else payload
            db_timings = db_timings or []
        if db_timings and len(db_timings) == len(lines):
            emit({"type": "stage", "stage": "segment", "message": "权威时间轴查表（db-timing）", "percent": 0.05})
            cuts = []
            ok = True
            prev = -1.0
            for i, (line, t) in enumerate(zip(lines, db_timings)):
                start = round(float(t["startMs"]) / 1000.0, 2)
                end = round(float(t["endMs"]) / 1000.0, 2)
                if start <= prev or end <= start or (duration and end > duration + 0.01):
                    ok = False
                    break
                prev = start
                cuts.append({"i": i, "start": start, "end": end, "ref": line})
            if ok and len(cuts) == len(lines):
                align = {"mode": "db-timing", "vadSegments": 0, "lines": len(lines),
                         "refine": "none", "refinedBoundaries": 0}
                segments, vad_info = [], {}
                emit({"type": "log", "level": "info",
                      "message": "权威时间轴直接产出 %d 个短句（db-timing）" % len(cuts)})
                if args.out:
                    with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
                        json.dump({"cuts": cuts, "vadSegments": segments, "align": align}, handle, ensure_ascii=False, indent=2)
                emit({"type": "result", "ok": True, "cuts": cuts, "vadSegments": segments,
                      "align": align, "vad": {}, "elapsed": round(time.time() - started, 1)})
                return
            emit({"type": "log", "level": "warn", "message": "时间轴校验不通过，降级 T2.5 VAD 兜底"})
        emit({"type": "stage", "stage": "segment", "message": "检测人声活跃段（T2.5 VAD 对齐 + 句内能量峰细分）", "percent": 0.05})
        data, rate = read_wav_mono(args.audio)
        duration = args.duration_ms / 1000.0 if args.duration_ms else len(data) / rate
        segments, vad_info, rms = detect_vad(data, rate)
        cuts, align = align_to_lines(segments, lines, duration, rms=rms, frame_sec=0.02)
        emit({"type": "log", "level": "info",
              "message": "VAD 活跃段 %d 个，对齐为 %d 个短句（%s，细分 %s / %d 个边界）"
                         % (len(segments), len(cuts), align.get("mode"), align.get("refine"), align.get("refinedBoundaries", 0))})
        if args.out:
            with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
                json.dump({"cuts": cuts, "vadSegments": segments, "align": align}, handle, ensure_ascii=False, indent=2)
        emit({"type": "result", "ok": True, "cuts": cuts, "vadSegments": segments,
              "align": align, "vad": vad_info, "elapsed": round(time.time() - started, 1)})
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()
