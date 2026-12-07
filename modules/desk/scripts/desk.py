"""The role's own desktop: a Linux desktop in Docker, seen with `desk shot` and worked with click, type and key.

The container, its home volume and its port are the role's own (hh-<role id>-desk); the image is built from ../docker
on first use and tagged by a hash of that directory. Screenshots go to the module's state dir, and so does share/,
which is ~/share on the desktop. The screen is 1280x800 and a screenshot's pixels are the coordinates to click.
"""
import hashlib
import os
import subprocess
import sys
import time

from hh_env import hh, words

say = words(__file__)

DOCKER_DIR = os.path.join(hh.module_dir, "docker")
NAME = f"hh-{hh.role_id}-desk"
PORT = int(hh.config.get("port", 6080))
URL = f"http://localhost:{PORT}/vnc.html?autoconnect=true&resize=scale&reconnect=true"   # one link that keeps working: it reconnects when the desktop comes back
SHOTS = os.path.join(hh.module_state, "shots")
SHARE = os.path.join(hh.module_state, "share")
KEEP_SHOTS = 200
BUTTONS = {"left": "1", "middle": "2", "right": "3"}
WHEEL = {"up": "4", "down": "5", "left": "6", "right": "7"}


class Usage(Exception):
    pass


def docker(*args, check=True, **kw):
    return subprocess.run(["docker", *args], check=check, **kw)


def image():
    """hh-desk:<hash of docker/>: a change to the Dockerfile or start.sh is a new image"""
    h = hashlib.sha256()
    for f in sorted(os.listdir(DOCKER_DIR)):
        h.update(f.encode())
        with open(os.path.join(DOCKER_DIR, f), "rb") as fh:
            h.update(fh.read())
    return "hh-desk:" + h.hexdigest()[:12]


def on_desk(*args, capture=False, check=True):
    r = docker("exec", "-u", "me", "-e", "DISPLAY=:1", NAME, *args, check=check, capture_output=capture, text=True)
    return r.stdout.strip() if capture else r.returncode


def running():
    r = docker("inspect", "-f", "{{.State.Running}}", NAME, check=False, capture_output=True, text=True)
    return r.stdout.strip() == "true"


def up():
    """Start the desktop if it is not running (building the image the first time); return once its panel is up"""
    if running():
        return
    img = image()
    if docker("image", "inspect", img, check=False, capture_output=True).returncode != 0:
        print(say("building"), file=sys.stderr, flush=True)
        docker("build", "-q", "-t", img, DOCKER_DIR, stdout=subprocess.DEVNULL)
    docker("rm", "-f", NAME, check=False, capture_output=True)
    os.makedirs(SHARE, exist_ok=True)
    docker("run", "-d", "--name", NAME, "--restart", "unless-stopped", "--shm-size=1g", "-e", f"TZ={hh.tz}", "-p", f"127.0.0.1:{PORT}:6080",
           "-v", f"{NAME}-home:/home/me", "-v", f"{SHARE}:/home/me/share", img, stdout=subprocess.DEVNULL)
    for _ in range(30):
        if on_desk("xdotool", "search", "--onlyvisible", "--class", "xfce4-panel", capture=True, check=False):
            return
        time.sleep(1)


def ints(args, n):
    """The first n arguments as whole numbers (coordinates, counts)"""
    if len(args) < n or not all(a.lstrip("-").isdigit() for a in args[:n]):
        raise Usage()
    return args[:n]


def shot(args):
    os.makedirs(SHOTS, exist_ok=True)
    path = args[0] if args else os.path.join(SHOTS, time.strftime("shot-%Y%m%d-%H%M%S.png"))
    on_desk("scrot", "-o", "-p", "/tmp/shot.png")
    docker("cp", f"{NAME}:/tmp/shot.png", path, capture_output=True)
    old = sorted(f for f in os.listdir(SHOTS) if f.startswith("shot-"))[:-KEEP_SHOTS]
    for f in old:
        os.remove(os.path.join(SHOTS, f))
    mouse = " ".join(on_desk("xdotool", "getmouselocation", capture=True).split()[:2])
    return say("shot", path=path, mouse=mouse)


def run(cmd, args):
    """One command; returns what to print"""
    if cmd == "up":
        up()
        return say("up", url=URL)
    if cmd == "down":
        if hh.config.get("keepOpen") is True:   # someone watches it, or wants it ready: stopping it is their call, in the config
            return say("keptOpen")
        docker("stop", NAME, check=False, capture_output=True)
        return say("down")
    if cmd not in ("shot", "click", "double", "move", "drag", "scroll", "type", "paste", "key", "open", "windows", "sh"):
        raise Usage()
    if cmd in ("type", "paste", "key", "open", "sh") and not args:
        raise Usage()
    up()
    if cmd == "shot":
        return shot(args)
    if cmd == "click":
        x, y = ints(args, 2)
        button = BUTTONS.get(args[2] if len(args) > 2 else "left")
        times = ints(args[3:], 1)[0] if len(args) > 3 else "1"
        if not button:
            raise Usage()
        on_desk("xdotool", "mousemove", x, y, "click", "--repeat", times, button)
    elif cmd == "double":
        on_desk("xdotool", "mousemove", *ints(args, 2), "click", "--repeat", "2", "1")
    elif cmd == "move":
        on_desk("xdotool", "mousemove", *ints(args, 2))
    elif cmd == "drag":
        x1, y1, x2, y2 = ints(args, 4)
        on_desk("xdotool", "mousemove", x1, y1, "mousedown", "1", "mousemove", "--sync", x2, y2, "mouseup", "1")
    elif cmd == "scroll":
        wheel = WHEEL.get(args[0]) if args else None
        if not wheel:
            raise Usage()
        clicks = ints(args[1:], 1)[0] if len(args) > 1 else "3"
        if len(args) > 3:
            on_desk("xdotool", "mousemove", *ints(args[2:], 2))
        on_desk("xdotool", "click", "--repeat", clicks, wheel)
    elif cmd == "type":
        on_desk("xdotool", "type", "--delay", "15", "--", " ".join(args))
    elif cmd == "paste":   # through the clipboard: Chinese, emoji and long text, which xdotool type gets wrong
        subprocess.run(["docker", "exec", "-i", "-u", "me", "-e", "DISPLAY=:1", NAME, "xclip", "-selection", "clipboard"],
                       input=" ".join(args), text=True, check=True)
        on_desk("xdotool", "key", "ctrl+v")
    elif cmd == "key":
        on_desk("xdotool", "key", "--", *args)
    elif cmd == "open":
        program = ["firefox-esr", *args] if args[0].startswith(("http://", "https://")) else args
        docker("exec", "-d", "-u", "me", "-e", "DISPLAY=:1", NAME, *program)
        return say("opened")
    elif cmd == "windows":
        return on_desk("bash", "-c", 'for w in $(xdotool search --onlyvisible --name . 2>/dev/null); do '
                                     'n=$(xdotool getwindowname "$w"); [ -n "$n" ] && echo "$w $n"; done', capture=True)
    elif cmd == "sh":
        sys.exit(on_desk("bash", "-lc", " ".join(args), check=False))
    return say("done")


def main():
    args = sys.argv[1:]
    try:
        print(run(args[0] if args else "", args[1:]))
    except Usage:
        print(say("usage", url=URL), file=sys.stderr)
        sys.exit(2)
    except subprocess.CalledProcessError as e:
        err = (e.stderr or "").strip() if isinstance(e.stderr, str) else ""
        sys.exit(say("failed", cmd=" ".join(e.cmd[:4]), error=err.splitlines()[-1][:300] if err else str(e.returncode)))
    except FileNotFoundError:
        sys.exit(say("noDocker"))


if __name__ == "__main__":
    main()
