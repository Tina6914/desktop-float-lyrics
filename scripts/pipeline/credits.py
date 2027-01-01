"""歌词库清洗规则集中维护（v2.1.0 歌词库驱动识别逻辑）

从 lyrics.py::clean_credits / strip_lrc / filter_prelude_outro 抽出并扩展，
供 lyrics-source.py（L0 歌词库获取）统一调用。只做纯文本清洗，不依赖网络、
不读写用户数据、不引入新依赖。

剔除范围：
  1) 「标签 : 值」制作信息行（作词 : 朴树/韩寒 / 作曲 : 朴树 / 编曲…）
  2) [ar:] [ti:] [al:] 等 LRC 元数据标签行，以及行首的 [mm:ss.xx] 时间标签
  3) 首部「歌名 - 歌手」行
  4) 单独成行的前奏 / 尾声
  5) 空行与纯音乐占位提示
"""

import re
import unicodedata

LRC_TIME_TAG_RE = re.compile(r"\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]")
LRC_META_LINE_RE = re.compile(
    r"^\s*\[(ar|ti|al|by|hash|sign|qq|total|offset|id|kana|length|re|ve):[^\]]*\]\s*$", re.I
)
PRELUDE_OUTRO_RE = re.compile(r"^[【\[（(]?\s*(前奏|尾声|间奏|intro|outro)\s*[】\]）)]?$", re.I)
PUNCT_RE = re.compile(
    r"[\s，。！？、,.!?;；:：'\"“”‘’（）()《》〈〉【】\[\]{}<>\-—…~·`@#$%^&*+=|\\/]"
)
CREDIT_WORDS = (
    "词", "曲", "编曲", "作词", "作曲", "制作人", "音乐总监", "音乐制作", "弦乐", "铜管",
    "合唱", "混音", "录音", "吉他", "贝斯", "鼓", "键盘", "和声", "监制", "发行", "出品",
    "母带", "统筹", "企划", "艺术指导", "演唱", "原唱", "翻唱", "词曲", "录音棚", "制作",
    "SP", "OP", "版权", "出品方", "发行方", "封面", "文案", "和音", "配唱",
    # v2.2.0：新批次曲库 .lrc 出现的元数据变体（合声 / ISRC / 乐器与制作标签）
    "合声", "ISRC", "Bass", "Drums", "Guitar", "Vocal", "Chorus", "Piano", "Violin",
    "乐团", "人声编辑", "音频编辑", "小提琴", "中提琴", "大提琴", "钢琴", "二胡", "笛子",
    "琵琶", "童声独唱", "美工", "特别支持", "特别鸣谢", "合成器", "Programming",
)
CREDIT_LINE_RE = re.compile(r"^\s*([^：:]{1,12})[：:]\s*\S+")
# v2.2.0：英文/缩写标签的制作信息行（如 "C.Bass：…"、"Synth Programming : …"）；
# 只认 ASCII 开头的标签，中文歌词行不会被误伤。
CREDIT_EN_LINE_RE = re.compile(r"^\s*[A-Za-z][A-Za-z0-9.\- ]{0,24}[：:]\s*\S+")
# 无冒号的 ISRC 编号行、版权/授权声明行（不是歌词）
ISRC_LINE_RE = re.compile(r"^\s*ISRC\b", re.I)
COPYRIGHT_NOTICE_RE = re.compile(r"未经授权|未经许可|著作权权利保留|版权所有|不得翻唱")
# LRC 角色前缀（"女：" / "合：" / "（男）：" 等）：只剥离前缀、保留后面的歌词正文
ROLE_PREFIX_RE = re.compile(r"^[（(【]?\s*(?:女|男|合|童|齐|和声|合唱)\s*[）)】]?\s*[：:]\s*")
EMPTY_HINTS = ("纯音乐", "请欣赏", "暂无歌词", "无歌词", "没有歌词")


def norm_text(text):
    """NFKC 归一 + 小写 + 去空白标点，仅用于匹配，不改变输出文本。"""
    return PUNCT_RE.sub("", unicodedata.normalize("NFKC", str(text or "")).lower())


def strip_lrc(raw):
    """去掉 LRC 时间标签与元数据标签行，返回逐行文本列表。"""
    out = []
    for line in str(raw or "").replace("\r\n", "\n").lstrip("\ufeff").split("\n"):
        line = line.lstrip("\ufeff")
        if LRC_META_LINE_RE.match(line):
            continue
        cleaned = LRC_TIME_TAG_RE.sub("", line).strip()
        if cleaned:
            out.append(cleaned)
    return out


def clean_lines(raw_text, title="", artist=""):
    """清洗原始歌词文本，返回 (refLines, removedLines)。

    removedLines 为 [{'line': 原文, 'reason': 剔除原因}]，用于诊断与取证，
    不进入展示。输出行保留原始字符（含标点与空格），不做归一化，
    以便「含标点/空白的字面比对」口径成立。
    """
    removed = []
    kept = []
    title_norm = norm_text(title)
    core_title = norm_text(re.sub(r"[（(\[][^）)\]]*[）)\]]", "", str(title or "")))
    raw_lines = strip_lrc(raw_text)

    for idx, line in enumerate(raw_lines):
        stripped = line.strip()
        if not stripped:
            continue
        # 3) 首部「歌名 - 歌手」；v2.2.0 兼容无空格连字符的「歌手-歌名」变体
        #    （如「李紫昕-知己」）。追加长度约束：去掉歌名后剩余部分必须很短（像歌手名），
        #    避免误剔除含连字符且恰好含歌名的正常歌词行。
        if idx <= 2 and (" - " in stripped or "-" in stripped):
            line_norm = norm_text(stripped)
            header_hit = (title_norm and title_norm in line_norm) or (core_title and core_title in line_norm)
            # 「歌名 - 歌手」沿用原口径（带空格连字符，无条件剔除）；
            # 仅「歌手-歌名」这种无空格变体附加长度约束，避免误伤歌词行。
            loose_ok = len(line_norm) - len(title_norm or core_title) <= 8 and len(stripped) < 40
            if header_hit and (" - " in stripped or loose_ok):
                removed.append({"line": stripped, "reason": "title-artist-header"})
                continue
        # 1) 「标签 : 值」制作信息行（中文/混合标签）
        match = CREDIT_LINE_RE.match(stripped)
        if match:
            label = match.group(1).strip()
            if any(word in label for word in CREDIT_WORDS) and len(stripped) < 60:
                removed.append({"line": stripped, "reason": "credit:" + label})
                continue
        # v2.2.0：英文/缩写标签的制作信息行（中文标签规则不覆盖）
        if CREDIT_EN_LINE_RE.match(stripped) and len(stripped) < 60:
            removed.append({"line": stripped, "reason": "credit-en"})
            continue
        # v2.2.0：无冒号的 ISRC 编号行与版权/授权声明行
        if ISRC_LINE_RE.match(stripped) and len(stripped) < 60:
            removed.append({"line": stripped, "reason": "isrc-no-colon"})
            continue
        if COPYRIGHT_NOTICE_RE.search(stripped) and len(stripped) < 60:
            removed.append({"line": stripped, "reason": "copyright-notice"})
            continue
        # v2.2.0：剥离 LRC 角色前缀（保留歌词正文）；剥完为空则视为纯角色标记丢弃
        before_role = stripped
        stripped = ROLE_PREFIX_RE.sub("", stripped).strip()
        if not stripped:
            removed.append({"line": before_role, "reason": "role-only"})
            continue
        # LRC 元数据标签已由 strip_lrc 处理；这里兜底处理带正文的标签行
        if LRC_META_LINE_RE.match(stripped):
            removed.append({"line": stripped, "reason": "lrc-meta"})
            continue
        # 4) 单独成行的前奏 / 尾声
        compact = re.sub(r"\s+", "", stripped)
        if PRELUDE_OUTRO_RE.match(compact):
            removed.append({"line": stripped, "reason": "prelude-outro"})
            continue
        # 5) 纯音乐等占位提示
        if any(hint in stripped for hint in EMPTY_HINTS) and len(stripped) < 30:
            removed.append({"line": stripped, "reason": "empty-hint"})
            continue
        kept.append(stripped)
    return kept, removed


def is_usable_lines(lines):
    """行数与内容的基本合理性（弱校验：歌词库/兜底源是否可用）。"""
    if not lines or len(lines) < 3:
        return False
    return len(norm_text("".join(lines))) >= 8
