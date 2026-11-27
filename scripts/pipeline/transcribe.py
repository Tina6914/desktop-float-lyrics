"""ASR 阶段（独立进程，faster-whisper / ctranslate2）

用法：python -u transcribe.py --audio <input> --model small --download-root <dir> --duration-ms 120000
输出：逐行 JSON 事件（stage / progress / result）
"""

import argparse
import json
import os
import sys
import time
import traceback

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--download-root", default="")
    parser.add_argument("--duration-ms", type=int, default=0)
    args = parser.parse_args()

    started = time.time()
    try:
        emit({"type": "stage", "stage": "transcribe", "message": f"加载 faster-whisper 模型（{args.model}）", "percent": 0.02})
        from faster_whisper import WhisperModel

        try:
            model = WhisperModel(
                args.model,
                device="cpu",
                compute_type="int8",
                download_root=args.download_root or None,
            )
        except Exception as online_error:  # noqa: BLE001
            emit(
                {
                    "type": "log",
                    "level": "warn",
                    "message": f"在线加载模型失败，尝试离线缓存：{type(online_error).__name__}: {online_error}",
                }
            )
            model = WhisperModel(
                args.model,
                device="cpu",
                compute_type="int8",
                download_root=args.download_root or None,
                local_files_only=True,
            )
        emit({"type": "stage", "stage": "transcribe", "message": "ASR 识别中", "percent": 0.1})

        segments_iter, info = model.transcribe(
            args.audio,
            language="zh",
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500, "speech_pad_ms": 100},
            beam_size=5,
            condition_on_previous_text=False,
            initial_prompt="以下是普通话歌曲歌词，逐句演唱，可能包含重复的副歌。",
        )

        total = float(getattr(info, "duration", 0) or 0) or (args.duration_ms / 1000.0 if args.duration_ms else 0)
        segments = []
        for seg in segments_iter:
            text = (seg.text or "").strip()
            if not text:
                continue
            segments.append({"start": round(float(seg.start), 2), "end": round(float(seg.end), 2), "text": text})
            if len(segments) % 5 == 0:
                emit(
                    {
                        "type": "progress",
                        "stage": "transcribe",
                        "message": f"ASR 已识别 {len(segments)} 句",
                        "percent": min(0.95, seg.end / total) if total else 0,
                    }
                )

        if not segments:
            raise RuntimeError("ASR 未识别到任何有效句子")

        emit(
            {
                "type": "result",
                "ok": True,
                "segments": segments,
                "language": info.language,
                "elapsed": round(time.time() - started, 1),
            }
        )
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": f"{type(exc).__name__}: {exc}"})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()