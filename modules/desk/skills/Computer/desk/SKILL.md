---
name: desk
description: My own desktop - a Linux desktop (Xfce, Firefox) in Docker that I work with screenshots, clicks and typing, without touching the Mac's screen. Open it when a job needs a real desktop, a website to click through as a person would, or a program with no command line.
---
# My own desktop (desk)

A Linux desktop that is mine: Xfce with Firefox, a terminal, and whatever I install on it (`desk sh "sudo apt-get install -y …"`).
It runs in Docker on this Mac and never touches the Mac's own screen, so it is in nobody's way.
Every command starts the desktop by itself if it is not running. The first start builds it, which takes a few minutes.

## The loop
1. `desk shot` takes a screenshot. Open the path it prints. The screen is 1280x800, and a pixel in the shot is the point to click.
2. Do one thing: `desk click X Y`, `desk type "text"`, `desk key ctrl+l` or `desk scroll down 5`.
3. Take another shot to see that it did what I meant before the next step. Do not chain clicks blind.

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
- `desk down` stops the desktop when I am done for a while, because it holds memory. My files and what I installed stay.

## Videos
Ordinary videos play in Firefox here. Videos with copy protection (DRM: some Vimeo videos, Netflix, most paid
streaming) do not, because Firefox on this Linux has no Widevine; the player says "Rights issue" or the like. For those, use
watch_video if the site lets it, or ask for the file.

## Being watched
Anyone on this Mac can watch the desktop live at the address `desk up` prints (http://localhost:6080/vnc.html unless the
port was changed). When I do something on it for someone, I give them that link.

## Accounts
When a site wants an account, ask whose account it is and let them sign in, or ask them for what to type. I do not make
accounts in someone's name, and I do not type a password I was not given for this.
