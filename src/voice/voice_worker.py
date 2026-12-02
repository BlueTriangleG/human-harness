#!/usr/bin/env python3
"""HH 的语音工作进程（#0099 第 5 步：换成 Pipecat 1.16 原生管线；主人 11-21「能用 Pipecat 开源的流程就用它开源的」）。
hhd 来电时起，挂断就退。

和 hhd 走 stdin/stdout 的帧（跟第 2 步一样，hhd 那头不变）：4 字节内容长度 + 1 字节类型（0 JSON，1 上行音频 16k PCM16，
2 下行音频 24k PCM16，内容开头 4 字节是它配的那一段的编号）+ 内容。stderr 只写日志（不写音频，不写 key）。
HH 发来：{"op":"config",…} 第一帧；上行音频；{"op":"say","chunk":n,"text":…}；{"op":"say_end"}（这一轮说完了，第 6 步）；{"op":"clear"}；{"op":"speaking"}（不再用）；
{"op":"echo_ref","text","atMs","ms"}（#0135：hhd 自己放的招呼，atMs 是它交来的上行音频的第几毫秒）；{"op":"bye"}。
发回 HH：{"ev":"ready","load_ms"}；{"ev":"vad","state":"start|end","stopMs"}；{"ev":"barge","hushMs"}；{"ev":"stt","text","final","ms","src"}；
{"ev":"asr_used","seconds","estimated"}；{"ev":"echo","why","chars","overlap","afterMs","final"}（#0135，电话上丢掉的回声）；下行音频；{"ev":"tts_first","chunk","ms"}；{"ev":"tts_done","chunk"}；{"ev":"error","code","detail"}。

管线（都是 Pipecat 原生的；自写的只有两头的薄传输、HHBridge、中文收尾规则、AssemblyAI 3.7 的补丁）：
  HHInput → 听写（AssemblyAISTTService，voice_focus=near-field，vad_force_turn_endpoint：VAD 一停就 ForceEndpoint；
  ServiceSwitcher 失败退本机 whisper）→ 幻觉句过滤、繁转简 → 他这一轮（LLMUserAggregator：Silero VAD；开口 MinWordsUserTurnStartStrategy，她说话时要四个字才算插嘴、纯接话不算；
  收尾 SpeechTimeoutUserTurnStopStrategy）→ HHBridge（这一轮的字交给 hhd；hhd 交来的一轮回话照 LLM 流式那样进配音：开头 LLMFullResponseStart、
  每段 LLMTextFrame、say_end 时 LLMFullResponseEnd；开口、说完、插嘴报给 hhd）
  → FishAudioTTSService（drama-3，一轮一个上下文、字来了就送）→ HHOutput（按播放节拍把音频交给 hhd，按时长估是哪一段）
"""
import asyncio
import collections
import json
import math
import os
import re
import struct
import sys
import threading
import time
import wave

JSON_T, UP_T, DOWN_T = 0, 1, 2
IN_RATE, OUT_RATE = 16000, 24000
HALLUCINATIONS = re.compile(r"订阅|訂閱|点赞|點贊|點讚|转发|打赏|字幕|明镜|明鏡|YoYo|Amara|独播|獨播|谢谢观看|謝謝觀看|感谢收看")
_out_lock = threading.Lock()
CJK_GAP = re.compile(r"(?<=[\u3000-\u9fff\uff00-\uffef])\s+(?=[\u3000-\u9fff\uff00-\uffef])")


# 纯接话的词（#0142）：她说话时，他整段（去标点、不分大小写）只由这些词组成，不算插嘴。要增减改这一处
BACKCHANNEL_WORDS = ("嗯嗯", "嗯", "哦", "噢", "啊", "对对", "对", "好的", "好", "行", "是", "喂",
                     "ok", "okay", "yeah", "yes", "hello", "hi", "uh", "um", "mm")
_BACKCHANNEL_RE = re.compile(r"(?:%s)+" % "|".join(re.escape(w) for w in sorted(BACKCHANNEL_WORDS, key=len, reverse=True)))


def is_backchannel(text):
    t = re.sub(r"[\W_]+", "", text or "").lower()   # 标点、空白都去掉：「OK OK」「嗯，好的。」
    return bool(t) and _BACKCHANNEL_RE.fullmatch(t) is not None


def is_stop_word(text, words, final=True):
    """#0175：她说话时，对方的话是叫停短词（不是、等下、停、wait…）就算打断，不管几个字。词表由 hhd 在配置帧里给
    （语言包 forms.speech.stopWords），这里不写死词。规则：
    - 普通词：整句就是它，或以它开头、后面紧跟的是标点、空格（「不是，我是说」「停！」「Wait, wait」算；「不是很」「停车」「等下班」不算）；
    - 「=词」：只有整句就是它才算（「=no」：「no」「No.」算，「no problem」「no way」不算）；
    - 流式半截（final=False）：句尾那个词可能还没说完（「no」→「no problem」、「不是」→「不是很」、「wait」→「waiting」），
      所以半截里词后面必须真有标点或空格才算；「=词」只认最终的一句"""
    t = re.sub(r"^\W+", "", (text or "").lower())
    for w in words or ():
        w = re.sub(r"\s+", r" ", str(w).strip().lower())
        whole = w.startswith("=")
        w = w.lstrip("=").strip()
        if not w:
            continue
        pat = re.escape(w).replace(r"\ ", r"\s+")
        if whole:
            if final and re.fullmatch(pat + r"\W*", t):
                return True
        elif re.match(pat + (r"(?!\w)" if final else r"(?=\W)"), t):
            return True
    return False


def first_line_counts(text):
    """#0159：电话上他还没开过口、她正在放招呼时，这段听写算不算他开口：纯接话算；别的要至少两个汉字（挡回声窗口外一个字的回声尾巴）"""
    return is_backchannel(text) or sum("\u4e00" <= ch <= "\u9fff" for ch in text or "") >= 2


def log(msg):
    sys.stderr.write(f"voice_worker: {msg}\n")
    sys.stderr.flush()


def ids(pieces):
    """the chunk numbers of the pieces in hand, as [1,2] (no words: hhd's log reads this line)"""
    return "[" + ",".join(str(c) for c, _ in pieces) + "]"


def send_frame(kind, payload: bytes):
    with _out_lock:
        sys.stdout.buffer.write(struct.pack(">IB", len(payload), kind) + payload)
        sys.stdout.buffer.flush()


def send_json(o):
    send_frame(JSON_T, json.dumps(o, ensure_ascii=False).encode("utf-8"))


def read_frames(loop, queue):
    """stdin 读线程：一帧一帧放进 asyncio 的队列；读完（hhd 关了 stdin）放一个 None"""
    stdin = sys.stdin.buffer
    try:
        while True:
            head = stdin.read(5)
            if len(head) < 5:
                break
            n, kind = struct.unpack(">IB", head)
            payload = stdin.read(n)
            if len(payload) < n:
                break
            loop.call_soon_threadsafe(queue.put_nowait, (kind, payload))
    finally:
        loop.call_soon_threadsafe(queue.put_nowait, None)


def read_key(path, fields):
    """key 文件：纯文本，或 JSON 里这几个字段之一；读不到给空。key 不写进任何日志"""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read().strip()
    except (OSError, TypeError):
        return ""
    if text.startswith("{"):
        d = json.loads(text)
        return next((d[k] for k in fields if d.get(k)), "")
    return text


def build(cfg):
    """按配置搭一通电话的管线；返回 (task, bridge, info)。cfg.fake 给了就用假的听写和配音（测试用，不连网）"""
    import numpy as np
    from pipecat.audio.vad.silero import SileroVADAnalyzer
    from pipecat.audio.vad.vad_analyzer import VADParams
    from pipecat.frames.frames import (
        BotStartedSpeakingFrame, BotStoppedSpeakingFrame, InputAudioRawFrame, InterimTranscriptionFrame, InterruptionFrame, LLMContextFrame,
        LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame,
        TranscriptionFrame, TTSAudioRawFrame, TTSSpeakFrame, TTSStartedFrame, TTSStoppedFrame, UserStartedSpeakingFrame, UserStoppedSpeakingFrame,
        VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame,
    )
    from pipecat.pipeline.pipeline import Pipeline
    from pipecat.pipeline.worker import PipelineParams, PipelineWorker
    from pipecat.processors.aggregators.llm_context import LLMContext
    from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
    from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
    from pipecat.transports.base_input import BaseInputTransport
    from pipecat.transports.base_output import BaseOutputTransport
    from pipecat.transports.base_transport import TransportParams
    from pipecat.turns.user_start.min_words_user_turn_start_strategy import MinWordsUserTurnStartStrategy
    from pipecat.utils.text.word_count import count_spoken_words
    from pipecat.turns.user_stop.speech_timeout_user_turn_stop_strategy import SpeechTimeoutUserTurnStopStrategy
    from pipecat.turns.user_turn_strategies import UserTurnStrategies

    # #0143: RNNoise (local, free) on the phone line's input before the VAD; it works at 48 kHz, so the filter resamples
    # 16 kHz -> 48 kHz -> 16 kHz itself (soxr stream resamplers) and buffers 10 ms (480 samples at 48 kHz) of audio
    audio_in_filter = None
    if cfg.get("denoise", True):
        try:
            from pipecat.audio.filters.rnnoise_filter import RNNoiseFilter
            import pyrnnoise  # noqa: F401  (the filter only logs an error when it is missing; we want to know here)
            audio_in_filter = RNNoiseFilter()
            log("denoise: rnnoise on")
        except Exception as e:   # no pyrnnoise: the call goes on without the filter rather than not at all
            log(f"denoise: unavailable, off ({e})")
    else:
        log("denoise: off")
    params = TransportParams(audio_in_enabled=True, audio_in_sample_rate=IN_RATE, audio_in_filter=audio_in_filter, audio_out_enabled=True,
                             audio_out_sample_rate=OUT_RATE, audio_out_auto_silence=False)
    vad_stop_s = float(cfg.get("vadStop", 0.2))   # the VAD calls a stop after this much silence
    pieces = []   # 这一轮交给配音的那几段：[编号, 字数]，按先后（一轮一条流，播到哪段按时长估，见 HHOutput.chunk_now）
    turn_text = []   # 这一轮交给配音的字（超长音频存档时一起记下，第 7 步）
    info = {"src": "assemblyai", "asr_started": None, "ready": False}
    # #0135：她的声音在麦克风那头的时钟上（收到的上行音频累计毫秒）什么时候在出：[[开始, 结束], …]，和她说的字 [(时刻, 字), …]。
    # 用麦克风的时钟、不用挂钟：工作进程载模型那几秒收到的音频是载好以后一口气灌进管线的，挂钟对不上那时的回声
    info["mic_ms"], info["spans"], info["said"] = 0.0, [], collections.deque(maxlen=64)

    def her_audio(start, ms, text=None):
        """她的一段声音（工作进程配的，或 hhd 自己放的招呼 echo_ref）：麦克风时钟上从 start 起 ms 毫秒"""
        sp = info["spans"]
        if sp and start - sp[-1][1] <= 300:
            sp[-1][1] = max(sp[-1][1], start + ms)
        else:
            sp.append([start, start + ms])
            del sp[:-32]
        if text:
            info["said"].append((start, text))

    class HHInput(BaseInputTransport):
        """hhd 送来的上行音频 → InputAudioRawFrame"""

        def __init__(self):
            super().__init__(params)
            self.audio = asyncio.Queue()
            self._feed_task = None

        async def start(self, frame):
            await super().start(frame)
            await self.set_transport_ready(frame)
            if not self._feed_task:
                self._feed_task = self.create_task(self._feed())
            info["ready"] = True

        async def _feed(self):
            while True:
                pcm = await self.audio.get()
                await self.push_audio_frame(InputAudioRawFrame(audio=pcm, sample_rate=IN_RATE, num_channels=1))

        async def _stop_feed(self):
            if self._feed_task:
                await self.cancel_task(self._feed_task)
                self._feed_task = None

        async def stop(self, frame):
            await super().stop(frame)
            await self._stop_feed()

        async def cancel(self, frame):
            await super().cancel(frame)
            await self._stop_feed()

    diag_dir = cfg.get("diagDir") or ""
    # #0110：配音编话怎么办。cut（默认）：认定在编就掐在停顿处；judge：只记一笔「本该在哪掐」，照第 12 步的上限截；off：不判
    overrun_mode = str(cfg.get("fishOverrun") or "cut")
    from overrun import Meter, judge

    def long_audio(chars, audio_s, text, pcm):
        """一轮的音频比字该念的长 4 倍以上（11-22 23:44：「嗯 听到了」配出约 10 s；lab 24 次 2 次 8–18 s）：记一条，
        有诊断目录就把音频和字存一份（只存本机、不发，留最近 LONG_KEEP 个），好拿去听写看多出来的是什么"""
        if not chars or audio_s <= 4 * max(chars / 3.8, 0.5):
            return
        log(f"tts: long audio {audio_s:.1f} s for {chars} chars")
        if not diag_dir:
            return
        try:
            os.makedirs(diag_dir, exist_ok=True)
            name = "long-" + time.strftime("%Y%m%d-%H%M%S") + f"-{int(time.time() * 1000) % 1000:03d}"
            with wave.open(os.path.join(diag_dir, name + ".wav"), "wb") as w:
                w.setnchannels(1); w.setsampwidth(2); w.setframerate(OUT_RATE); w.writeframes(pcm)
            with open(os.path.join(diag_dir, name + ".json"), "w") as f:
                json.dump({"text": text, "chars": chars, "audioSec": round(audio_s, 2), "keptSec": round(len(pcm) / (OUT_RATE * 2), 2)}, f, ensure_ascii=False)
            kept = sorted(f[:-4] for f in os.listdir(diag_dir) if f.startswith("long-") and f.endswith(".wav"))
            for old in kept[:-LONG_KEEP]:
                for ext in (".wav", ".json"):
                    try:
                        os.remove(os.path.join(diag_dir, old + ext))
                    except FileNotFoundError:
                        pass
            log(f"tts: long audio kept as {name}")
        except OSError as e:
            log(f"tts: long audio not kept: {e}")

    class SegmentMeter(FrameProcessor):
        """只记日志（第 7 步）：他每截话（VAD 开口到停嘴，加开口前 0.3 s）多长、多响（有声帧的 p90）、她当时在不在说。
        下一通电话出事时有证据看是电视还是他。不改任何东西"""

        def __init__(self):
            super().__init__()
            self.pre = collections.deque(maxlen=15)
            self.cur = None
            self.bot = False
            self.carry = b""

        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            if isinstance(frame, InputAudioRawFrame):
                b = self.carry + frame.audio
                n = len(b) // 640 * 640
                if n:   # numpy：每 20 ms 一次，纯 Python 逐个采样算在全套并行时拖慢了输出节拍
                    x = np.frombuffer(b[:n], np.int16).astype(np.float32).reshape(-1, 320)
                    for d in (20 * np.log10(np.sqrt((x * x).mean(axis=1)) + 1)).tolist():
                        self.pre.append(d)
                        if self.cur is not None:
                            self.cur.append(d)
                self.carry = b[n:]
            elif isinstance(frame, VADUserStartedSpeakingFrame):
                self.cur = list(self.pre)
            elif isinstance(frame, VADUserStoppedSpeakingFrame) and self.cur is not None:
                top = max(self.cur) if self.cur else 0
                v = sorted(x for x in self.cur if x > top - 25)
                p90 = v[int(0.9 * (len(v) - 1))] if v else 0
                log(f"segment: ms={len(self.cur) * 20} p90_db={p90:.1f} bot={'yes' if self.bot else 'no'}")
                self.cur = None
            elif isinstance(frame, BotStartedSpeakingFrame):
                self.bot = True
            elif isinstance(frame, BotStoppedSpeakingFrame):
                self.bot = False
            await self.push_frame(frame, direction)

    class HHOutput(BaseOutputTransport):
        """配出来的音频按播放节拍交给 hhd，标上是哪一段。原生的输出把 TTSStartedFrame、音频、TTSStoppedFrame 排在同一条播放队列里、
        按顺序 push 出来，所以在这里认得出现在播的是哪一段（插嘴时 hhd 只记播到的）"""

        def __init__(self):
            super().__init__(params)
            self.chunk = None
            self.played_ms = 0.0   # 这一轮已经交出去的音频
            self.rate = 4.8        # 一秒念几个字（第 7 步一条流不逐段 flush：lab 11-23 约 200 ms 一个字），每轮完了按这一轮实际的校一下
            self.playing = False   # 有一段在配、在播
            self.quiet = False   # 插嘴了：这一段剩下的不再交出去（等下一段开始）
            self.first = False
            self.t0 = 0.0
            self._send_at = 0.0
            self._interval = 0.0
            self.turn_audio = []   # 这一轮交出去的音频（超长时存档用，最多 LONG_KEEP_S 秒）
            self.cut_logged = False   # 这一轮超出字数能念的长度、截了，已经记过一笔
            self.voiced = False   # some audio of this turn went out (set back when hhd starts a turn)
            # #0110：按 Fish 已经送到的音频判编话（overrun.py），不等播到。到达这头的计数在 Fish 的 TTSStartedFrame 进来时清零
            self.meter = None      # 这一轮到了的音频的响度；判过了就是 None，不再算
            self.cut_ms = None     # 认定在编以后掐在这一轮的第几毫秒（fishOverrun=cut 时才用）
            self.drops = [0, 0]    # #0137：这一段配音里因为「没有当前段」「插嘴压着」丢掉的音频帧数（TTSStopped 时记一笔、清零）

        async def setup(self, setup):
            await super().setup(setup)
            self._interval = self.audio_chunk_size / (OUT_RATE * 2)

        async def start(self, frame):
            await super().start(frame)
            await self.set_transport_ready(frame)

        async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
            if direction == FrameDirection.DOWNSTREAM and isinstance(frame, (TTSStartedFrame, TTSStoppedFrame)):
                self.flush_drops()
            if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TTSStartedFrame):
                self.chunk, self.played_ms, self.turn_audio, self.cut_logged = (pieces[0][0] if pieces else self.chunk), 0.0, [], False
                self.first, self.t0, self.quiet, self.playing = True, time.perf_counter(), False, True
            elif direction == FrameDirection.DOWNSTREAM and isinstance(frame, TTSStoppedFrame) and (self.chunk is not None or pieces):
                self.playing = False
                if pieces and not self.voiced and not self.quiet:   # the voice service gave nothing for this turn (it failed)
                    log(f"tts: nothing voiced chunk={self.chunk} pieces={ids(pieces)} quiet={'yes' if self.quiet else 'no'}")   # #0137
                    send_json({"ev": "error", "code": "tts", "detail": "nothing voiced"})
                chars, speech_s = sum(n for _, n in pieces), self.played_ms / 1000 - PIECE_PAUSE_S * len(pieces)
                if not self.quiet and chars and speech_s > 0.5:   # 这一轮念完了：按实际的字数和时长校语速
                    self.rate = 0.7 * self.rate + 0.3 * chars / speech_s
                last = pieces[-1][0] if pieces else self.chunk
                if not self.quiet:
                    long_audio(chars, self.played_ms / 1000, "".join(turn_text), b"".join(self.turn_audio))
                pieces.clear()
                turn_text.clear()
                self.turn_audio = []
                send_json({"ev": "tts_done", "chunk": last})
            await super().push_frame(frame, direction)

        def flush_drops(self):
            """#0137：音频到了、一帧也没往外交的（没有当前段 / 插嘴压着），原来看不见：一段配音开始、收尾时记一笔"""
            if any(self.drops):
                log(f"tts: dropped nochunk={self.drops[0]} quiet={self.drops[1]} chunk={self.chunk} pieces={ids(pieces)}")
                self.drops = [0, 0]

        def chunk_now(self):
            """一轮一条流时，现在播的是哪一段：Fish 的音频不带是哪段字的，按已经交出去的时长、照字数比例估（误差一段以内）。
            pipecat 在 Fish 下给每句推的 TTSTextFrame 是在字送出去时排进队列的，不是开始播的时候，认不了"""
            left = self.played_ms / 1000
            for chunk, n in pieces:
                left -= n / self.rate + PIECE_PAUSE_S
                if left < 0:
                    return chunk
            return pieces[-1][0] if pieces else self.chunk

        async def process_frame(self, frame, direction):
            if direction == FrameDirection.DOWNSTREAM and overrun_mode != "off":
                if isinstance(frame, TTSStartedFrame):
                    self.meter, self.cut_ms = Meter(), None
                elif isinstance(frame, TTSAudioRawFrame) and self.meter is not None:
                    self.overrun_check(frame.audio)
            await super().process_frame(frame, direction)
            if isinstance(frame, InterruptionFrame):
                pieces.clear()
                turn_text.clear()
                self._send_at = 0.0
                self.meter, self.cut_ms = None, None

        def overrun_check(self, pcm):
            """Fish 送来一块音频（还没播）：到了的已经超过字数能念的上限，就是在编，定掐点（overrun.py）"""
            self.meter.feed(pcm)
            chars = sum(n for _, n in pieces)
            v = judge(self.meter.db, chars)
            if not v:
                return
            self.meter = None
            played = self.played_ms / 1000
            cut = max(v["cut_s"], played)
            pause = f"{v['pause_s']:.2f} s" if v["pause_s"] is not None else "none"
            if overrun_mode == "cut":
                self.cut_ms = cut * 1000
                log(f"tts: overrun, cut at {cut:.2f} s (pause at {pause}), proven at {played:.2f} s played, "
                    f"{v['arrived_s']:.1f} s arrived for {chars} chars")
            else:
                log(f"tts: overrun (judge only), would cut at {cut:.2f} s (pause at {pause}), proven at {played:.2f} s played, "
                    f"{v['arrived_s']:.1f} s arrived for {chars} chars")


        def busy(self):
            """她这一轮的话已经交给配音了（在配、在路上、在播）"""
            return bool(pieces) or (self.playing and not self.quiet)

        def hush(self):
            """插嘴：马上不再交音频。原生的打断要穿过配音才到这里，Fish 被打断时先断开重连 WebSocket 再往下传，
            lab 11-21 量到这一段要约 700 ms，这期间排着的音照样会播出去"""
            self.quiet = True
            pieces.clear()
            turn_text.clear()

        async def write_audio_frame(self, frame):
            if self.chunk is None or self.quiet:
                self.drops[1 if self.quiet else 0] += 1   # #0137
                return True
            self.chunk = self.chunk_now()
            self.voiced = True
            if self.first:
                self.first = False
                send_json({"ev": "tts_first", "chunk": self.chunk, "ms": round(1000 * (time.perf_counter() - self.t0))})
            self.played_ms += len(frame.audio) / (OUT_RATE * 2 / 1000)
            if self.played_ms <= LONG_KEEP_S * 1000:
                self.turn_audio.append(frame.audio)   # 存档要全的：截掉的那截也存（第 12 步）
            # 这一轮的音频比交出去的字能念的长太多（Fish 在编话）：超出的不往外交（#0099 第 12 步）
            limit_ms = (sum(n for _, n in pieces) * CUT_S_PER_CHAR + CUT_PAD_S) * 1000
            if self.cut_ms is not None:   # #0110：已经认定在编，掐在停顿处（比上限早，编的那段还没开始）
                limit_ms = min(limit_ms, self.cut_ms)
            if self.played_ms > limit_ms:
                if not self.cut_logged:
                    self.cut_logged = True
                    log(f"tts: audio over the words' length, cut at {limit_ms / 1000:.2f} s for {sum(n for _, n in pieces)} chars")
                return True
            send_frame(DOWN_T, struct.pack(">I", self.chunk) + frame.audio)
            her_audio(info["mic_ms"], len(frame.audio) / (OUT_RATE * 2 / 1000))   # #0135：这一截真放出去了，回声窗口跟着它
            # 像声卡一样按节拍交：一下子全交出去，插嘴时就截不住了（原生 WebSocket 输出也是这么做的）
            now = time.monotonic()
            wait = max(0.0, self._send_at - now)
            await asyncio.sleep(wait)
            self._send_at = (now if wait == 0 else self._send_at) + self._interval
            return True

    class DropHallucinations(FrameProcessor):
        """whisper 在静音、噪声上编出来的话整句丢掉；字转简体"""

        def __init__(self):
            super().__init__()
            from opencc import OpenCC
            self.t2s = OpenCC("t2s")

        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            if isinstance(frame, TranscriptionFrame):
                if HALLUCINATIONS.search(frame.text or ""):
                    log(f"dropped a whisper hallucination ({len(frame.text)} chars)")
                    return
                frame.text = self.t2s.convert(frame.text or "")
            await self.push_frame(frame, direction)

    # #0135（11-28 19:40 gavin 开外放）：她的声音从他喇叭漏回麦克风，回声听写出两个字就算插嘴把她掐了，剩下那截「听不懂你」又当他的话答了。
    # 电话上（echoGuard，hhd 只给 twilio 的通话开）：开头落在她出声期间、或她停下 0.3 s 以内的那一截，听写要五个字以上、大半不是她刚说的字、
    # 有汉字，才往下交（往下交了照旧两个字算插嘴）；不然当回声丢掉：不插嘴、不答，报一个 echo 给 hhd 记日志。网页电话不开这一格
    ECHO_MIN_CHARS, ECHO_OVERLAP, ECHO_ONSET_MS, ECHO_SAID_MS = 5, 0.6, 300, 20_000   # 她一轮最长念十来秒：这一轮开头交的字也要算
    ECHO_COMMON = set("你我他她它的了吗呢啊嗯是吧呀哦哈么个这那就也都在有不")

    class EchoGate(FrameProcessor):
        """电话上她自己的回声不当他的话（#0135）。也数麦克风的时钟（上行音频走到这里的毫秒）"""

        def __init__(self, on):
            super().__init__()
            self.on = on
            self.onset = None      # 这一截开口时的麦克风时刻
            self.told = False      # 这一截丢过的 interim 报过了

        def judge(self, text):
            """是回声就回 (why, 字数, 重合, 开口距她停下多少毫秒)；不在她出声那会儿、或像他的话，回 None"""
            onset = self.onset if self.onset is not None else info["mic_ms"]
            span = next((sp for sp in reversed(info["spans"]) if sp[0] <= onset <= sp[1] + ECHO_ONSET_MS), None)
            if span is None:
                return None
            cjk = [ch for ch in text if "\u4e00" <= ch <= "\u9fff"]
            ref = set("".join(t for at, t in info["said"] if onset - ECHO_SAID_MS <= at <= span[1]))
            content = [ch for ch in cjk if ch not in ECHO_COMMON]
            overlap = sum(ch in ref for ch in content) / len(content) if content else 1.0
            why = "no-cjk" if not cjk else "short" if len(cjk) < ECHO_MIN_CHARS else "overlap" if overlap >= ECHO_OVERLAP else None
            return (why, len(cjk), round(overlap, 2), round(onset - span[1])) if why else None

        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            if isinstance(frame, InputAudioRawFrame):
                info["mic_ms"] += len(frame.audio) / (IN_RATE * 2 / 1000)
            elif isinstance(frame, VADUserStartedSpeakingFrame):
                self.onset, self.told = info["mic_ms"], False
            elif self.on and isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)) and (frame.text or "").strip():
                v = self.judge(frame.text)
                if v:
                    final = isinstance(frame, TranscriptionFrame)
                    why, chars, overlap, after = v
                    log(f"echo: dropped ({why}) chars={chars} overlap={overlap} afterMs={after} final={'yes' if final else 'no'}")
                    if final or not self.told:
                        self.told = self.told or not final
                        send_json({"ev": "echo", "why": why, "chars": chars, "overlap": overlap, "afterMs": after, "final": final})
                    return
            await self.push_frame(frame, direction)

    LONG_KEEP, LONG_KEEP_S = 20, 120   # 超长音频存档：留最近 20 个，每个最多存 120 s
    # 一轮音频最多：交出去的字数 × 0.4 s + 3 s，超出的不往外交（第 12 步）。真电话里正常约 0.23 s 一个字、长句 0.28；
    # Fish 编话那两次是 4 字 9.8 s、9 字 12.3 s。2 个字的应答最长量到 3.1 s，所以加 3 s 的底
    CUT_S_PER_CHAR, CUT_PAD_S = 0.4, 3.0
    PIECE_PAUSE_S = 0.05   # 估「播到哪段」时每段加的停顿：第 6 步逐段 flush 时 0.45 s；第 7 步一条流接着念，段界上基本不停（lab 11-23）

    class HHBridge(FrameProcessor):
        """快脑在 hhd 里：他这一轮说完的字交给 hhd（不往下给 LLM）；hhd 交来的每一段变成 TTSSpeakFrame；开口、说完、插嘴报给 hhd"""

        def __init__(self):
            super().__init__()
            self.bot_speaking = False
            self.in_turn = False

        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            if isinstance(frame, LLMContextFrame):
                text = ""
                for m in reversed(frame.context.get_messages()):
                    if m.get("role") == "user":
                        c = m.get("content")
                        text = c if isinstance(c, str) else "".join(p.get("text", "") for p in c if isinstance(p, dict))
                        break
                text = CJK_GAP.sub("", text)   # 原生拼几截时中间加空格：中文字、中文标点之间不要
                src = info.pop("line_src", None) or info["src"]
                send_json({"ev": "stt", "text": text, "final": True, "ms": info.pop("stt_ms", 0), "src": src})
                return
            if isinstance(frame, UserStartedSpeakingFrame):
                send_json({"ev": "vad", "state": "start"})
                # 她在说，或者她的回答已经交给配音、还没出声（撤回重问）：都先掐掉，告诉 hhd
                if self.bot_speaking or info["output"].busy():
                    o = info["output"]   # #0137：谁让她闭嘴的、当时手里有哪几段（只记编号，不记字）
                    log(f"barge: busy={'yes' if o.busy() else 'no'} bot={'yes' if self.bot_speaking else 'no'} pieces={ids(pieces)} chunk={o.chunk} quiet={'yes' if o.quiet else 'no'}")
                    info["output"].hush()
                    at = info.get("vad_start_at")   # from the VAD hearing him start to her audio hushed
                    send_json({"ev": "barge", **({"hushMs": round(1000 * (time.monotonic() - at))} if at is not None else {})})
            elif isinstance(frame, UserStoppedSpeakingFrame):
                at = info.pop("vad_stop_at", None)   # from his last sound (the VAD's stop less its silence) to his turn judged over
                send_json({"ev": "vad", "state": "end", **({"stopMs": round(1000 * (time.monotonic() - at + vad_stop_s))} if at is not None else {})})
            elif isinstance(frame, BotStartedSpeakingFrame):
                self.bot_speaking = True
            elif isinstance(frame, BotStoppedSpeakingFrame):
                self.bot_speaking = False
            await self.push_frame(frame, direction)

        async def say(self, chunk, text):
            """一轮回话一条流（#0099 第 6 步，主人 11-22「一直开那个 stream」）：照 LLM 服务的标准做法，这一轮第一段到时
            LLMFullResponseStartFrame，每段一个 LLMTextFrame，hhd 说说完了再 LLMFullResponseEndFrame。一段一个 TTSSpeakFrame 时
            每段自开一个配音上下文，Fish 服务要等前一个结束（空闲 3 s）才配下一段，11-22 真电话里两段之间空了 0.45–2.2 s"""
            if not self.in_turn:
                self.in_turn = True
                info["output"].voiced = False
                info["output"].flush_drops()
                await self.push_frame(LLMFullResponseStartFrame())
            pieces.append([chunk, len(text)])
            turn_text.append(text)
            info["said"].append((info["mic_ms"], text))
            # 段尾不是标点就补一个空格（第 7 步）：Haiku 拿空格当停顿，hhd 在空格处切段、空格不交；一条流里不补，前后两段的字
            # 就粘在一起。补成「，」时 Fish 每个逗号停 400–700 ms（lab 11-23：每轮 2 处），补空格它就接着念（每轮 0–1 处）
            await self.push_frame(LLMTextFrame(text=text if re.search(r"[，。！？、；：,.!?;:…~～\s]$", text) else text + " "))

        async def say_end(self):
            if self.in_turn:
                self.in_turn = False
                await self.push_frame(LLMFullResponseEndFrame())

        async def clear(self):
            self.in_turn = False
            info["output"].hush()
            await self.broadcast_interruption()

    from turn_rule import unfinished

    class BackchannelAwareStart(MinWordsUserTurnStartStrategy):
        """她说话时，他整段只由接话的词组成（嗯、好的、OK OK、Hello…，BACKCHANNEL_WORDS）不算插嘴（#0142）；
        叫停短词（语言包 stopWords，规则见 is_stop_word）不够字数也算插嘴（#0175）；
        她没在说话时，他任何一个字都是开口，照旧"""

        async def handle_user_turn_started(self):
            info["he_spoke"] = True
            await super().handle_user_turn_started()

        async def _handle_transcription(self, frame):
            # #0159：电话上他还没开过口、她正在放招呼（外拨一接通就放）：他回的「喂」「你好」是纯接话、不到四个字，按原门槛整句被丢，
            # hhd 没听见一个字，20 s 后当没人说话挂了。这一次不用「她在说」当门槛（局部判断，不改 self._bot_speaking）：
            # 纯接话照样算开口；别的要至少两个汉字，挡住回声门窗口外的一个字的回声尾巴。回声窗口里的由 EchoGate 先挡过
            if self._bot_speaking and cfg.get("echoGuard") and not info.get("he_spoke"):
                if first_line_counts(frame.text):
                    await self.report_user_turn_started()
                else:
                    self._swallowed(frame, "first-short", 2)
                    await self.trigger_reset_aggregation()
                return
            # #0175：叫停短词（「不是」「等下」「停」）不到四个字，也不是接话：整句是它或以它开头就立刻算插嘴
            if self._bot_speaking and is_stop_word(frame.text, cfg.get("stopWords"), isinstance(frame, TranscriptionFrame)):
                await self.report_user_turn_started()
                return
            if self._bot_speaking and is_backchannel(frame.text):
                self._swallowed(frame, "backchannel", self._min_words)
                await self.trigger_reset_aggregation()
                return
            if self._bot_speaking and count_spoken_words(frame.text) < self._min_words:
                self._swallowed(frame, "min-words", self._min_words)
            await super()._handle_transcription(frame)

        def _swallowed(self, frame, rule, need):
            """#0159：一段听写被插嘴门槛吃掉、没成他的话：只记哪条规则和字数，不记字（只记最终的，interim 每几十毫秒一条会刷屏）"""
            if isinstance(frame, TranscriptionFrame):
                log(f"swallowed: rule={rule} words={count_spoken_words(frame.text)} chars={len((frame.text or '').strip())} need={need}")

    class ChineseTurnStop(SpeechTimeoutUserTurnStopStrategy):
        """原生的静音收尾，加中文规则（turn_rule.py）：到点该收尾时，这句像没说完（「嗯」「首先」「就是」「我觉得」收尾），
        就接着等，从他停嘴算最多等 holdMax 秒；这期间他又开口，原生的逻辑会作废这次等待，同一句接着往下拼"""

        def __init__(self, hold, **kw):
            super().__init__(**kw)
            self._hold = hold
            self._stopped_at = None
            self._holding = False   # 现在这个计时是「像没说完」的那次等
            self._said = ""   # 这一轮到现在的字：原生的 _text 在 MinWords 每次又报「开口」时会清掉，规则要看整句

        async def handle_user_turn_stopped(self):
            self._said = ""
            await super().handle_user_turn_stopped()

        async def _handle_transcription(self, frame):
            self._said += frame.text or ""
            holding = self._user_speech_timeout_task is not None and self._holding
            await super()._handle_transcription(frame)
            # 在等的时候来了新的一截（最后那截的字常常晚到）：整句重判，像说完了就不等了
            if holding and self._user_speech_timeout_task is not None and not self._vad_user_speaking and not unfinished(self._said):
                await self.task_manager.cancel_task(self._user_speech_timeout_task)
                self._user_speech_timeout_task, self._holding = None, False
                await self.report_user_turn_stopped()

        @property
        def decision_scheduled(self):
            return self._user_speech_timeout_task is not None

        async def _handle_vad_user_stopped_speaking(self, frame):
            self._stopped_at = info["vad_stop_at"] = time.monotonic()
            await super()._handle_vad_user_stopped_speaking(frame)

        async def _handle_vad_user_started_speaking(self, frame):
            info["vad_start_at"] = time.monotonic()
            await super()._handle_vad_user_started_speaking(frame)

        async def _maybe_report_user_turn_stopped(self):
            if self._vad_user_speaking or (self._wait_for_transcript and not self._text):
                return
            if not (self._user_speech_wait_done and self._stt_wait_done):
                return
            if unfinished(self._said):
                left = self._hold - (time.monotonic() - (self._stopped_at or time.monotonic()))
                log(f"turn: reads unfinished (…{self._said[-4:]}), holding {max(0.0, left):.2f}s")
                if left > 0.02:
                    self._user_speech_wait_done = False
                    self._user_speech_timeout_task = self.task_manager.create_task(self._hold_then_report(left), f"{self}::hold")
                    self._holding = True
                    return
            await self.report_user_turn_stopped()

        async def _hold_then_report(self, secs):
            try:
                await asyncio.sleep(secs)
            except asyncio.CancelledError:
                return
            finally:
                self._user_speech_timeout_task, self._holding = None, False
            if not self._vad_user_speaking:
                await self.report_user_turn_stopped()

    fake = cfg.get("fake")
    if fake and fake.get("aai"):
        stt, tts = fake_aai_chain(cfg, fake, info), fake_services(fake, cfg)[1]
    elif fake:
        stt, tts = [fake_services(fake, cfg)[0]], fake_services(fake, cfg)[1]
        info["src"] = "fake"
    else:
        stt, tts = real_stt(cfg, info), real_tts(cfg)
    vad = SileroVADAnalyzer(params=VADParams(stop_secs=vad_stop_s))
    agg = LLMContextAggregatorPair(LLMContext(), user_params=LLMUserAggregatorParams(
        vad_analyzer=vad,
        user_turn_strategies=UserTurnStrategies(
            start=[BackchannelAwareStart(min_words=int(cfg.get("bargeWords", 4)))],
            stop=[ChineseTurnStop(float(cfg.get("holdMax", 1.6)), user_speech_timeout=float(cfg.get("turnWait", 0.2)))],
        ),
        user_turn_stop_timeout=float(cfg.get("turnMax", 2.0)),   # 兜底：他这么久没动静，这一轮就算完
        # 没字的一轮一律不答（pipecat 的选项）：默认「打断了她的空轮也答」，桥就会把他上一句又交一遍
        # （lab 11-22：电视叠 -6 dB、voice_focus 压掉了电视的字，那一截打断了她，上一句交了两次）
        empty_user_turn=None,
    ))
    inp, out, bridge = HHInput(), HHOutput(), HHBridge()
    pipeline = Pipeline([inp, *stt, DropHallucinations(), EchoGate(bool(cfg.get("echoGuard"))), SegmentMeter(), agg.user(), bridge, tts, out])
    task = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=IN_RATE, audio_out_sample_rate=OUT_RATE))
    info["input"], info["output"], info["her_audio"] = inp, out, her_audio
    return task, bridge, info


def real_stt(cfg, info):
    """AssemblyAI 流式（vad_force_turn_endpoint：我们的 VAD 停了就 ForceEndpoint），报出用不下去的错时 ServiceSwitcher 换到
    本机 whisper；asr 配成 whisper、或者没有 AssemblyAI 的 key，就只用 whisper。返回要接进管线的那几格"""
    from pipecat.services.whisper.stt import WhisperSTTServiceMLX
    from pipecat.transcriptions.language import Language
    whisper = WhisperSTTServiceMLX(settings=WhisperSTTServiceMLX.Settings(model=cfg.get("sttModel"), language=Language.ZH))
    key = read_key(cfg.get("asrKeyFile", ""), ("assemblyai_api_key", "api_key", "key")) if cfg.get("asr", "assemblyai") == "assemblyai" else ""
    if not key:
        info["src"] = "whisper"
        log("asr: whisper only")
        return [whisper]
    info["asr_wait"] = True   # #0177: ready waits for AssemblyAI's connection (or the switch to whisper)
    return stt_chain(info, assemblyai_37(key, cfg, info), whisper)


def stt_chain(info, aai, whisper):
    """听写那一格：pipecat 的 ServiceSwitcher（标准用法）——AssemblyAI 报出用不下去的错，就换到本机 whisper，并告诉 hhd。
    第 5 步还有一层自写的「停嘴 0.8 s 没最终字就交 whisper」（AudioTap、LateFinal），第 6 步删了（主人 11-22「直接用人家做好的」）：
    lab 里它跟 voice_focus 打架——AssemblyAI 照设计不给屋里电视声字，它却把那几截交给 whisper，电视台词又成了他说的；
    还出过一句交两次。真服务实测最终字都在 0.16–0.42 s 到，这层一次没真用上"""
    from pipecat.pipeline.service_switcher import ServiceSwitcher, ServiceSwitcherStrategyFailover
    info["asr_started"] = time.monotonic()
    sw = ServiceSwitcher(services=[aai, whisper], strategy_type=ServiceSwitcherStrategyFailover)

    @sw.strategy.event_handler("on_service_switched")
    async def _switched(_s, service):
        info["src"] = "whisper" if service is whisper else "assemblyai"
        info["asr_ok"] = True   # #0177: the switch to whisper also ends the wait
        log(f"asr: switched to {info['src']}")
        send_json({"ev": "error", "code": "asr", "detail": f"switched to {info['src']}"})

    return [sw]


def fake_aai_chain(cfg, fake, info):
    """测试用：真的那一格接线（ServiceSwitcher），换上假的 AssemblyAI 和假的 whisper（不连网、不载模型）。
    fake.aai：ok（VAD 一停按脚本出最终字；空字不往下交，像 pipecat 那样）、error（他一开口就报用不下去的错）、silent（不出字）"""
    from pipecat.frames.frames import TranscriptionFrame, VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame
    from pipecat.processors.frame_processor import FrameProcessor
    from pipecat.utils.time import time_now_iso8601
    script = collections.deque(fake.get("stt", []))
    mode = fake["aai"]
    final = lambda text: TranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601(), finalized=True)

    class FakeAAI(FrameProcessor):
        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            await self.push_frame(frame, direction)
            if isinstance(frame, VADUserStartedSpeakingFrame) and mode == "error" and self.is_usable:
                await self.set_usable(False)
                await self.push_error("fake AssemblyAI: the connection was refused")
            elif isinstance(frame, VADUserStoppedSpeakingFrame) and script:
                text = script.popleft()["final"]
                if mode == "ok" and text:   # 空字 pipecat 不往下交（services/assemblyai/stt.py 的 _handle_transcription）
                    await self.push_frame(final(text))

    class FakeWhisper(FrameProcessor):
        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            await self.push_frame(frame, direction)
            if isinstance(frame, VADUserStoppedSpeakingFrame):
                await self.push_frame(final(fake.get("whisperText", "")))

    info["src"] = "assemblyai"
    # #0177: the fake's connection comes up fake.aaiConnectMs after the pipeline starts (0 = at once); ready waits for it as it does for the real one
    info["asr_wait"] = True
    delay = float(fake.get("aaiConnectMs", 0)) / 1000
    if mode == "error" or delay <= 0:
        info["asr_ok"] = True
    else:
        async def _up():
            await asyncio.sleep(delay)
            info["asr_ok"] = True
        info["asr_up"] = _up   # started in main with the pipeline
    return stt_chain(info, FakeAAI(), FakeWhisper())


def assemblyai_37(key, cfg, info=None):
    """Pipecat 1.16 的 AssemblyAI 服务早于 assemblyai-stt-3-7-realtime-agent（11-17）：不认它是 U3 Pro，mode 也不能是 manual。
    补两处：把 3.7 当成 U3 Pro（mode、partial 这些参数才会发出去）；Pipecat 断句模式下用 manual、不设 min/max_turn_silence
    （U3 Pro 那条路会把 max_turn_silence 设成 100 ms，manual 下那边就每 100 ms 收一次尾）"""
    from pipecat.services.assemblyai import stt as aai_mod
    if not any(p.startswith("assemblyai-stt-3-7") for p in aai_mod.U3_PRO_MODEL_PREFIXES):
        aai_mod.U3_PRO_MODEL_PREFIXES = aai_mod.U3_PRO_MODEL_PREFIXES + ("assemblyai-stt-3-7",)

    class AssemblyAI37(aai_mod.AssemblyAISTTService):
        def _configure_pipecat_turn_mode(self, settings, is_u3_pro):
            if str(settings.model).startswith("assemblyai-stt-3-7-realtime-agent"):
                settings.mode = "manual"
                return
            super()._configure_pipecat_turn_mode(settings, is_u3_pro)

        def hh_describe(self):
            """连接参数，给日志看（第 7 步）：模型、voice_focus 这些，不带 key、token"""
            from urllib.parse import parse_qsl, urlparse
            q = [(k, v) for k, v in parse_qsl(urlparse(self._build_ws_url()).query) if "token" not in k.lower() and "key" not in k.lower()]
            return " ".join(f"{k}={v}" for k, v in q)

        async def _connect(self):
            await super()._connect()
            if info is not None:
                info["asr_ok"] = True   # #0177
            log(f"asr: connected {self.hh_describe()}")

    return AssemblyAI37(api_key=key, vad_force_turn_endpoint=True,
                        api_endpoint_base_url=cfg.get("asrUrl") or "wss://streaming.assemblyai.com/v3/ws",
                        settings=AssemblyAI37.Settings(model=cfg.get("asrModel") or "assemblyai-stt-3-7-realtime-agent",
                                                       # 只认离手机近的那个声音（11-22：屋里电视的台词被当成他说的）
                                                       voice_focus=cfg.get("asrVoiceFocus") or None,
                                                       # #0165 (12-02 00:17: her name heard as an English one): the names it is to listen for, from hhd (config and her list)
                                                       keyterms_prompt=keyterms(cfg)))


def keyterms(cfg):
    """#0165：听写要偏向的词（名字）：hhd 从配置和名单给，空的就不发；去重、限 100 个、每个不超过 50 字（AssemblyAI 的上限）"""
    out = []
    for w in cfg.get("asrKeyterms") or []:
        w = str(w).strip()
        if w and len(w) <= 50 and w not in out:
            out.append(w)
    return out[:100] or None


def flush_once(cfg):
    """配音这一轮的 flush 我们自己管（#0099 第 7 步，review0099a r36）。Fish 收到的字攒着，flush 了才配；pipecat 只在这一轮收尾、
    而且这一轮的音频上下文还开着时 flush 一次，上下文又是 1 s（fishStopMs）没音频就收掉——字送了没 flush，上下文先没了：
    lab 11-23 真 Fish，一段字 1.5 s 后才 say_end，这一轮一声没出（3/3），三段 0/1.2/1.5 s，第一声 2.0 s、标成第 2 段。所以：
    - 等音频等到 1 s 还有没 flush 的字：先 flush、接着等（flush 了、声音还没回来的，最多再等 5 s），上下文不收；
    - 连接断了、或者已经换了一条：旧连接上送的字在 Fish 那头跟着没了，留着上下文救不回来（r38：留 10 s 反而把下一轮压了
      约 5 s、声音标成上一轮第 1 段）。记一条「丢了几个字」，不 flush、不等，上下文照原样 1 s 收掉；
    - 这一轮收尾（say_end → LLMFullResponseEnd）：pipecat 在上下文还开着时调 flush_audio，到这里 flush 剩下的字（r37：原来另有
      一条「say_end 时自己 flush」，上下文收掉以后它 flush 出来的声音没处放，等于没有，删了）；
    - fishFlushAt（逗号隔开的规则，默认 first,sentence；只写 end 就是只在空闲、收尾时 flush）：
      first：这一轮第一段送完马上 flush——岚 11-23：首声晚 1 s 不行，电话里一秒没声音像断线；
      sentence：一段以 。！？ 收尾，送完就 flush（逗号不算）。
    子类给 _hh_send_text / _hh_send_flush / _hh_can_send / _hh_conn（现在是哪条连接）"""
    from pipecat.frames.frames import LLMFullResponseEndFrame, TTSAudioRawFrame
    rules = {r.strip() for r in str(cfg.get("fishFlushAt") or "first,sentence").split(",")}

    class FlushOnce:
        hh_unflushed = False
        hh_waiting = None   # flush 了、声音还没回来：flush 的时刻
        hh_first = True     # 这一轮还没送过字
        hh_chars = 0        # 送了、还没 flush 的字数
        hh_text_conn = None   # 这些字是在哪条连接上送的

        async def hh_text(self, text):
            await self._hh_send_text(text)
            self.hh_unflushed, self.hh_chars, self.hh_text_conn = True, self.hh_chars + len(text), self._hh_conn()
            first, self.hh_first = self.hh_first, False
            if first and "first" in rules:
                await self.hh_flush("first")
            elif "sentence" in rules and re.search(r"[。！？!?]\s*$", text):
                await self.hh_flush("sentence")

        def hh_lost(self):
            """送了没 flush 的字，连接却断了、或换了一条：Fish 那头已经没有这些字了"""
            if self.hh_unflushed and (not self._hh_can_send() or self._hh_conn() != self.hh_text_conn):
                log(f"fish: lost {self.hh_chars} chars (the connection went down before they were flushed)")
                self.hh_unflushed, self.hh_chars = False, 0
                return True
            return False

        async def hh_flush(self, why):
            if not self.hh_unflushed or self.hh_lost():
                return
            self.hh_unflushed, self.hh_chars, self.hh_waiting = False, 0, time.monotonic()
            log(f"fish: flush ({why})")   # 一轮一般一次；每段都有就是又回到逐段 flush 了
            await self._hh_send_flush()

        async def flush_audio(self, context_id=None):   # pipecat 这一轮收尾时调的
            await self.hh_flush("turn end")

        async def append_to_audio_context(self, context_id, frame):
            if isinstance(frame, TTSAudioRawFrame):
                self.hh_waiting = None
            await super().append_to_audio_context(context_id, frame)

        async def _next_audio_context_item(self, context_id):
            while True:
                item = await super()._next_audio_context_item(context_id)
                if item is not None:
                    return item
                if self.hh_unflushed and not self.hh_lost():
                    await self.hh_flush("idle")
                    continue
                if self.hh_waiting is not None and time.monotonic() - self.hh_waiting < 5.0:
                    continue
                return None

        async def on_audio_context_interrupted(self, context_id):
            self.hh_unflushed, self.hh_chars, self.hh_waiting, self.hh_first = False, 0, None, True
            await super().on_audio_context_interrupted(context_id)

        async def process_frame(self, frame, direction):
            if isinstance(frame, LLMFullResponseEndFrame):
                self.hh_first = True
            await super().process_frame(frame, direction)

    return FlushOnce


def real_tts(cfg):
    from pipecat.services.fish.tts import FishAudioTTSService
    key = read_key(cfg["fishKeyFile"], ("fish_api_key", "fishAudioKey", "api_key", "key"))
    from pipecat.services.tts_service import TextAggregationMode
    # TOKEN：hhd 交来的每段已经滤过、切好，一到就送 Fish（SENTENCE 会把逗号收尾的段攒着，等句号）；
    # stop_frame_timeout_s：一轮一条流，配完最后一包 1 s 没新音频就算这一轮说完（默认 3 s，bot 说话的状态会多挂 2 s）
    import ormsgpack
    from pipecat.frames.frames import ErrorFrame, TTSStoppedFrame
    from websockets.protocol import State

    class FishStream(flush_once(cfg), FishAudioTTSService):
        """一轮一条 Fish 流，字来了只送 text、不每段 flush（#0099 第 7 步，主人 11-22「它这个 API 应该可以不停地往里面注入文字，
        然后它会合在一起说」）。pipecat 的 run_tts 每段都发 text 加 flush，Fish 就把每段当成一句单独的话配，句句有句尾语调和
        段尾静音（11-22 23:44 那通重放：段间 340–1100 ms）。Fish 文档：一条连接可以连发多个 text，flush 可选、只在要马上出声时用。
        什么时候 flush 见 flush_once"""

        def _hh_can_send(self):
            return bool(self._websocket) and self._websocket.state is State.OPEN

        def _hh_conn(self):
            return id(self._websocket) if self._websocket else None

        async def _hh_send_text(self, text):
            await self._get_websocket().send(ormsgpack.packb({"event": "text", "text": text}))

        async def _hh_send_flush(self):
            await self._get_websocket().send(ormsgpack.packb({"event": "flush"}))

        async def run_tts(self, text, context_id):
            try:
                if not self._websocket or self._websocket.state is State.CLOSED:
                    await self._connect()
                await self.hh_text(text)
                await self.start_tts_usage_metrics(text)
            except Exception as e:
                yield ErrorFrame(error=f"Fish: {e}")
                yield TTSStoppedFrame(context_id=context_id)
                await self._disconnect()
                await self._connect()
                return
            yield None

    return FishStream(api_key=key, sample_rate=OUT_RATE, text_aggregation_mode=TextAggregationMode.TOKEN,
                               stop_frame_timeout_s=float(cfg.get("fishStopMs", 1000)) / 1000, settings=FishStream.Settings(
        model=cfg.get("fishModel", "drama-3"), voice=cfg["fishVoice"], latency=cfg.get("fishLatency", "balanced")))


def fake_services(fake, cfg=None):
    """测试用：听写按脚本出字（他开口约 0.3 s 后出 interim，VAD 一停出 final）；配音出 ttsMs 毫秒的声音。都不连网"""
    from pipecat.frames.frames import (ErrorFrame, InterimTranscriptionFrame, InterruptionFrame, TranscriptionFrame, TTSAudioRawFrame, TTSSpeakFrame,
                                       TTSStartedFrame, TTSStoppedFrame, VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame)
    from pipecat.processors.frame_processor import FrameProcessor
    from pipecat.services.tts_service import TextAggregationMode
    from pipecat.utils.time import time_now_iso8601
    script = collections.deque(fake.get("stt", []))

    class FakeSTT(FrameProcessor):
        def __init__(self):
            super().__init__()
            self.line = None

        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            await self.push_frame(frame, direction)
            if isinstance(frame, VADUserStartedSpeakingFrame) and self.line is None and script:
                self.line = script.popleft()
                if self.line.get("interim"):
                    self.create_task(self._interim(self.line["interim"]))
            elif isinstance(frame, VADUserStoppedSpeakingFrame) and self.line is not None:
                line, self.line = self.line, None
                if not line["final"]:   # 空字不往下交，像 pipecat 的 AssemblyAI 服务
                    return
                if fake.get("finalDelayMs"):   # 像 AssemblyAI：ForceEndpoint 以后约 0.25 s 才回最终字
                    self.create_task(self._final(line["final"], fake["finalDelayMs"] / 1000))
                else:
                    await self.push_frame(TranscriptionFrame(text=line["final"], user_id="", timestamp=time_now_iso8601(), finalized=True))

        async def _final(self, text, delay):
            await asyncio.sleep(delay)
            await self.push_frame(TranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601(), finalized=True))

        async def _interim(self, text):
            await asyncio.sleep(0.3)
            await self.push_frame(InterimTranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601()))

    from pipecat.services.settings import TTSSettings
    from pipecat.services.tts_service import TTSService

    class FakeTTS(TTSService):
        """测试用的配音：pipecat 真的 TTSService，开关跟 FishAudioTTSService 一样（自己开上下文、空闲 stop_frame_timeout_s
        才算一段结束、前一个上下文没结束不放下一个进来），音频像 Fish 那样从另一头异步回来：交出去 ttfbMs 后到，
        每段 ttsMs。所以一段一个上下文时的空档在这里也会有（11-22 真电话：两段之间 0.45–2.2 s）"""

        def __init__(self):
            super().__init__(push_stop_frames=True, push_start_frame=True, pause_frame_processing=True,
                             stop_frame_timeout_s=float(fake.get("stopMs", 3000)) / 1000, sample_rate=OUT_RATE,
                             text_aggregation_mode=TextAggregationMode.TOKEN,
                             settings=TTSSettings(model="fake", voice="fake", language=None))

        def can_generate_metrics(self):
            return False

        async def run_tts(self, text, context_id):
            log(f"fake tts: [{text}]")
            if fake.get("ttsFail", 0) > 0:   # fake.ttsFail: the next n pieces fail as FishStream's do (an error, the stop, no audio)
                fake["ttsFail"] -= 1
                yield ErrorFrame(error="fake: the voice failed")
                yield TTSStoppedFrame(context_id=context_id)
                return
            self.create_task(self._audio(context_id, len(text)))
            yield None

        async def _audio(self, context_id, chars):
            await asyncio.sleep(float(fake.get("ttfbMs", fake.get("ttsDelayMs", 0))) / 1000)
            tone = struct.pack("<h", 3000) * (OUT_RATE // 50)   # 20 ms
            ms = chars * float(fake["msPerChar"]) if fake.get("msPerChar") else float(fake.get("ttsMs", 600))   # msPerChar：像真人语速
            for _ in range(int(ms) // 20):
                if not self.audio_context_available(context_id):
                    return
                await self.append_to_audio_context(context_id, TTSAudioRawFrame(audio=tone, sample_rate=OUT_RATE, num_channels=1,
                                                                                 context_id=context_id))

        async def process_frame(self, frame, direction):
            if isinstance(frame, InterruptionFrame) and fake.get("interruptMs"):
                await asyncio.sleep(fake["interruptMs"] / 1000)   # 像 Fish：被打断时先断开重连 WebSocket，再往下传（lab 11-21 量到约 700 ms）
            await super().process_frame(frame, direction)

    class FakeFish(flush_once(cfg or {}), FakeTTS):
        """像 Fish 那样字攒着、flush 了才配（fake.fishBuffer，r36）：flush 的时机走的是真的 flush_once"""

        def _hh_can_send(self):
            """fake.fishDownMs：第一次送字后这么久连接断着（像 Fish 在重连）。像真的一样，旧连接上攒的字跟着连接一起没了
            （r38：review0099a 的 dropOnDown），连上的是另一条连接"""
            since = getattr(self, "hh_text_at0", None)
            down = since is not None and time.monotonic() - since < float(fake.get("fishDownMs", 0)) / 1000
            if down and not getattr(self, "hh_was_down", False):
                self.hh_was_down, self.hh_buf, self.hh_gen = True, 0, getattr(self, "hh_gen", 0) + 1
            elif not down:
                self.hh_was_down = False
            return not down

        def _hh_conn(self):
            self._hh_can_send()
            return getattr(self, "hh_gen", 0)

        async def _hh_send_text(self, text):
            if getattr(self, "hh_text_at0", None) is None:
                self.hh_text_at0 = time.monotonic()
            self.hh_buf = getattr(self, "hh_buf", 0) + len(text)
            self.hh_words = getattr(self, "hh_words", "") + text

        async def _hh_send_flush(self):
            n, self.hh_buf = getattr(self, "hh_buf", 0), 0
            words, self.hh_words = getattr(self, "hh_words", "").strip(), ""
            self.create_task(self._fish_audio(n, words))

        def _fake_frames(self, chars, words):
            """fake.fishAudio {字: [wav, 最多几秒]}：这些字配成那个 wav（#0110：存档里 Fish 编话的真音频）；别的字是 msPerChar 的单音"""
            got = (fake.get("fishAudio") or {}).get(words)
            if got:
                with wave.open(got[0]) as w:
                    pcm = w.readframes(w.getnframes())
                if len(got) > 1:
                    pcm = pcm[:int(float(got[1]) * OUT_RATE) * 2]
                step = OUT_RATE // 50 * 2
                return [pcm[o:o + step] for o in range(0, len(pcm) - step + 1, step)]
            tone = struct.pack("<h", 3000) * (OUT_RATE // 50)
            return [tone] * ((int(chars * float(fake.get("msPerChar", 200))) + int(fake.get("fishPadMs", 0))) // 20)   # fishPadMs：像 Fish 编话，多配一截

        async def _fish_audio(self, chars, words=""):
            """像 Fish 的收音频：回来的声音记到 pipecat 当时的活动上下文上（_receive_messages 那样），上下文收掉了、还是这一轮的，
            pipecat 自己重建；被打断了（这一轮的编号没了）就停。fake.fishRate：音频按实时的几倍到（真 Fish 5–10 倍）；不给就一下子全到"""
            await asyncio.sleep(float(fake.get("ttfbMs", 0)) / 1000)
            rate, t0 = float(fake.get("fishRate", 0)), time.monotonic()
            for i, audio in enumerate(self._fake_frames(chars, words)):
                ctx = self.get_active_audio_context_id()
                if not ctx:
                    return
                await self.append_to_audio_context(ctx, TTSAudioRawFrame(audio=audio, sample_rate=OUT_RATE, num_channels=1, context_id=ctx))
                if rate:
                    await asyncio.sleep(max(0.0, t0 + (i + 1) * 0.02 / rate - time.monotonic()))

        async def run_tts(self, text, context_id):
            log(f"fake tts: [{text}]")
            await self.hh_text(text)
            yield None

    return FakeSTT(), (FakeFish() if fake.get("fishBuffer") else FakeTTS())


ASR_WAIT_S = 6.0   # #0177: how long ready waits for the speech-to-text to connect


async def main():
    loop = asyncio.get_running_loop()
    frames = asyncio.Queue()
    threading.Thread(target=read_frames, args=(loop, frames), daemon=True).start()
    first = await frames.get()
    if first is None or first[0] != JSON_T:
        log("no config frame")
        return
    cfg = json.loads(first[1])
    t = time.perf_counter()
    from pipecat.workers.runner import WorkerRunner
    task, bridge, info = build(cfg)
    run = asyncio.ensure_future(WorkerRunner(handle_sigint=False).run(task))
    if info.get("asr_up"):
        asyncio.ensure_future(info["asr_up"]())
    for _ in range(1200):   # 管线起来了（输入传输 start 过）再说 ready
        if info["ready"] or run.done():
            break
        await asyncio.sleep(0.05)
    if run.done():
        log(f"pipeline ended before it was ready: {run.exception()!r}"[:300])
        return
    # #0177 (12-02 19:2x: the first seven or eight seconds of a call he could not be heard): ready also waits for the speech-to-text's
    # connection (AssemblyAI up, or already switched to whisper), at most ASR_WAIT_S; a call that is answered after ready hears him from the first word
    if info.get("asr_wait"):
        for _ in range(int(ASR_WAIT_S / 0.05)):
            if info.get("asr_ok") or run.done():
                break
            await asyncio.sleep(0.05)
        if not info.get("asr_ok"):
            log(f"asr: not connected after {ASR_WAIT_S:g} s, ready anyway")
    send_json({"ev": "ready", "load_ms": round(1000 * (time.perf_counter() - t))})
    while True:
        f = await frames.get()
        if f is None:
            break
        kind, payload = f
        if kind == UP_T:
            info["input"].audio.put_nowait(payload)
            continue
        if kind != JSON_T:
            continue
        op = json.loads(payload)
        o = op.get("op")
        if o == "say":
            await bridge.say(int(op["chunk"]), str(op["text"]))
        elif o == "say_end":
            await bridge.say_end()
        elif o == "clear":
            await bridge.clear()
        elif o == "echo_ref":   # #0135：hhd 自己放给他听的声音（接通时的招呼）：麦克风时钟上第 atMs 起 ms 毫秒，字是 text
            info["her_audio"](float(op.get("atMs", 0)), float(op.get("ms", 0)), str(op.get("text", "")))
        elif o == "bye":
            break
    await task.cancel()
    try:
        await asyncio.wait_for(run, 3)
    except (asyncio.TimeoutError, Exception):
        pass
    if info.get("asr_started") is not None:   # AssemblyAI 按会话开着的时长计费：整通都连着
        send_json({"ev": "asr_used", "seconds": round(time.monotonic() - info["asr_started"], 1), "estimated": True})


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    log("bye")
    # Pipecat 留下的线程（onnxruntime、日志）会让进程挂着不退；hhd 那头等着它退才算挂断。该发的都发了，直接退
    sys.stdout.flush()
    sys.stderr.flush()
    import os
    os._exit(0)
