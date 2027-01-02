"""阶段 2 流水线 Worker（v2.1.0 歌词库驱动识别逻辑）

协议：stdin/stdout 逐行 JSON（NDJSON）。本进程只做编排；歌词库、人声分离、
短句切分、逐句识别、比对回填各自启动独立子进程，避免 torch 与 ctranslate2
同进程导致内存叠加或不兼容。

新流程（替代旧 search → separate → transcribe → verify）：
  source(歌词库) → separate(人声分离) → segment(T2 VAD 短句切分)
    → transcribe(逐短句识别，可选) → compare(逐句比对回填) → done

payload 结构：refLines / cuts / asrLines / finalUnits / diagnostics / stats。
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

STAGE_SCRIPTS = {
    "source": "lyrics-source.py",
    "separate": "separate.py",
    "segment": "segment.py",
    "transcribe": "transcribe.py",
    "compare": "compare.py",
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
        if etype == "stage" or etype == "progress":
            emit_stage(req_id, event.get("stage", stage), event.get("message", ""), event.get("percent"))
        elif etype == "log":
            emit_log(req_id, event.get("level", "info"), f"[{stage}] {event.get('message', '')}")
        elif etype == "result":
            result = event

    code = proc.wait()
    if code != 0:
        detail = (result or {}).get("error") or ""
        raise RuntimeError(f"{stage} 子进程退出码 {code}" + (f"：{detail}" if detail else ""))
    if not result or not result.get("ok"):
        raise RuntimeError(f"{stage} 未返回有效结果：{(result or {}).get('error') or ''}")
    return result


def dump_json(path: str, payload) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)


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


def approximate_units(ref_lines):
    """lyrics-only 模式：只取歌词库 + 近似时间轴（每行 4s），跳过音频侧。
    与旧 _applySearchOnly 等价，但改用新歌词库；起止时间恒存在（F1）。
    """
    return [
        {
            "index": i, "text": line, "startMs": i * 4000, "endMs": (i + 1) * 4000,
            "charCount": len("".join(str(line).split())), "matchedChars": 0,
        }
        for i, line in enumerate(ref_lines)
    ]


def handle_run(req: dict) -> None:
    req_id = req.get("id")
    audio_path = req.get("audioPath") or ""
    title = str(req.get("title") or "").strip()
    artist = str(req.get("artist") or "").strip()
    out_dir = req.get("outDir") or ""
    cache_dir = req.get("cacheDir") or ""
    model_name = req.get("model") or "medium"
    separate_enabled = bool(req.get("separate", True))
    duration_ms = int(req.get("durationMs") or 0)
    mode = str(req.get("mode") or "full")
    # 裁定④：ASR 可降级为可选，默认 off（歌词库 + T2 VAD 时间轴），保证 5 分钟端到端上限
    asr_mode = str(req.get("asrMode") or "off")
    asr_budget = float(req.get("asrBudgetSeconds") or 240)
    db_dir = str(req.get("dbDir") or "")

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

        # L0 歌词库
        emit_stage(req_id, "source", f"读取歌词库：{title} {artist}", 0.02)
        t0 = time.time()
        # v2.2.0：透传原音频路径供版本一致性可选指纹校验（不改变 NDJSON 协议）
        source_args = ["--title", title, "--artist", artist, "--duration-ms", str(duration_ms),
                       "--audio-path", audio_path]
        if db_dir:
            source_args += ["--db-dir", db_dir]
        source = call_stage(req_id, "source", source_args)
        timings["source"] = round(time.time() - t0, 1)
        ref_lines = source.get("refLines") or []
        if not ref_lines:
            raise RuntimeError("歌词库与兜底源均无可用歌词")
        for item in source.get("removedLines") or []:
            emit_log(req_id, "info", f"已剔除元数据/制作信息行 [{item.get('reason')}] {item.get('line')}")
        emit_log(req_id, "info", f"歌词库来源 {source.get('source')}，共 {len(ref_lines)} 句；校验 {source.get('checks')}")

        lines_path = os.path.join(out_dir, "refLines.json")
        dump_json(lines_path, {"refLines": ref_lines})

        # 「仅获取歌词」：歌词库 + 近似时间轴，跳过音频侧
        if mode == "search-only":
            emit_log(req_id, "info", "仅获取歌词模式：跳过人声分离、短句切分与 ASR")
            final_units = approximate_units(ref_lines)
            emit_stage(req_id, "done", "歌词获取完成", 1.0)
            emit({"id": req_id, "type": "result", "payload": {
                "audioPath": audio_path, "vocalsPath": "", "separateOk": False,
                "durationMs": duration_ms, "searchOnly": True,
                "source": source, "versionCheck": source.get("checks") or {}, "refLines": ref_lines,
                "cuts": [], "asrLines": [], "finalUnits": final_units,
                "diagnostics": [], "stats": {"lines": len(final_units), "replaced": len(final_units)},
                "timings": timings, "elapsed": round(time.time() - started, 1),
            }})
            return

        # L1 人声分离 + T2 VAD 短句切分
        separation = separate_vocals(req_id, audio_path, out_dir, separate_enabled)
        timings["separate"] = separation.get("elapsed")
        asr_input = separation["vocalsPath"] or audio_path

        # v2.3.0：source 回带权威时间轴时落盘并透传给 segment，否则沿用原 VAD 参数
        segment_args = [
            "--audio", asr_input, "--lines", lines_path,
            "--out", os.path.join(out_dir, "cuts.json"), "--duration-ms", str(duration_ms),
        ]
        source_timings = source.get("timings") or []
        timeline_source = "db-timing" if source_timings else "vad-align"
        if source_timings:
            timings_path = os.path.join(out_dir, "timings.json")
            dump_json(timings_path, {"timings": source_timings})
            segment_args += ["--timings", timings_path]
        t0 = time.time()
        cuts_result = call_stage(req_id, "segment", segment_args)
        timings["segment"] = round(time.time() - t0, 1)
        cuts = cuts_result.get("cuts") or []
        if not cuts:
            raise RuntimeError("短句切分未产出 cuts")

        # L2 逐短句识别（可选 / 可降级）
        asr_lines = []
        asr_degraded = False
        asr_path = ""
        asr_path = os.path.join(out_dir, "asr.json")
        if asr_mode != "off":
            download_root = os.path.join(cache_dir, "whisper") if cache_dir else ""
            emit_stage(req_id, "transcribe", f"启动逐短句 ASR（{model_name}）", 0.02)
            t0 = time.time()
            try:
                asr_result = call_stage(req_id, "transcribe", [
                    "--audio", asr_input, "--cuts", os.path.join(out_dir, "cuts.json"),
                    "--model", model_name, "--download-root", download_root,
                    "--duration-ms", str(duration_ms), "--max-seconds", str(asr_budget), "--out", asr_path,
                ])
                timings["transcribe"] = round(time.time() - t0, 1)
                asr_lines = asr_result.get("asrLines") or []
                asr_degraded = bool(asr_result.get("degraded"))
                emit_log(req_id, "info", f"逐短句 ASR 完成：{len(asr_lines)} 句（degraded={asr_degraded}，{timings['transcribe']}s）")
            except Exception as exc:  # noqa: BLE001
                # 裁定④：ASR 只是可选诊断通道，失败不得拖垮整条识别链路
                asr_degraded = True
                asr_lines = []
                timings["transcribe"] = round(time.time() - t0, 1)
                dump_json(asr_path, {"asrLines": [], "degraded": True, "reason": "asr-stage-failed"})
                emit_log(req_id, "warn", f"逐短句 ASR 失败，降级为「歌词库 + VAD 时间轴」继续回填：{exc}")
        else:
            emit_log(req_id, "info", "ASR 通道关闭（裁定④ 默认「歌词库 + T2 VAD 时间轴」），空信号视为逐句对不上并回填")
            dump_json(asr_path, {"asrLines": [], "degraded": False, "reason": "asr-off"})

        # L3 逐句比对回填
        t0 = time.time()
        compare_result = call_stage(req_id, "compare", [
            "--cuts", os.path.join(out_dir, "cuts.json"), "--asr", asr_path,
            "--out", os.path.join(out_dir, "finalUnits.json"), "--duration-ms", str(duration_ms),
        ])
        timings["compare"] = round(time.time() - t0, 1)
        final_units = compare_result.get("finalUnits") or []
        if not final_units:
            raise RuntimeError("比对回填未产出 finalUnits")

        payload = {
            "audioPath": audio_path,
            "vocalsPath": separation.get("vocalsPath") or "",
            "separateOk": separation.get("ok", False),
            "durationMs": duration_ms,
            "searchOnly": False,
            "source": source,
            "versionCheck": source.get("checks") or {},
            "refLines": ref_lines,
            "cuts": cuts,
            "vadSegments": cuts_result.get("vadSegments") or [],
            "align": cuts_result.get("align") or {},
            "timelineSource": timeline_source,
            "timingChecks": source.get("timingChecks") or {},
            "asr": {"asrLines": asr_lines, "degraded": asr_degraded, "mode": asr_mode, "model": model_name},
            "finalUnits": final_units,
            "diagnostics": compare_result.get("diagnostics") or [],
            "stats": compare_result.get("stats") or {},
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
