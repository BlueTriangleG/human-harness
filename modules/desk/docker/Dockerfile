# The role's desktop: Xfce with Firefox (libavcodec for H.264, which Vimeo and most video sites need) on a 1280x800
# virtual screen, VNC and noVNC to watch it, xdotool to work it.
# Built by scripts/desk.py on first use; the image is tagged by a hash of this directory, so a change here rebuilds it.
FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 DISPLAY=:1
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xfce4 xfce4-terminal dbus-x11 x11vnc novnc websockify xdotool scrot xclip \
      firefox-esr libavcodec59 fonts-dejavu-core fonts-noto-cjk tzdata ca-certificates curl sudo procps \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash me && echo 'me ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/me
COPY start.sh /usr/local/bin/start-desk
RUN chmod +x /usr/local/bin/start-desk
USER me
WORKDIR /home/me
EXPOSE 6080
CMD ["start-desk"]
