"""阶段 2 流水线 Worker

协议：stdin/stdout 逐行 JSON（NDJSON）。
本进程只做编排与歌词搜索；人声分离与 ASR 各自启动独立子进程
（separate.py / transcribe.py），避免 torch 与 ctranslate2 同进程导致的内存叠加或不兼容。

流程：search -> separate(子进程) -> transcribe(子进程) -> verify
"""

import json
import os
import subprocess
import sys
import time
import traceback

_real_stdout = sys.stdout
sys.stdout = sys.stderr
try:
    _real_stdout.reconfigure(encoding="utf-8", newline="\n")
except Exception:  # noqa: BLE001
    pass

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import lyrics  # noqa: E402

STAGE_SCRIPTS = {
    "separate": "separate.py",
    "transcribe": "transcribe.py",
}


def emit(payload: dict) -> None:
    try:
        _real_stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        _real_stdout.flush()
    except Exception:  # noqa: BLE001
        pass


def emit_stage(req_id, stage: str, message: str, percent: float = None) -> None:
    event = {"id": req_id, "type": "stage", "stage": stage, "message": message}
    if percent is not None:
        event["percent"] = round(max(0.0, min(1.0, percent)), 3)
    emit(event)


def emit_log(req_id, level: str, message: str) -> None:
    emit({"id": req_id, "type": "log", "level": level, "message": message})


def probe_duration_ms(audio_path: str) -> int:
    try:
        import av

        with av.open(audio_path) as container:
            stream = container.streams.audio[0]
            if stream.duration and stream.time_base:
                return int(float(stream.duration * stream.time_base) * 1000)
            if container.duration:
                return int(container.duration / 1000)
    except Exception:  # noqa: BLE001
        pass
    return 0


def _stage_env() -> dict:
    env = os.environ.copy()
    env.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env.setdefault("PYTHONUTF8", "1")
    return env


def call_stage(req_id, stage: str, extra_args: list):
    """启动阶段子进程，转发其 JSON 事件，返回 result 事件。"""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), STAGE_SCRIPTS[stage])
    if not os.path.exists(script):
        raise RuntimeError(f"缺少阶段脚本：{script}")

    cmd = [sys.executable, "-u", script] + extra_args
    emit_log(req_id, "debug", f"启动阶段进程：{os.path.basename(script)}")
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=_stage_env())
    result = None
    noise = 0
    for raw in proc.stdout:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception:  # noqa: BLE001
            noise += 1
            if noise <= 20:
                emit_log(req_id, "debug", f"[{stage}] {line[:180]}")
            continue
        etype = event.get("type")
        if etype == "stage":
            emit_stage(req_id, event.get("stage", stage), event.get("message", ""), event.get("percent"))
        elif etype == "progress":
            emit_stage(req_id, event.get("stage", stage), event.get("message", ""), event.get("percent"))
        elif etype == "log":
            emit_log(req_id, event.get("level", "info"), f"[{stage}] {event.get('message', '')}")
        elif etype == "result":
            result = event

    code = proc.wait()
    if code != 0:
        detail = ""
        if result:
            detail = result.get("error") or ""
        raise RuntimeError(f"{stage} 子进程退出码 {code}" + (f"：{detail}" if detail else ""))
    if not result or not result.get("ok"):
        raise RuntimeError(f"{stage} 未返回有效结果")
    return result


def separate_vocals(req_id, audio_path: str, out_dir: str, enabled: bool):
    """人声分离；任何失败都降级为原始音频，保证流水线继续。"""
    if not enabled:
        emit_log(req_id, "info", "已关闭人声分离，直接使用原始音频")
        return {"ok": False, "vocalsPath": "", "fallback": True, "reason": "disabled"}

    vocals_path = os.path.join(out_dir, "vocals.wav")
    started = time.time()
    try:
        result = call_stage(req_id, "separate", ["--audio", audio_path, "--out", vocals_path])
        elapsed = result.get("elapsed") or round(time.time() - started, 1)
        emit_log(req_id, "info", f"人声分离完成：{vocals_path}（{elapsed}s）")
        return {"ok": True, "vocalsPath": vocals_path, "fallback": False, "elapsed": elapsed}
    except Exception as exc:  # noqa: BLE001
        emit_log(req_id, "warn", f"人声分离失败，降级使用原音频：{exc}")
        return {"ok": False, "vocalsPath": "", "fallback": True, "reason": str(exc)}


def transcribe(req_id, audio_path: str, model_name: str, cache_dir: str, duration_ms: int):
    download_root = os.path.join(cache_dir, "whisper") if cache_dir else ""
    emit_stage(req_id, "transcribe", f"启动 ASR（{model_name}）", 0.02)
    result = call_stage(
        req_id,
        "transcribe",
        [
            "--audio",
            audio_path,
            "--model",
            model_name,
            "--download-root",
            download_root,
            "--duration-ms",
            str(duration_ms),
        ],
    )
    segments = result.get("segments") or []
    if not segments:
        raise RuntimeError("ASR 未识别到任何有效句子")
    emit_log(req_id, "info", f"ASR 完成：{len(segments)} 句，语言={result.get('language')}（{result.get('elapsed')}s）")
    return {"segments": segments, "language": result.get("language"), "model": model_name, "elapsed": result.get("elapsed")}


def handle_run(req: dict) -> None:
    req_id = req.get("id")
    audio_path = req.get("audioPath") or ""
    title = str(req.get("title") or "").strip()
    artist = str(req.get("artist") or "").strip()
    out_dir = req.get("outDir") or ""
    cache_dir = req.get("cacheDir") or ""
    model_name = req.get("model") or "small"
    separate_enabled = bool(req.get("separate", True))
    threshold = float(req.get("similarityThreshold") or 0.35)
    duration_ms = int(req.get("durationMs") or 0)
    mode = str(req.get("mode") or "full")

    if not audio_path or not os.path.exists(audio_path):
        emit({"id": req_id, "type": "error", "message": f"音频不存在：{audio_path}"})
        return

    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    timings = {}
    started = time.time()

    try:
        if not duration_ms:
            duration_ms = probe_duration_ms(audio_path)
        emit_log(req_id, "info", f"开始处理：{title} - {artist}，音频 {audio_path}，时长 {duration_ms}ms")

        emit_stage(req_id, "search", f"搜索歌词：{title} {artist}", 0.02)
        search_started = time.time()
        search_result = lyrics.search_all(title, artist, duration_ms)
        timings["search"] = round(time.time() - search_started, 1)

        emit_log(req_id, "info", f"歌词源尝试 {len(search_result['attempts'])} 个：")
        for attempt in search_result["attempts"]:
            emit_log(
                req_id,
                "info",
                f"  [{attempt['source']}] query={attempt.get('query')!r} hits={attempt.get('hits')} "
                f"accepted={attempt.get('accepted')} reason={attempt.get('reason') or '-'}",
            )
        emit_log(req_id, "info", f"通过歌名/歌手/时长校验的候选 {len(search_result['candidates'])} 条")

        # 「仅获取歌词」：搜索 + 清洗后直接返回，跳过人声分离、ASR 与对齐
        if mode == "search-only":
            emit_log(req_id, "info", "仅获取歌词模式：跳过人声分离与 ASR")
            payload = {
                "audioPath": audio_path,
                "vocalsPath": "",
                "separateOk": False,
                "durationMs": duration_ms,
                "searchOnly": True,
                "search": {
                    "attempts": search_result["attempts"],
                    "candidates": search_result["candidates"],
                    "source": None,
                    "songTitle": "",
                    "songArtist": "",
                    "plainText": "",
                    "removedLines": [],
                    "similarity": 0.0,
                    "verified": False,
                    "trace": None,
                },
                "asr": {"segments": []},
                "timings": timings,
                "elapsed": round(time.time() - started, 1),
            }
            # 选第一个可解析出正文的候选（不做 ASR 文本相似度校验）
            picked_text = ""
            removed_lines = []
            chosen = None
            for cand in search_result["candidates"]:
                text = lyrics.fetch_lyric_text(cand)
                if not lyrics.is_usable_text(text):
                    continue
                filtered, removed = lyrics.filter_prelude_outro(text)
                if not lyrics.is_usable_text(filtered):
                    continue
                picked_text = filtered
                removed_lines = removed
                chosen = cand
                break
            if chosen is not None:
                payload["search"].update(
                    {
                        "source": chosen["source"],
                        "songTitle": chosen.get("songTitle", ""),
                        "songArtist": chosen.get("songArtist", ""),
                        "plainText": picked_text,
                        "removedLines": removed_lines,
                        "verified": False,
                    }
                )
                emit_log(req_id, "info", f"已获取歌词：{chosen.get('songTitle')} - {chosen.get('songArtist')}（{chosen['source']}）")
            else:
                emit_log(req_id, "warn", "仅获取歌词：所有候选均无可用正文")
            emit_stage(req_id, "done", "歌词获取完成", 1.0)
            emit({"id": req_id, "type": "result", "payload": payload})
            return

        separation = separate_vocals(req_id, audio_path, out_dir, separate_enabled)
        timings["separate"] = separation.get("elapsed")

        asr_input = separation["vocalsPath"] or audio_path
        asr = transcribe(req_id, asr_input, model_name, cache_dir, duration_ms)
        timings["transcribe"] = asr["elapsed"]

        asr_text = " ".join(seg["text"] for seg in asr["segments"])
        emit_stage(req_id, "verify", "校验歌词与 ASR 文本相似度", 0.0)
        picked = lyrics.pick_verified_candidate(search_result["candidates"], asr_text, threshold)

        plain_text = ""
        removed_lines = []
        source = None
        chosen = None
        similarity = 0.0
        if picked.get("accepted"):
            plain_text = picked["plainText"]
            removed_lines = picked["removedLines"]
            chosen = picked["candidate"]
            source = chosen["source"]
            similarity = picked["similarity"]
            emit_log(
                req_id,
                "info",
                f"采用歌词源 {source}：{chosen.get('songTitle')} - {chosen.get('songArtist')}，文本相似度 {similarity}",
            )
        else:
            emit_log(req_id, "warn", "所有歌词源均未通过校验，纯文本置空，走 ASR 兜底")
            for item in picked.get("trace", []):
                emit_log(
                    req_id,
                    "info",
                    f"  候选校验 [{item.get('source')}] {item.get('title')} -> {item.get('result')}"
                    f"（similarity={item.get('similarity')}）",
                )

        if removed_lines:
            emit_log(req_id, "info", f"已过滤单独成行的前奏/尾声 {len(removed_lines)} 行：{removed_lines}")
        else:
            emit_log(req_id, "info", "未发现需要过滤的前奏/尾声行")

        std_line_count = len([line for line in plain_text.split("\n") if line.strip()])
        emit_log(req_id, "info", f"ASR 句数={len(asr['segments'])}，标准文本句数={std_line_count}")

        payload = {
            "audioPath": audio_path,
            "vocalsPath": separation.get("vocalsPath") or "",
            "separateOk": separation.get("ok", False),
            "durationMs": duration_ms,
            "search": {
                "attempts": search_result["attempts"],
                "candidates": search_result["candidates"],
                "source": source,
                "songTitle": chosen.get("songTitle") if chosen else "",
                "songArtist": chosen.get("songArtist") if chosen else "",
                "plainText": plain_text,
                "removedLines": removed_lines,
                "similarity": similarity,
                "verified": bool(picked.get("accepted")),
                "trace": picked.get("trace"),
            },
            "asr": asr,
            "timings": timings,
            "elapsed": round(time.time() - started, 1),
        }
        emit_stage(req_id, "done", "流水线完成", 1.0)
        emit({"id": req_id, "type": "result", "payload": payload})
    except Exception as exc:  # noqa: BLE001
        emit_log(req_id, "error", f"流水线失败：{type(exc).__name__}: {exc}")
        emit_log(req_id, "debug", traceback.format_exc(limit=5))
        emit({"id": req_id, "type": "error", "message": f"{type(exc).__name__}: {exc}", "timings": timings})


def main() -> None:
    for raw in sys.stdin.buffer:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:  # noqa: BLE001
            emit({"type": "log", "level": "error", "message": f"无法解析请求：{line[:200]}"})
            continue

        cmd = req.get("cmd")
        if cmd == "ping":
            emit({"id": req.get("id"), "type": "pong"})
            continue
        if cmd == "shutdown":
            break
        if cmd == "run":
            handle_run(req)
            continue

        emit({"id": req.get("id"), "type": "error", "message": f"未知命令：{cmd}"})


if __name__ == "__main__":
    main()