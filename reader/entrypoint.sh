#!/bin/sh
# "login": starts a virtual screen + noVNC on port 6080 and opens the browser with a screen.
# Any other mode: runs the reader headless.
set -e
if [ "$1" = "login" ]; then
  Xvfb :99 -screen 0 1280x900x24 >/dev/null 2>&1 &
  export DISPLAY=:99
  sleep 1
  x11vnc -display :99 -forever -shared -nopw -quiet -rfbport 5900 >/dev/null 2>&1 &
  websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
  echo "Open http://<this machine>:6080/vnc.html in your browser to sign in."
fi
exec node reader.js "$@"
