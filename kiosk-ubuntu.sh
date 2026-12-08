#!/usr/bin/env bash
# Launches the Family Calendar fullscreen in Chromium once the app server is up.
# Ubuntu Desktop (GNOME) version — companion to kiosk.sh (Raspberry Pi).
# Wired to run on login by setup-kiosk-ubuntu.sh (XDG autostart).
set -u
URL="http://localhost:3000"

# Wait for the app server to answer (systemd starts it independently).
for _ in $(seq 1 60); do
  if curl -sf "$URL/api/config" >/dev/null 2>&1; then break; fi
  sleep 2
done

# Keep the screen awake. GNOME (Wayland or X11) is driven via gsettings; add the
# X11 xset calls too for X sessions. All best-effort.
if command -v gsettings >/dev/null 2>&1; then
  gsettings set org.gnome.desktop.session idle-delay 0 2>/dev/null || true
  gsettings set org.gnome.desktop.screensaver lock-enabled false 2>/dev/null || true
  gsettings set org.gnome.desktop.screensaver idle-activation-enabled false 2>/dev/null || true
  gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing' 2>/dev/null || true
  gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-battery-type 'nothing' 2>/dev/null || true
fi
if [ "${XDG_SESSION_TYPE:-}" != "wayland" ]; then
  xset s off 2>/dev/null || true
  xset -dpms 2>/dev/null || true
  xset s noblank 2>/dev/null || true
  # Hide the mouse cursor when idle (X11 only; Wayland ignores it).
  command -v unclutter >/dev/null 2>&1 && unclutter -idle 0.5 -root &
fi

# Use whichever browser is installed (Chrome is the most reliable kiosk on
# Ubuntu, then apt/snap Chromium under its various command names).
CHROME="$(command -v google-chrome-stable || command -v google-chrome \
  || command -v chromium-browser || command -v chromium || echo chromium)"

# --ozone-platform-hint=auto lets Chromium pick Wayland or X11 correctly.
exec "$CHROME" \
  --kiosk \
  --noerrdialogs \
  --disable-infobars \
  --disable-session-crashed-bubble \
  --disable-features=Translate \
  --check-for-update-interval=31536000 \
  --disable-pinch \
  --overscroll-history-navigation=0 \
  --ozone-platform-hint=auto \
  --incognito \
  "$URL"
