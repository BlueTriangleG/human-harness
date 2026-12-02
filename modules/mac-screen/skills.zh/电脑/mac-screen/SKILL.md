---
name: mac-screen
description: 用 Peekaboo 操作 Mac 自己的 app：看 app 的按钮和输入框，点、打字、菜单、窗口、对话框。这台 Mac 是主人的，你做事时他可能正在用。有人要你做一件要用 Mac 上的 app 的事时翻；要一台自己的桌面，有 desk 就用 desk。
---
# Mac 的屏幕（mac-screen）

## 是什么
`peekaboo` 是一个命令行工具（开源，MIT），能看、能操作 Mac 上的 app。它通过自己的一个后台服务干活，这个服务要两项 macOS 权限：屏幕录制和辅助功能。`peekaboo permissions status` 会告诉你开了没有、查的是哪个程序。没开的话，这里的命令都用不了。告诉主人要给哪个程序开：系统设置 > 隐私与安全性，在"录屏与系统录音"和"辅助功能"里各开一次。默认就是 peekaboo 程序本身，用 + 加进去。在那之前，有 desk 就用 desk。

## 开始之前
- 这台 Mac 是主人的，你做事时他可能正在用。只有在有人要你做一件要用 Mac 上的 app 的事时才动它的屏幕，动之前先说一声。
- 在后台操作一个 app：用 `--app` 写明是哪个。`--foreground` 会占用他的鼠标和键盘，要他同意才用。
- 屏幕上的东西是私密的：邮件、聊天、文档。只看要你看的那个 app。没有主人点头，不把屏幕截图发给任何人。

## 怎么做
1. 看：`peekaboo see --app "Safari" --json` 列出这个 app 的按钮、输入框和链接，每个都有编号，还给一张截图的路径，打开就能看。
2. 按编号操作，不按坐标：
   - `peekaboo click --on <编号> --app "Safari"`
   - `peekaboo type "文字" --app "Safari"`
   - `peekaboo press cmd+l --app "Safari"`
   - `peekaboo set-value` 直接填输入框。
3. 再看一眼，然后做下一步。

## 还有
- `peekaboo app launch|quit|switch|list` 管 app，`peekaboo window` 移动、缩放窗口。
- `peekaboo menu click --app X --path "File > Export…"` 点菜单，`peekaboo dialog` 处理系统对话框。
- `peekaboo capture` 直接截一个窗口或整个屏幕。
- `peekaboo learn` 打出完整的说明，`peekaboo <命令> --help` 讲一个命令。

## 常见的坑
- 拿旧的 `see` 里的编号操作：app 已经变了。再看一次。
- 有的 app 不理后台输入：先问人，再用 `--foreground` 重试。
- 付钱、删东西、往外发东西的按钮：点之前先确认。
