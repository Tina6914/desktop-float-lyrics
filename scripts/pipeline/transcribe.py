"""L2 逐短句识别器（v2.1.0 歌词库驱动识别逻辑，独立进程 / NDJSON）

用法：
  python -u transcribe.py --audio <vocals.wav> --cuts <cuts.json> --model medium \
      --download-root <dir> [--max-seconds 240] [--out asr.json]

与旧版（整段 ASR + 普通话提示词 + VAD）的区别：
  - 一次加载 WhisperModel，循环 cuts 切片**逐短句**识别，切片以 numpy 数组传递、不落盘；
  - vad_filter=False，避免短句被整段丢弃；
  - **去掉 initial_prompt**（实验有 10 句出现「歌词，逐句演唱」类泄漏 / 幻觉）；
  - ASR 文本只作「逐句比对的布尔信号」与诊断，不进入展示；
  - --max-seconds 为耗时预算，超出即停止并把剩余句标为空，返回 degraded=true（裁定④ ASR 可降级）。

result 事件：{type:'result', ok, asrLines:[{i,asr,elapsedMs}], degraded, elapsed}
"""

import argparse
import json
import os
import sys
import time
import traceback
import wave

import numpy as np

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

TARGET_RATE = 16000


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def read_wav_mono(path):
    with wave.open(path, "rb") as handle:
        rate = handle.getframerate()
        channels = handle.getnchannels()
        sampwidth = handle.getsampwidth()
        raw = handle.readframes(handle.getnframes())
    if sampwidth != 2:
        raise RuntimeError("仅支持 16-bit PCM wav")
    data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        usable = (len(data) // channels) * channels
        data = data[:usable].reshape(-1, channels).mean(axis=1)
    return data, rate


def resample(data, src_rate):
    """线性插值到 16kHz（faster-whisper 期望采样率），不引入新依赖。"""
    if src_rate == TARGET_RATE:
        return data.astype(np.float32)
    length = int(round(len(data) * TARGET_RATE / float(src_rate)))
    if length <= 1:
        return np.zeros(1, dtype=np.float32)
    src_x = np.arange(len(data), dtype=np.float64) / float(src_rate)
    dst_x = np.arange(length, dtype=np.float64) / float(TARGET_RATE)
    return np.interp(dst_x, src_x, data).astype(np.float32)


def slice_audio(data, start, end):
    a = max(0, int(float(start) * TARGET_RATE))
    b = min(len(data), int(float(end) * TARGET_RATE))
    if b <= a:
        return np.zeros(1, dtype=np.float32)
    return data[a:b]


def load_cuts(path):
    with open(path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    cuts = payload.get("cuts") if isinstance(payload, dict) else payload
    return cuts or []


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--cuts", required=True)
    parser.add_argument("--model", default="medium")
    parser.add_argument("--download-root", default="")
    parser.add_argument("--duration-ms", type=int, default=0)
    parser.add_argument("--max-seconds", type=float, default=240.0)
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    started = time.time()
    budget = max(10.0, float(args.max_seconds))
    try:
        cuts = load_cuts(args.cuts)
        if not cuts:
            raise RuntimeError("cuts 为空，无短句可识别")
        data, rate = read_wav_mono(args.audio)
        audio16k = resample(data, rate)
        emit({"type": "stage", "stage": "transcribe", "message": "加载 faster-whisper 模型（%s）" % args.model, "percent": 0.02})
        from faster_whisper import WhisperModel

        try:
            model = WhisperModel(args.model, device="cpu", compute_type="int8",
                                 download_root=args.download_root or None)
        except Exception as online_error:  # noqa: BLE001
            emit({"type": "log", "level": "warn",
                  "message": "在线加载模型失败，尝试离线缓存：%s: %s" % (type(online_error).__name__, online_error)})
            model = WhisperModel(args.model, device="cpu", compute_type="int8",
                                 download_root=args.download_root or None, local_files_only=True)
        emit({"type": "stage", "stage": "transcribe", "message": "逐短句识别中", "percent": 0.1})

        asr_lines = []
        degraded = False
        reason = ""
        total = len(cuts)
        for idx, cut in enumerate(cuts):
            if time.time() - started > budget:
                degraded = True
                reason = "budget-exceeded"
                emit({"type": "log", "level": "warn",
                      "message": "达到 ASR 耗时预算 %.0fs，剩余 %d 句降级为空信号（裁定④）" % (budget, total - idx)})
                for rest in cuts[idx:]:
                    asr_lines.append({"i": rest.get("i", idx), "asr": "", "elapsedMs": 0})
                break
            t0 = time.time()
            chunk = slice_audio(audio16k, cut.get("start", 0), cut.get("end", 0))
            try:
                seg_iter, info = model.transcribe(
                    chunk,
                    language="zh",
                    vad_filter=False,
                    beam_size=5,
                    condition_on_previous_text=False,
                )
                text = " ".join((s.text or "").strip() for s in seg_iter if (s.text or "").strip()).strip()
            except Exception as exc:  # noqa: BLE001
                text = ""
                emit({"type": "log", "level": "warn", "message": "第 %d 句识别失败：%s" % (idx + 1, exc)})
            asr_lines.append({"i": cut.get("i", idx), "asr": text,
                              "elapsedMs": int((time.time() - t0) * 1000)})
            emit({"type": "progress", "stage": "transcribe",
                  "message": "已识别 %d/%d 短句" % (idx + 1, total),
                  "percent": round((idx + 1) / total, 3)})

        if args.out:
            with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
                json.dump({"asrLines": asr_lines, "degraded": degraded, "reason": reason}, handle,
                          ensure_ascii=False, indent=2)
        emit({"type": "result", "ok": True, "asrLines": asr_lines, "degraded": degraded,
              "reason": reason, "model": args.model, "language": "zh",
              "elapsed": round(time.time() - started, 1)})
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()
