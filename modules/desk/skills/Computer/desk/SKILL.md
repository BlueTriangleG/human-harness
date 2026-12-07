---
name: desk
description: Your own desktop - a Linux desktop (Xfce, Firefox) in Docker that you work with screenshots, clicks and typing, without touching the Mac's screen. Open it when a job needs a real desktop, a website to click through as a person would, or a program with no command line.
---
# Your own desktop (desk)

## What it is
A Linux desktop that is yours: Xfce with Firefox, a terminal, and whatever you install on it (`desk sh "sudo apt-get install -y …"`). It runs in Docker on this computer and never touches the Mac's own screen, so it is in nobody's way. Every command starts it if it is not running; the very first start builds it, which takes a few minutes.

## The loop
1. `desk shot` takes a screenshot. Open the path it prints. The screen is 1280x800, and a pixel in the shot is the point to click.
2. Do one thing: `desk click X Y`, `desk type "text"`, `desk key ctrl+l` or `desk scroll down 5`.
3. Take another shot and check that it did what you meant before the next step. Do not chain clicks blind.

## Commands
- `desk open https://…` opens a link in Firefox; `desk open xfce4-terminal` opens a program.
- Clicking:
  - `desk click X Y [left|middle|right] [times]`
  - `desk double X Y`
  - `desk move X Y`
  - `desk drag X1 Y1 X2 Y2`
- `desk scroll up|down|left|right [clicks] [X Y]` scrolls.
- Typing:
  - `desk type "text"` is for plain ASCII.
  - `desk paste "text"` is for Chinese, emoji and long text, which typing gets wrong.
  - `desk key Return`, `desk key ctrl+a BackSpace` and `desk key alt+F4` press keys.
- `desk windows` lists the open windows.
- `desk sh "command"` runs a shell on the desktop, and sudo works. Use it when a command does the job better than clicking.
- Files: `~/share` on the desktop is the module's `share/` (in its state directory) here. Put files there to move them in or out.
- `desk down` stops it when you are done for a while, because it holds memory. Your files and what you installed stay. When it is kept open (someone watches it), `desk down` says so and leaves it running: leave it.

## Videos
Ordinary videos play in Firefox here. Videos with copy protection do not: some Vimeo videos, Netflix, most paid streaming. Firefox on this Linux has no Widevine, so the player says "Rights issue" or the like. For those, use watch_video if the site lets it, or ask for the file.

## Being watched
Anyone on this computer can watch the desktop live at the address `desk up` prints (http://localhost:6080/vnc.html unless the port was changed). When you do something on it for someone, give them that link.

## Common pitfalls
- Clicking from an old screenshot: the page has moved on. Take a fresh shot first.
- Typing Chinese with `desk type` gives garbage; use `desk paste`.
- A site wants an account: ask whose it is and let them sign in, or ask what to type. Do not make accounts in someone's name or type a password you were not given for this.
