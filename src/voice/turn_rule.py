"""中文收尾规则（#0099 第 5 步，岚 11-21 定）：他这一轮说到现在的字，像不像还没说完。只用标准库。

为什么自写：Pipecat 原生能用的收尾在中文上都会切（smart-turn 把合成中文多判成没说完、等满 3 秒，或者在「嗯，我觉得」处判说完；
AssemblyAI 自带的语义收尾给「其次就是」也补句号收尾；静音收尾 0.4 s 就是 11-21 真电话里切开主人的那个）。

不看 AssemblyAI 补的句号：它给「其次就是」也会补句号。看的是句尾的那个词：
- 填充词、连接词、虚词收尾（嗯 / 那个 / 就是 / 然后 / 首先 / 其次 / 我觉得 / 把 / 的话…）、逗号收尾：没说完；
- 整句只有应答词（嗯 / 好 / 对 / 好的…）：说完了，那是一句回话；
- 「啊」收尾的是语气，算说完（「挂了啊！」）。
"""
import re

_END_PUNCT = re.compile(r"[\s。．.!！?？~～…]+$")
_COMMA_END = re.compile(r"[，,、；;：:]\s*$")
_BACKCHANNEL = re.compile(r"^(?:(?:嗯+|好+的?|对+的?|是的?|行+|哦+|噢+|喔+|ok|okay|好吧|行吧|没问题|知道了|明白了?|拜拜|再见|谢谢)[\s，,。.!！?？~～]*)+$", re.I)
# 句尾是这些，后面多半还有话（「首先」「其次就是」「我觉得」）。不含「啊」：那是说完时的语气
_TAILS = (
    "嗯", "呃", "额", "那个", "这个", "就是", "然后", "所以", "但是", "可是", "不过", "因为", "首先", "其次", "还有", "而且",
    "另外", "并且", "或者", "以及", "我觉得", "我想", "我是说", "如果", "比如", "比如说", "的话", "就", "也", "还", "和", "跟",
    "把", "被", "让", "给", "的是", "这", "那", "一个", "关于", "对于", "包括", "像", "同时", "看来",   # 「在」「要」单字太宽：「我在」是说完了的
)
_EN_TAILS = ("and", "but", "so", "because", "um", "uh", "the", "a", "to", "of", "like", "or")


def unfinished(text: str) -> bool:
    """这句像还没说完：给 True 就再等一会（最多等到 holdMax），给 False 就收尾"""
    t = (text or "").strip()
    if not t:
        return False
    if _BACKCHANNEL.match(t):
        return False
    if _COMMA_END.search(t):
        return True
    body = _END_PUNCT.sub("", t)
    if not body:
        return False
    if any(body.endswith(w) for w in _TAILS):
        return True
    # 「是」收尾：「我想要的效果是」后面还有；「我也是」「不是」「都是」是说完了的
    if body.endswith("是") and len(body) >= 2 and body[-2] not in "也不都正可真总只倒要还就算":
        return True
    last = re.findall(r"[A-Za-z']+", body[-12:])
    return bool(last) and body.rstrip()[-1:].isalpha() and last[-1].lower() in _EN_TAILS
