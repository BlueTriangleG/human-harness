#!/bin/sh
# The desktop: a 1280x800 screen (screenshot pixels = click coordinates), Xfce on it, VNC and noVNC to watch it
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
Xvfb :1 -screen 0 1280x800x24 -nolisten tcp &
sleep 1
dbus-launch --exit-with-session startxfce4 >/tmp/xfce.log 2>&1 &
x11vnc -display :1 -forever -shared -nopw -quiet -rfbport 5900 >/tmp/vnc.log 2>&1 &
exec websockify --web /usr/share/novnc 6080 localhost:5900
