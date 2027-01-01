"""L1 短句切分（v2.1.0 歌词库驱动识别逻辑，T2 VAD 对齐，独立进程 / NDJSON）

用法：
  python -u segment.py --audio <vocals.wav|原音频> --lines <refLines.json> --out <cuts.json>

T2：在人声 wav 上用能量包络检测人声活跃段（纯 wave + numpy，不引入新依赖），
把活跃段按序与 refLines 对齐（N 段 ↔ N 行，段数不足在段内按字符数比例补全），
段边界直接作为每句短句的时间轴；不再用整段「字符比例摊分」的近似时间轴（实验漂移
中位数 -4 行）。输出 cuts 单调、无重叠、end > start。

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
    return segments, {
        "threshold": round(threshold, 6),
        "noise": round(noise, 6),
        "peak": round(peak, 6),
        "frameMs": 20,
        "frames": frames,
        "rawSegments": len(segments),
    }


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


def align_to_lines(segments, lines, duration):
    """N 段 ↔ N 行：段多则合并间隔最小相邻段；段少则在段内按权重补全。"""
    n = len(lines)
    if not segments:
        cuts = proportional(lines, 0.0, duration or n * 4.0)
        return cuts, {"mode": "no-vad-fallback", "vadSegments": 0, "lines": n}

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
    cursor = 0
    for seg, count in zip(segs, allocation):
        expanded.extend(split_segment(seg, weights[cursor : cursor + count]))
        cursor += count

    cuts = []
    for i, (line, pair) in enumerate(zip(lines, expanded)):
        start, end = float(pair[0]), float(pair[1])
        if end <= start:
            end = start + 0.1
        cuts.append({"i": i, "start": round(start, 2), "end": round(end, 2), "ref": line})
    return cuts, {"mode": "vad-align", "vadSegments": len(segments), "lines": n, "allocation": allocation}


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
    args = parser.parse_args()

    started = time.time()
    try:
        lines = load_lines(args.lines)
        if not lines:
            raise RuntimeError("refLines 为空，无法切分短句")
        emit({"type": "stage", "stage": "segment", "message": "检测人声活跃段（T2 VAD 对齐）", "percent": 0.05})
        data, rate = read_wav_mono(args.audio)
        duration = args.duration_ms / 1000.0 if args.duration_ms else len(data) / rate
        segments, vad_info = detect_vad(data, rate)
        cuts, align = align_to_lines(segments, lines, duration)
        emit({"type": "log", "level": "info",
              "message": "VAD 活跃段 %d 个，对齐为 %d 个短句（%s）" % (len(segments), len(cuts), align.get("mode"))})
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
