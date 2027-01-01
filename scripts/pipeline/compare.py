"""L3 逐句比对与回填（v2.1.0 歌词库驱动识别逻辑，独立进程 / NDJSON）

用法：
  python -u compare.py --cuts <cuts.json> [--asr <asr.json>] --out <finalUnits.json>

用户规则：剔除后的第 i 句与识别出的第 i 句比对，**有一个字符对不上就把歌词库第 i 句填上去**，
循环直到全部识别完成，保留该短句时间轴。

两条硬规则（修正实验首句问题）：
  - finalUnits[i].text 恒取 refLines[i]（即使判定「一致」也不取 ASR 文本）；
  - 比对口径为**含标点 / 空白的字面比对**（NFKC 归一 + 仅去首尾空白），
    用于决定是否触发回填与记录诊断；asr / replaced / charDist 只写结果与日志，不进入展示。

输出 finalUnits 保持既有缓存 / 渲染契约：
  {index, text, startMs, endMs, charCount, matchedChars}

result 事件：{type:'result', ok, finalUnits, diagnostics, stats, elapsed}
"""

import argparse
import json
import sys
import time
import traceback
import unicodedata

PUNCT_RE = None  # 字面比对不去标点；仅诊断用可比较字符


def emit(payload):
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def literal(s):
    """含标点 / 空白的字面比对归一化：NFKC + 去首尾空白，内部字符完全保留。"""
    return unicodedata.normalize("NFKC", str(s or "")).strip()


def comparable(s):
    """诊断用：去空白与常见标点后归一，仅用于 charDist / charCount 统计。"""
    import re

    text = unicodedata.normalize("NFKC", str(s or "")).lower()
    return re.sub(r"[\s，。！？、,.!?;；:：'\"“”‘’（）()《》〈〉【】\[\]{}<>\-—…~·`@#$%^&*+=|\\/]", "", text)


def levenshtein(a, b):
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def load_cuts(path):
    with open(path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    cuts = payload.get("cuts") if isinstance(payload, dict) else payload
    return cuts or []


def load_asr(path):
    if not path:
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except Exception:
        return {}
    rows = payload.get("asrLines") if isinstance(payload, dict) else payload
    return {int(x.get("i", -1)): str(x.get("asr", "")) for x in (rows or [])}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cuts", required=True)
    parser.add_argument("--asr", default="")
    parser.add_argument("--out", default="")
    parser.add_argument("--duration-ms", type=int, default=0)
    args = parser.parse_args()

    started = time.time()
    try:
        cuts = load_cuts(args.cuts)
        if not cuts:
            raise RuntimeError("cuts 为空，无可比对的短句")
        asr_map = load_asr(args.asr)
        emit({"type": "stage", "stage": "compare", "message": "逐句比对并回填歌词库文本", "percent": 0.1})

        final_units = []
        diagnostics = []
        for idx, cut in enumerate(cuts):
            ref = str(cut.get("ref", ""))
            asr = str(asr_map.get(int(cut.get("i", idx)), "") or "").strip()
            literal_equal = literal(asr) == literal(ref)
            replaced = not literal_equal
            ref_cmp, asr_cmp = comparable(ref), comparable(asr)
            char_dist = levenshtein(asr_cmp, ref_cmp)
            char_count = len(ref_cmp)
            start_ms = int(round(float(cut.get("start", 0)) * 1000))
            end_ms = int(round(float(cut.get("end", 0)) * 1000))
            if end_ms <= start_ms:
                end_ms = start_ms + 100
            # 恒取歌词库文本（核心口径）
            final_units.append({
                "index": idx,
                "text": ref,
                "startMs": start_ms,
                "endMs": end_ms,
                "charCount": char_count,
                "matchedChars": char_count if literal_equal else 0,
            })
            diagnostics.append({
                "i": idx, "asr": asr, "literalEqual": literal_equal,
                "replaced": replaced, "charDist": char_dist,
                "startMs": start_ms, "endMs": end_ms,
            })
            if (idx + 1) % 10 == 0 or idx + 1 == len(cuts):
                emit({"type": "progress", "stage": "compare",
                      "message": "已比对 %d/%d 短句" % (idx + 1, len(cuts)),
                      "percent": round((idx + 1) / len(cuts), 3)})

        matched = sum(1 for d in diagnostics if not d["replaced"])
        stats = {
            "lines": len(final_units),
            "asrPresent": sum(1 for d in diagnostics if d["asr"]),
            "literalEqual": matched,
            "replaced": len(final_units) - matched,
            "charTotal": sum(u["charCount"] for u in final_units),
            "charDistTotal": sum(d["charDist"] for d in diagnostics),
            "matchRateDiagnosticOnly": round(matched / len(final_units), 4) if final_units else 0.0,
        }
        emit({"type": "log", "level": "info",
              "message": "逐句比对完成：%d 句，字面一致 %d，回填 %d（匹配率仅诊断、不作准入门槛）"
                         % (stats["lines"], matched, stats["replaced"])})
        if args.out:
            with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
                json.dump({"finalUnits": final_units, "diagnostics": diagnostics, "stats": stats},
                          handle, ensure_ascii=False, indent=2)
        emit({"type": "result", "ok": True, "finalUnits": final_units,
              "diagnostics": diagnostics, "stats": stats, "elapsed": round(time.time() - started, 1)})
    except Exception as exc:  # noqa: BLE001
        emit({"type": "result", "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        sys.stderr.write(traceback.format_exc(limit=5))
        sys.exit(1)


if __name__ == "__main__":
    main()
