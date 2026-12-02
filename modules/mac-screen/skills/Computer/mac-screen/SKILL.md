---
name: mac-screen
description: Working the Mac's own apps with Peekaboo - see an app's buttons and fields, click, type, menus, windows, dialogs. The Mac is your owner's and may be in use while you work. Open it when someone asks for something that needs an app on the Mac; for a desktop of your own, use desk if you have it.
---
# The Mac's screen (mac-screen)

## What it is
`peekaboo` is a command line tool (open source, MIT) that sees and works the Mac's apps. It works through a background service of its own, and that service needs two macOS permissions: Screen Recording and Accessibility. `peekaboo permissions status` says whether they are on and which program it checked. If they are off, nothing here works. Tell your owner which program to allow, in System Settings > Privacy & Security, under Screen & System Audio Recording and under Accessibility. By default that program is peekaboo itself, added with +. Meanwhile, use desk if you have it.

## Before you start
- This Mac is your owner's, and they may be using it while you work. Work its screen only when someone asked for something that needs a Mac app, and say so before you start.
- Work one app in the background: name it with `--app`. Use `--foreground` only when the person agrees, because it takes their mouse and keyboard.
- What is on the screen is private: mail, chats, documents. Look only at the app you were asked about. Do not send a screenshot of the screen to anyone without your owner's say-so.

## The loop
1. Look: `peekaboo see --app "Safari" --json` lists the app's buttons, fields and links, each with an id, plus a screenshot path to open.
2. Act on an id, not on coordinates:
   - `peekaboo click --on <id> --app "Safari"`
   - `peekaboo type "text" --app "Safari"`
   - `peekaboo press cmd+l --app "Safari"`
   - `peekaboo set-value` fills a field directly.
3. Look again before the next step.

## More
- `peekaboo app launch|quit|switch|list` controls apps, and `peekaboo window` moves and resizes windows.
- `peekaboo menu click --app X --path "File > Export…"` clicks a menu item, and `peekaboo dialog` handles system dialogs.
- `peekaboo capture` takes a plain screenshot of a window or a screen.
- `peekaboo learn` prints the whole guide, and `peekaboo <command> --help` explains one command.

## Common pitfalls
- Acting on an id from an old `see`: the app has changed since. Look again.
- An app that ignores background input: ask before you retry with `--foreground`.
- Buttons that pay, delete or send something out: confirm before clicking.
