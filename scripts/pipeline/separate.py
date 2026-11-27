"""人声分离阶段（独立进程，避免 torch 与 ASR 同进程内存叠加）

用法：python -u separate.py --audio <input> --out <vocals.wav>
输出：逐行 JSON 事件（stage / result），stderr 合并到 stdout 由 worker 过滤。
"""

import argparse
import json
import os
import sys
import time
import traceback
import wave

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="htdemucs")
    args = parser.parse_args()

    os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
    emit({"type": "stage", "stage": "separate", "message": "加载 demucs 模型", "percent": 0.05})

    started = time.time()
    try:
        from demucs.api import Separator
        import numpy as np

        separator = Separator(model=args.model, device="cpu", progress=False)
        emit({"type": "stage", "stage": "separate", "message": "人声分离中（CPU）", "percent": 0.2})

        _, separated = separator.separate_audio_file(args.audio)
        vocals = separated["vocals"].cpu().numpy().T
        pcm = (np.clip(vocals, -1.0, 1.0) * 32767).astype(np.int16)

        with wave.open(args.out, "wb") as handle:
            handle.setnchannels(2)
            handle.setsampwidth(2)
            handle.setframerate(separator.samplerate)
            handle.writeframes(pcm.tobytes())

        emit(
            {
                "type": "result",
                "ok": True,
                "vocalsPath": args.out,
                "elapsed": round(time.time() - started, 1),
                "samplerate": separator.samplerate,
            }
        )
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": f"{type(exc).__name__}: {exc}"})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()