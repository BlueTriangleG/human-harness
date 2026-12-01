"""src/voice/overrun.py 的单测（标准库；test/voice-overrun.test.ts 用系统 python3 跑）。
音频是两份存档里 Fish 编话的真录音（#0110）：test/fixtures/voice/overrun-call-1123.wav（11-23 23:11 真电话，
「嗯，听到了，你说。」，编话 2.28 s 起）、overrun-lab-1124.wav（lab，「嗯，听到了」，编话 2.34 s 起）。"""
import os
import struct
import sys
import unittest
import wave

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "src", "voice"))
from overrun import Meter, judge, limit_s  # noqa: E402

FIX = os.path.join(HERE, "fixtures", "voice")


def pcm(name):
    with wave.open(os.path.join(FIX, name)) as w:
        return w.readframes(w.getnframes())


def fed(audio, step=1920):
    m = Meter()
    for o in range(0, len(audio), step):
        m.feed(audio[o:o + step])
        v = judge(m.db, CHARS[0])
        if v:
            return m, v
    return m, None


CHARS = [0]


class Overrun(unittest.TestCase):
    def run_case(self, name, chars, onset):
        CHARS[0] = chars
        m, v = fed(pcm(name))
        self.assertIsNotNone(v)
        self.assertAlmostEqual(v["arrived_s"], limit_s(chars), delta=0.1)   # 一超上限就认定
        self.assertIsNotNone(v["pause_s"])
        self.assertLess(v["cut_s"], onset)
        self.assertGreater(v["cut_s"], 1.5)   # 正常那几个字念完了才掐
        return v

    def test_the_call_is_cut_at_the_pause_before_the_pitch(self):
        v = self.run_case("overrun-call-1123.wav", 9, 2.28)
        self.assertAlmostEqual(v["cut_s"], 1.92, delta=0.05)

    def test_the_lab_one_too(self):
        v = self.run_case("overrun-lab-1124.wav", 5, 2.34)
        self.assertAlmostEqual(v["cut_s"], 2.08, delta=0.05)

    def test_audio_within_the_words_is_not_judged(self):
        CHARS[0] = 9
        _, v = fed(pcm("overrun-call-1123.wav")[:int(6.5 * 24000) * 2])
        self.assertIsNone(v)

    def test_no_pause_cuts_at_the_limit(self):
        CHARS[0] = 2
        _, v = fed(struct.pack("<h", 3000) * 24000 * 8)
        self.assertEqual(v["cut_s"], limit_s(2))
        self.assertIsNone(v["pause_s"])

    def test_a_pause_that_starts_before_the_words_could_be_said_is_not_taken(self):
        # 0.3 s 声音、0.5 s 静音（从 0.3 s 起，比 0.6 s 早）、再一直响：那个早的停顿不算，上限内没别的停顿就掐在上限
        loud, quiet = struct.pack("<h", 3000), struct.pack("<h", 0)
        audio = loud * int(0.3 * 24000) + quiet * int(0.5 * 24000) + loud * 24000 * 6
        CHARS[0] = 2
        _, v = fed(audio)
        self.assertEqual(v["cut_s"], limit_s(2))

    def test_no_words_no_judgement(self):
        self.assertIsNone(judge([0.0] * 1000, 0))


if __name__ == "__main__":
    unittest.main()
