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
    # 校正窗口：最多 ±0.8s，且不超过段时长的 1/4
    win = max(3, int(min(0.8, span / 4.0) / frame_sec))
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


def align_to_lines(segments, lines, duration, rms=None, frame_sec=0.02):
    """N 段 ↔ N 行：段多则合并间隔最小相邻段；段少则在段内按权重补全。

    v2.2.0：段内多行时优先用 T2.5 能量低谷细分，退化时仍用字符数比例。
    """
    n = len(lines)
    if not segments:
        cuts = proportional(lines, 0.0, duration or n * 4.0)
        return cuts, {"mode": "no-vad-fallback", "vadSegments": 0, "lines": n,
                      "refine": "none", "refinedBoundaries": 0}

    segs = [list(s) for s in segments]
    while len(segs) > n:
        gaps = [segs[k + 1][0] - segs[k][1] for k in range(len(segs) - 1)]
        k = int(np.argmin(gaps))
        segs[k] = [segs[k][0], segs[k + 1][1]]
        del segs[k + 1]

    # 每段至少分配 1 行；把剩余行按「段时长 / 已分配行数」最大者逐个补进去
    allocation = [1] * len(segs)
    while sum(allocation) < n:
        k = int(np.argmax([(segs[i][1] - segs[i][0]) / allocation[i] for i in range(len(segs))]))
        allocation[k] += 1
    weights = [char_weights(x) for x in lines]
    expanded = []
    refined_total = 0
    cursor = 0
    for seg, count in zip(segs, allocation):
        pairs, refined = refine_boundaries(seg, weights[cursor : cursor + count], rms, frame_sec)
        expanded.extend(pairs)
        refined_total += refined
        cursor += count

    cuts = []
    for i, (line, pair) in enumerate(zip(lines, expanded)):
        start, end = float(pair[0]), float(pair[1])
        if end <= start:
            end = start + 0.1
        cuts.append({"i": i, "start": round(start, 2), "end": round(end, 2), "ref": line})
    return cuts, {"mode": "vad-align", "vadSegments": len(segments), "lines": n,
                  "allocation": allocation, "refine": "energy-peak" if refined_total else "proportional",
                  "refinedBoundaries": refined_total}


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
