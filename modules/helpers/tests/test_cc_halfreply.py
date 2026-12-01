"""#0153: a helper's turn that ends on an announcement ("Now the filter…") is sent back once, quietly, instead of waking the owner.
Temporary HOME/DB, hook driven through cmd_hook("stop") with transcripts shaped like the real ones (plan0152 11-30)."""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import time
import datetime
import gc
import unittest
import warnings
from pathlib import Path
from unittest import mock


def _hh_env(ws, sessions, tasks=None):
    cfg = {"sessionsDir": str(sessions), **({"tasksDir": str(tasks)} if tasks else {})}
    return {"HH_WORKSPACE": str(ws), "HH_STATE_DIR": str(ws), "HH_MODULE_DIR": str(ws), "HH_MODULE_STATE": str(ws),
            "HH_ROLE_ID": "t", "HH_ME": "阿青", "HH_OWNER": "老林", "HH_TZ": "UTC", "HH_LANG": "zh", "HH_BIN": "/nonexistent/hh",
            "HH_MODULE_CONFIG": json.dumps(cfg)}


os.environ.update(_hh_env(tempfile.mkdtemp(), tempfile.mkdtemp()))
SPEC = importlib.util.spec_from_file_location("cc_halfreply_under_test", Path(__file__).resolve().parent.parent / "scripts" / "cc.py")
cc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cc)

NUDGE = "接着做完再回，别半句收尾"
HALF = "Tests fail as intended. Now the filter and its use on the voice path only."   # plan0152, 11-30 07:49, as the transcript has it
CLOSED = "已经核对完毕。"      # a closed sentence that announces nothing


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat()


class HalfReply(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.db = self.home / "agent-tasks/.cc"
        self.db.mkdir(parents=True)
        self.sid, self.name = "fixture-session", "plan0152"
        self.transcript = self.home / "t.jsonl"
        patches = [mock.patch.object(cc, "HOME", str(self.home)), mock.patch.object(cc, "DB", str(self.db)),
                   mock.patch.object(cc, "EVENTS", str(self.home / "events.jsonl")),
                   mock.patch.object(cc, "event")]
        self.sleeps = []
        patches.append(mock.patch.object(cc.time, "sleep", side_effect=lambda s: self.sleeps.append(s)))
        for pt in patches:
            pt.start()
            self.addCleanup(pt.stop)
        self.t0 = time.time() - 600
        cc.save(self.name, dict(session_id=self.sid, bg_id="abcdef12", mode="bg", state="running", pid=None,
                                started=self.t0, turn=7, dir=str(self.home), began=True))

    def write(self, text, pending_tool=False, old=None):
        """A turn as the transcript holds it: the prompt, some work, then the last assistant entry. old: a reply from the turn before."""
        rows = []
        if old:
            rows.append(dict(type="assistant", timestamp=iso(self.t0 - 100), message=dict(stop_reason="end_turn", content=[dict(type="text", text=old)])))
        rows += [dict(type="user", timestamp=iso(self.t0 + 1), message=dict(content="fixture request")),
                 dict(type="assistant", timestamp=iso(self.t0 + 2),
                      message=dict(stop_reason="tool_use", content=[dict(type="tool_use", id="t1", name="Bash", input={})])),
                 dict(type="user", timestamp=iso(self.t0 + 3),
                      message=dict(content=[dict(type="tool_result", tool_use_id="t1", content="ok")]))]
        if text:
            rows.append(dict(type="assistant", timestamp=iso(self.t0 + 4),
                             message=dict(stop_reason="end_turn" if not pending_tool else "tool_use", content=[dict(type="text", text=text)])))
        if pending_tool:    # plan0152 11-30 (fe6e9bee, lines 743-744): the words, then the tool call as its own entry, then only bookkeeping rows
            rows.append(dict(type="assistant", timestamp=iso(self.t0 + 5),
                             message=dict(stop_reason="tool_use", content=[dict(type="tool_use", id="t2", name="Bash", input={"command": "cat > src/voice/speakable.ts"})])))
            rows += [dict(type="last-prompt"), dict(type="custom-title"), dict(type="mode"), dict(type="permission-mode")]
        self.transcript.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    def stop(self):
        out = io.StringIO()
        ev = dict(session_id=self.sid, transcript_path=str(self.transcript))
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps(ev))), contextlib.redirect_stdout(out):
            cc.cmd_hook("stop")
        return json.loads(out.getvalue()) if out.getvalue().strip() else None

    def log(self):
        p = self.db / f"{self.name}.runner.log"
        return p.read_text(encoding="utf-8") if p.exists() else ""

    def test_half_reply_is_sent_back_once_without_waking(self):
        self.write(HALF)
        out = self.stop()
        self.assertEqual(out["decision"], "block")
        self.assertEqual(out["reason"], NUDGE)
        cc.event.assert_not_called()
        m = cc.load(self.name)
        self.assertEqual(m["state"], "running")
        self.assertEqual(m["nudged_turn"], 7)
        log = self.log()
        self.assertIn(self.name, log)
        self.assertIn(HALF[:80], log)
        self.assertIn("sentence-start", log)       # which rule fired

    def test_said_it_then_called_a_tool_that_never_ran_is_sent_back_too(self):
        self.write("先拼图：", pending_tool=True)   # the shape of the 11-30 case
        out = self.stop()
        self.assertEqual(out["reason"], NUDGE)
        cc.event.assert_not_called()
        self.assertIn("trailing-colon", self.log())

    def test_a_tool_call_left_hanging_is_sent_back_whatever_the_words_look_like(self):
        for text in (CLOSED, "全套测试跑完了，3062 个过。" + "细节很多。" * 80, ""):    # closed sentence / a long report / no words at all
            with self.subTest(text=text[:20]):
                cc.event.reset_mock()
                m = cc.load(self.name); m.pop("nudged_turn", None); m.update(state="running"); cc.save(self.name, m)
                self.write(text, pending_tool=True)
                out = self.stop()
                self.assertEqual(out["reason"], NUDGE)
                cc.event.assert_not_called()
                self.assertIn("tool-pending", self.log())

    def test_a_tool_call_that_ran_is_not_hanging(self):
        self.write(CLOSED)       # tool_use, its result, then the closing words: an ordinary end
        self.assertFalse(cc.tool_call_pending(str(self.transcript)))
        self.assertIsNone(self.stop())
        self.assertEqual(cc.event.call_args.args[1], "done")

    def test_a_hanging_tool_call_is_sent_back_once_only(self):
        self.write(CLOSED, pending_tool=True)
        self.stop()
        self.assertIsNone(self.stop())
        self.assertEqual(cc.event.call_args.args[1], "done")
        self.assertIn("工具调用还挂着没跑", cc.event.call_args.args[2])
        self.assertIn("催之前：", cc.event.call_args.kwargs["body"])

    # 11-30 07:49 plan0152 (fe6e9bee, lines 743-828): the Stop hook ran 6 s after the final entry (826) and read the file before
    # it was on disk, so it took the narration of line 743 for the reply. It now reads again until the last assistant entry ends the turn.
    def write_before_final(self):
        rows = [dict(type="user", timestamp=iso(self.t0 + 1), message=dict(content="fixture request")),
                dict(type="assistant", timestamp=iso(self.t0 + 2), message=dict(stop_reason="tool_use", content=[dict(type="text", text=CLOSED)])),
                dict(type="assistant", timestamp=iso(self.t0 + 3), message=dict(stop_reason="tool_use", content=[dict(type="tool_use", id="t1", name="Bash", input={})])),
                dict(type="user", timestamp=iso(self.t0 + 4), message=dict(content=[dict(type="tool_result", tool_use_id="t1", content="ok")])),
                dict(type="assistant", timestamp=iso(self.t0 + 5), message=dict(stop_reason="tool_use", content=[dict(type="tool_use", id="t2", name="Bash", input={})])),
                dict(type="user", timestamp=iso(self.t0 + 6), message=dict(content=[dict(type="tool_result", tool_use_id="t2", content="ok")]))]
        self.transcript.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    def land_final(self, text):
        with open(self.transcript, "a", encoding="utf-8") as f:
            f.write(json.dumps(dict(type="assistant", timestamp=iso(self.t0 + 7),
                                    message=dict(stop_reason="end_turn", content=[dict(type="text", text=text)])), ensure_ascii=False) + "\n")

    def test_final_entry_not_on_disk_yet_is_waited_for(self):
        report = "三件改动都做完并跑了一轮，但这一轮暴露两个问题。没 merge、没 deploy，花约 $0.14。"
        self.write_before_final()
        calls = []
        def sleep(s):
            calls.append(s)
            if len(calls) == 2:        # lands on the third read
                self.land_final(report)
        cc.time.sleep.side_effect = sleep
        self.assertIsNone(self.stop())
        self.assertEqual(calls, [0.5, 0.5])
        self.assertEqual(cc.event.call_args.kwargs["body"], report)      # not the narration of an earlier line
        self.assertNotIn("nudged_turn", cc.load(self.name))
        self.assertIn("重读了 2 次（1.0 秒）", self.log())
        self.assertIn("读到了", self.log())

    def test_waiting_for_the_final_entry_is_sixteen_reads_of_half_a_second(self):
        self.write_before_final()
        self.stop()
        self.assertEqual(self.sleeps, [0.5] * 16)                           # 8 s (the real lag was 3-7 s), then it goes on as before
        self.assertEqual(cc.event.call_args.args[1], "done")
        self.assertEqual(cc.event.call_args.kwargs["body"], CLOSED)    # still the old words: nothing else to send
        self.assertIn("重读了 16 次（8.0 秒）", self.log())
        self.assertIn("还是没有", self.log())

    def test_an_ended_turn_is_not_waited_for(self):
        self.write("结论：通过。六条都有证据。")
        self.stop()
        self.assertEqual(self.sleeps, [])

    def test_real_delivery_is_not_touched(self):
        self.write("结论：通过。六条都有证据，没发现要打回的问题。测试 3062 个全过，没 merge、没 deploy。")
        self.assertIsNone(self.stop())
        self.assertEqual(cc.event.call_args.args[1], "done")
        self.assertEqual(cc.load(self.name)["state"], "idle")
        self.assertNotIn("nudged_turn", cc.load(self.name))

    def test_still_half_after_the_nudge_notifies_and_says_so(self):
        self.write(HALF)
        self.stop()
        self.write("Now the voice path")
        self.assertIsNone(self.stop())
        text = cc.event.call_args.args[2]
        self.assertIn("自动催过一次", text)
        self.assertEqual(cc.load(self.name)["state"], "idle")

    def test_nudged_then_delivered_is_an_ordinary_done(self):
        self.write(HALF)
        self.stop()
        self.write("做完了：过滤和语音路径都改好，全套 3062 个过，提交 abc1234。")
        self.assertIsNone(self.stop())
        self.assertNotIn("自动催过一次", cc.event.call_args.args[2])

    def test_next_turn_gets_its_own_nudge(self):
        self.write(HALF)
        self.stop()
        m = cc.load(self.name)
        m.update(state="running", turn=8)
        cc.save(self.name, m)
        self.write(HALF)
        self.assertEqual(self.stop()["reason"], NUDGE)

    def test_pending_tool_is_named_in_the_notice_not_mixed_with_plain_half(self):
        self.write("先拼图：", pending_tool=True)
        self.stop()
        self.write("先拼图：", pending_tool=True)
        self.stop()
        pending = cc.event.call_args.args[2]
        self.assertIn("工具调用还挂着没跑", pending)
        cc.event.reset_mock()
        m = cc.load(self.name); m.update(state="running", turn=9); cc.save(self.name, m)
        self.write(HALF)
        self.stop()
        self.write(HALF)
        self.stop()
        plain = cc.event.call_args.args[2]
        self.assertNotIn("工具调用还挂着没跑", plain)
        self.assertIn("自动催过一次", plain)

    def test_rule_table(self):
        halves = [HALF, "现在去跑全套。", "我去看日志。", "接下来补齐这几样，再对最终文件跑一遍。", "Let me check the voice path.", "这就去跑全套。", "I'll run the suite now.", "I will verify it.", "先拼图：", "我在核数，马上出表", "Let me check the voice path", "接下来补齐这几样，再对最终文件跑一遍检查后一起交你",
                  "现在用正确的参数重跑四局，跑完我逐张看", "Now the mutation run (remove hold) on B/C/A", "现在去跑全套", "我去核对日志", "Now I'll rerun it", "我再去看一眼……"]
        for t in halves:
            with self.subTest(t=t):
                self.assertTrue(cc.half_rule(t))
        whole = ["结论：通过。六条都有证据。", "测试全过，已提交 abc123，没 merge。", "要不要继续？我推荐继续。", "先说结论：改好了，3062 个全过。",
                 "收到。等修理工提交、你叫我以后，我只审那一段增量。在那之前我什么都不做。", "渲染还在跑，结果到了我再做检查。",
                 "已在白板上发了一条说明，然后停下，没有做别的事。", "API Error: Output blocked by content filtering policy", "", None,
                 "A" * 400 + " Now the rest:",
                 # review0153: handing over / finished replies that open the last sentence with an announcing word
                 "全套测试跑完了：3062 个过，0 个失败。修的是 filter 的边界，老的 case 还在。接下来就看你的了。",
                 "改好了。然后我把旧的脚本删掉了，只留新的那份。",
                 "这次我没碰 merge，也没 deploy，先停在这里。",
                 "Done. Tests pass (3062/3062). Next, I'll leave the merge decision to you.",
                 # review0153 round 3: "这就", "Let me", "I will" are not announcements unless an action verb follows
                 "这就是全部结果。", "Let me know if you want changes.", "I will merge after your call.", "这就是我这轮做的全部。",
                 # review0153 round 4: "我去", "现在去", "Now" only announce before an action word
                 "我去查过原始日志，没有问题。", "现在去掉了临时文件。", "Now everything is in place for your review."]
        for t in whole:
            with self.subTest(t=t):
                self.assertIsNone(cc.half_rule(t))

    def test_a_full_stop_only_excuses_a_sentence_that_does_not_announce(self):
        # review0153 round 2: "Now…", "接下来", "现在去", "马上", "我去" announce even with a full stop; closing openers and
        # clauses that only contain 先 do not, and a question is the owner's to answer
        for t in (HALF, "现在去跑全套。", "马上出表。", "我去看日志。", "Let me check it.)", "接下来我去看日志。」"):
            with self.subTest(announces=t):
                self.assertTrue(cc.half_rule(t))
        for t in ("先拼图！", "先拼图。」", "接下来我去看日志？", "然后我把旧的脚本删掉了。", "下面是结果。", "接着就是你的了。", "Then it was done.", CLOSED):
            with self.subTest(closed=t):
                self.assertIsNone(cc.half_rule(t))

    def test_the_text_before_the_nudge_goes_to_the_owner_with_the_final_one(self):
        first = HALF
        self.write(first)
        self.stop()
        self.write("做完了：过滤和语音路径都改好，全套 3062 个过，提交 abc1234。")
        self.assertIsNone(self.stop())
        body = cc.event.call_args.kwargs["body"]
        self.assertIn("催之前：", body)
        self.assertIn(first, body)
        self.assertIn("提交 abc1234", body)
        self.assertLess(body.index(first), body.index("提交 abc1234"))
        self.assertNotIn("nudged_reply", cc.load(self.name))

    def test_no_nudge_text_is_added_when_it_was_not_nudged(self):
        self.write("结论：通过。六条都有证据，没发现要打回的问题。")
        self.stop()
        self.assertNotIn("催之前", cc.event.call_args.kwargs["body"])

    def test_last_turns_words_are_not_judged_for_this_turn(self):
        self.write("", old="先拼图：")           # this turn said nothing in text; the one before ended on a colon
        self.assertIsNone(self.stop())
        cc.event.assert_called_once()
        self.assertEqual(cc.event.call_args.kwargs["body"], "")
        self.assertNotIn("nudged_turn", cc.load(self.name))

    def test_transcript_files_are_closed(self):
        self.write("先拼图：", pending_tool=True)
        with warnings.catch_warnings(record=True) as seen:
            warnings.simplefilter("always")
            cc.tool_call_pending(str(self.transcript))
            cc.last_reply(str(self.transcript))
            gc.collect()
        self.assertEqual([str(w.message) for w in seen if issubclass(w.category, ResourceWarning)], [])


if __name__ == "__main__":
    unittest.main()
