#!/bin/sh
set -eu
export DISPLAY=:1 XAUTHORITY=/tmp/openborg-xauth XDG_RUNTIME_DIR=/tmp/openborg-xdg
umask 007
mkdir -m 700 "$XDG_RUNTIME_DIR"
touch "$XAUTHORITY"
chmod 600 "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 "${OPENBORG_RESOLUTION:-1280x800}x24" -nolisten tcp -auth "$XAUTHORITY" &
for n in $(seq 1 50); do
  xdotool getdisplaygeometry >/dev/null 2>&1 && break
  sleep 0.1
done
xdotool getdisplaygeometry >/dev/null
dbus-launch --exit-with-session xfce4-session &
# VNC carries no clipboard in either direction. The runtime manager reads and writes it with xsel under the control lease.
x11vnc -quiet -display "$DISPLAY" -rfbport 0 -unixsock "$XDG_RUNTIME_DIR/watch.sock" -forever -shared -viewonly -nosel -nopw &
# Keep the shorter polling and update delay on the interactive socket.
x11vnc -quiet -wait 8 -defer 4 -setdefer -2 -display "$DISPLAY" -rfbport 0 -unixsock "$XDG_RUNTIME_DIR/control.sock" -forever -shared -nosel -nopw &
# A browser window that opens before the window manager is not maximized. Give the window manager a moment, and start
# the browser anyway if it does not come.
for n in $(seq 1 100); do
  xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' && break
  sleep 0.2
done
exec node /opt/openborg/browser.mjs
