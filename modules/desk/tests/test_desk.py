#!/usr/bin/env python3
"""desk.py against a fake docker on PATH that records every call: what each command asks docker to do, the role's own
container and port, the image built only when missing, a bad command or argument is the usage (exit 2), no docker.

Run: python3 modules/desk/tests/test_desk.py -v
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = os.path.dirname(HERE)
SCRIPT = os.path.join(MODULE, "scripts", "desk.py")

FAKE = r"""#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
with open(os.environ["CALLS"], "a") as f:
    f.write(json.dumps(a) + "\n")
state = os.environ["STATE"]
if a[:2] == ["inspect", "-f"]:
    print("true" if os.path.exists(state + "/running") else "false")
elif a[:2] == ["image", "inspect"]:
    sys.exit(0 if os.path.exists(state + "/image") else 1)
elif a[:1] == ["build"]:
    open(state + "/image", "w").close()
elif a[:1] == ["run"]:
    open(state + "/running", "w").close()
elif a[:1] == ["cp"]:
    open(a[2], "wb").write(b"png")
elif "getmouselocation" in a:
    print("x:640 y:400 screen:0 window:12")
elif "--class" in a:
    print("12")
"""


class Desk(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="desk-test-")
        bin_dir = os.path.join(self.tmp, "bin")
        os.makedirs(bin_dir)
        with open(os.path.join(bin_dir, "docker"), "w") as f:
            f.write(FAKE)
        os.chmod(os.path.join(bin_dir, "docker"), 0o755)
        self.calls = os.path.join(self.tmp, "calls.jsonl")
        self.state = os.path.join(self.tmp, "state")
        os.makedirs(self.state)
        self.env = dict(os.environ, PATH=bin_dir + os.pathsep + os.environ["PATH"], CALLS=self.calls, STATE=self.state,
                        PYTHONPATH=os.path.join(MODULE, "..", "_lib"), HH_WORKSPACE=self.tmp, HH_STATE_DIR=self.tmp,
                        HH_MODULE_DIR=MODULE, HH_MODULE_STATE=os.path.join(self.tmp, "mod"), HH_ROLE_ID="t", HH_ME="A",
                        HH_OWNER="B", HH_TZ="Australia/Melbourne", HH_LANG="en", HH_BIN="/nonexistent",
                        HH_MODULE_CONFIG=json.dumps({"port": 6091}))
        os.makedirs(self.env["HH_MODULE_STATE"])
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def desk(self, *args):
        open(self.calls, "w").close()
        r = subprocess.run([sys.executable, SCRIPT, *args], env=self.env, capture_output=True, text=True)
        with open(self.calls) as f:
            calls = [json.loads(line) for line in f]
        return r, calls

    def running(self):
        open(os.path.join(self.state, "running"), "w").close()

    def test_first_start_builds_once_and_runs_the_roles_own_container_on_localhost(self):
        r, calls = self.desk("up")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("http://localhost:6091/vnc.html", r.stdout)
        build = [c for c in calls if c[0] == "build"]
        self.assertEqual(len(build), 1)
        self.assertTrue(build[0][3].startswith("hh-desk:"), "tagged by a hash of docker/")
        run = next(c for c in calls if c[0] == "run")
        self.assertEqual(run[run.index("--name") + 1], "hh-t-desk")
        self.assertIn("127.0.0.1:6091:6080", run, "watchable from this Mac only")
        self.assertIn("TZ=Australia/Melbourne", run)
        self.assertEqual(run[run.index("--restart") + 1], "unless-stopped", "up after Docker restarts, down only when stopped")
        self.assertIn("hh-t-desk-home:/home/me", run)
        os.remove(os.path.join(self.state, "running"))
        _, calls = self.desk("up")
        self.assertFalse([c for c in calls if c[0] == "build"], "the image is there: not built again")

    def test_click_type_key_scroll_go_to_xdotool_on_the_desktop(self):
        self.running()
        cases = {
            ("click", "10", "20", "right"): ["mousemove", "10", "20", "click", "--repeat", "1", "3"],
            ("double", "5", "6"): ["mousemove", "5", "6", "click", "--repeat", "2", "1"],
            ("drag", "1", "2", "3", "4"): ["mousemove", "1", "2", "mousedown", "1", "mousemove", "--sync", "3", "4", "mouseup", "1"],
            ("scroll", "down", "5", "100", "200"): ["click", "--repeat", "5", "5"],
            ("type", "hello", "world"): ["type", "--delay", "15", "--", "hello world"],
            ("key", "ctrl+l", "Return"): ["key", "--", "ctrl+l", "Return"],
        }
        for args, want in cases.items():
            r, calls = self.desk(*args)
            self.assertEqual(r.returncode, 0, (args, r.stderr))
            xdo = [c[c.index("xdotool") + 1:] for c in calls if c[0] == "exec" and "xdotool" in c]
            self.assertEqual(xdo[-1], want, args)
            self.assertTrue(all(c[:6] == ["exec", "-u", "me", "-e", "DISPLAY=:1", "hh-t-desk"] for c in calls if c[0] == "exec"))

    def test_a_shot_is_saved_in_the_modules_state_and_says_where_the_mouse_is(self):
        self.running()
        r, _ = self.desk("shot")
        self.assertEqual(r.returncode, 0, r.stderr)
        path = r.stdout.split(" ")[0]
        self.assertTrue(path.startswith(os.path.join(self.env["HH_MODULE_STATE"], "shots")))
        self.assertTrue(os.path.exists(path))
        self.assertIn("x:640 y:400", r.stdout)

    def test_kept_open_down_leaves_it_running(self):
        self.running()
        self.env["HH_MODULE_CONFIG"] = json.dumps({"port": 6091, "keepOpen": True})
        r, calls = self.desk("down")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kept open", r.stdout)
        self.assertFalse([c for c in calls if c[0] == "stop"])
        self.env["HH_MODULE_CONFIG"] = json.dumps({"port": 6091})
        _, calls = self.desk("down")
        self.assertTrue([c for c in calls if c[0] == "stop"], "not kept open: stopped")

    def test_a_link_opens_in_firefox_detached(self):
        self.running()
        _, calls = self.desk("open", "https://example.com")
        self.assertIn(["exec", "-d", "-u", "me", "-e", "DISPLAY=:1", "hh-t-desk", "firefox-esr", "https://example.com"], calls)

    def test_a_bad_command_or_argument_is_the_usage_and_docker_is_not_touched(self):
        self.running()
        for args in [(), ("fly",), ("click", "10"), ("click", "a", "b"), ("click", "1", "2", "thumb"), ("scroll", "sideways"), ("type",)]:
            r, calls = self.desk(*args)
            self.assertEqual(r.returncode, 2, args)
            self.assertIn("desk shot", r.stderr, args)
            self.assertFalse([c for c in calls if c[0] == "exec"], args)

    def test_no_docker_says_so(self):
        env = dict(self.env, PATH="/nonexistent")
        r = subprocess.run([sys.executable, SCRIPT, "up"], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 1)
        self.assertIn("Docker is not running", r.stderr)


if __name__ == "__main__":
    unittest.main()
