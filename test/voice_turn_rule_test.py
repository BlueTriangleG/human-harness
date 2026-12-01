"""src/voice/turn_rule.py 的单测（标准库；test/voice-turn-rule.test.ts 用系统 python3 跑）。
句子都是 rowan 11-21 真电话和语音条里被切开、或者说完了的那几句（#0099 第 5 步）。"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src", "voice"))
from turn_rule import unfinished  # noqa: E402

NOT_DONE = [
    "嗯，我觉得。首先。嗯。",       # 19:08 那通被切开的
    "听起来那一段，你应该具备一个能力，就就使用那个。",
    "其次就是。",
    "首先，",
    "嗯，我觉得。",
    "我想要的是。",
    "把。",
    "就是。",
    "然后。",
    "但是。",
    "而且，",
    "我们不是个中心的一个说话嘛，然后",
    "比如说。",
    "你可以用那个",
    "so the thing is, and",
    "我想要的效果是。",               # 152 秒那条语音条里被切开的
    "灵魂那些东西基本上核心都有了，同时。",
    "在你看来。",
]
DONE = [
    "你今天都忙了些什么？",
    "好的，谢谢。",
    "好的,测试完了,挂了啊!",       # 「啊」收尾的是说完了（岚 11-21）
    "嗯。",                          # 单独一个应答词算说完
    "嗯。好的。",
    "好",
    "对对对",
    "那先这样，拜拜！",
    "你是谁啊？刚才怎么像换了个人？",
    "帮我查一下明天墨尔本会不会下雨。",
    "我说完话之后，感觉过了好久，你知道才。",
    "等一下，我还没说完。",
    "Hello,听到吗？",
    "我在。",                        # 单字的「在」「是」「要」太宽：这些是说完了的
    "我也是。",
    "不是。",
    "那你要吗？",
    "",
]


class TurnRuleTest(unittest.TestCase):
    def test_unfinished_lines(self):
        for s in NOT_DONE:
            self.assertTrue(unfinished(s), s)

    def test_finished_lines(self):
        for s in DONE:
            self.assertFalse(unfinished(s), s)


if __name__ == "__main__":
    unittest.main()
