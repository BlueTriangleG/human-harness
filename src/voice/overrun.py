"""配音编话的判定（#0110）：只用标准库，工作进程、干跑脚本、单测共用。

drama-3 偶尔把几个字配成十几秒，中间插一段推销话（11-22 23:44、11-23 23:11 两通真电话，lab 约 488 次里 3 次）。
Fish 出音频比实时快 5–10 倍（11-22、11-23 日志 9 轮：整轮的音频在开播后 0.3–1.8 s 内到齐），编的那段从第 2.3 s 左右才开始念，
所以按「已经到了多少」判，那时播放还没走到编的地方：
1. 认定在编：已到的音频超过 字数 × 0.4 s + 3 s（第 12 步的上限；lab 约 400 次正常 drama-3 短回话没有一次超过）。
2. 掐在哪：认定以后，从 max(字数 × 0.15 s, 0.6 s) 往后找第一个停顿（比这一轮的峰值低 20 dB、至少 200 ms），掐在停顿开头；
   上限以内找不到就掐在上限。两份存档：23:11 那通掐在 1.92 s（编话 2.28 s 起），lab 那次掐在 2.08 s（编话 2.34 s 起）。
   播放已经过了掐点就马上掐（工作进程那头：播到的比掐点长就不再交）。
"""
import array
import math

RATE = 24000          # 下行音频 24 kHz PCM16
FRAME = RATE // 50    # 20 ms 一格
S_PER_CHAR, PAD_S = 0.4, 3.0   # 认定在编的上限：字数 × 0.4 s + 3 s
FIND_FROM_S_PER_CHAR, FIND_FROM_MIN_S = 0.15, 0.6   # 从哪往后找停顿
PAUSE_DB, PAUSE_MIN_S = 20.0, 0.2   # 停顿：比峰值低 20 dB、至少 200 ms


def limit_s(chars):
    return chars * S_PER_CHAR + PAD_S


class Meter:
    """一轮到了的音频，每 20 ms 记一格响度（dB）。边到边算，判的时候不用回头重算整段"""

    def __init__(self):
        self.db = []
        self._rest = b""

    def feed(self, pcm):
        buf = self._rest + pcm
        n = len(buf) // (FRAME * 2) * (FRAME * 2)
        a = array.array("h")
        a.frombytes(buf[:n])
        for i in range(0, len(a), FRAME):
            s = 0
            for v in a[i:i + FRAME]:
                s += v * v
            self.db.append(20 * math.log10(math.sqrt(s / FRAME) + 1e-9))
        self._rest = buf[n:]

    @property
    def seconds(self):
        return len(self.db) * 0.02


def judge(db, chars):
    """db：这一轮到了的音频每 20 ms 的响度；chars：交给配音的字数。
    没超上限回 None；超了回 {"cut_s": 掐在第几秒, "pause_s": 停顿从第几秒（没找到是 None）, "arrived_s": 到了多少}"""
    arrived = len(db) * 0.02
    lim = limit_s(chars)
    if not chars or arrived <= lim:
        return None
    upto = min(len(db), int(lim / 0.02))
    loud = sorted(db[:upto])
    peak = loud[int(0.95 * (len(loud) - 1))] if loud else 0.0
    start = int(round(max(chars * FIND_FROM_S_PER_CHAR, FIND_FROM_MIN_S) / 0.02))
    need = int(round(PAUSE_MIN_S / 0.02))
    run = 0
    for i in range(0, upto):
        if db[i] < peak - PAUSE_DB:
            run += 1
            if run >= need and i - run + 1 >= start:
                at = round((i - run + 1) * 0.02, 2)
                return {"cut_s": at, "pause_s": at, "arrived_s": round(arrived, 2)}
        else:
            run = 0
    return {"cut_s": round(lim, 2), "pause_s": None, "arrived_s": round(arrived, 2)}
