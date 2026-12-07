---
name: desk
description: 你自己的电脑桌面：Docker 里一台 Linux 桌面（Xfce、Firefox），截屏看、点、打字，不碰 Mac 自己的屏幕。活要真桌面、要像人一样在网站上点来点去、或者程序没有命令行的时候翻。
---
# 你自己的桌面（desk）

## 是什么
一台归你用的 Linux 桌面：Xfce，带 Firefox、终端，还有你自己装的东西（`desk sh "sudo apt-get install -y …"`）。它跑在这台电脑的 Docker 里，不碰 Mac 自己的屏幕，不挡谁的事。每个命令都会在桌面没开时自己把它开起来；第一次开要先做桌面，要几分钟。

## 怎么做
1. `desk shot` 截一张屏，打开它打出的路径。屏幕是 1280x800，图上哪个像素，就点哪个坐标。
2. 只做一件事：`desk click X Y`、`desk type "text"`、`desk key ctrl+l` 或 `desk scroll down 5`。
3. 再截一张，看做成了你想要的样子，再做下一步。不要闭着眼连点。

## 命令
- `desk open https://…` 用 Firefox 打开链接；`desk open xfce4-terminal` 打开程序。
- 点：
  - `desk click X Y [left|middle|right] [次数]`
  - `desk double X Y`
  - `desk move X Y`
  - `desk drag X1 Y1 X2 Y2`
- `desk scroll up|down|left|right [格数] [X Y]` 滚动。
- 打字：
  - `desk type "文字"` 只适合英文和符号。
  - 中文、表情、长文用 `desk paste "文字"`，打字会打错。
  - `desk key Return`、`desk key ctrl+a BackSpace`、`desk key alt+F4` 按键。
- `desk windows` 列出开着的窗口。
- `desk sh "命令"` 在桌面里跑命令，能 sudo。命令比点更快的时候用它。
- 文件：桌面上的 `~/share` 就是这边模块的 `share/`（在模块的 state 目录里）。要传进传出的文件放那里。
- `desk down`：一阵子不用就关掉，它占内存。文件和装的东西都留着。桌面设成常开时（有人在看），`desk down` 会说一声、不关：那就让它开着。

## 视频
普通视频在这里的 Firefox 里能播。有版权保护（DRM）的放不了：一部分 Vimeo 视频、Netflix、大多数付费的流媒体。这台 Linux 上的 Firefox 没有 Widevine，播放器会报 "Rights issue" 之类的错。这种视频，网站允许的话用 watch_video，或者问人要文件。

## 有人在看
这台电脑上的人都能在浏览器里实时看这个桌面，地址是 `desk up` 打出来的那个（没改端口就是 http://localhost:6080/vnc.html）。替谁在上面做事，就把链接给他。

## 常见的坑
- 照着旧截图点：页面已经变了。先截一张新的。
- 用 `desk type` 打中文会乱码，用 `desk paste`。
- 网站要登录：问清楚是谁的账号，让本人自己登，或者问他要填什么。不用别人的名义注册账号，没给你用在这里的密码不填。
