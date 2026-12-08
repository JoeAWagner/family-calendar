#!/usr/bin/env bash
# One-shot installer for an x86 Ubuntu Desktop machine (e.g. an old all-in-one
# PC): runs the Family Calendar server as a systemd service and launches it
# fullscreen in Chromium on boot. Companion to setup-kiosk.sh (Raspberry Pi) —
# the app and the familycal service are identical; only the packaging, the
# screen-blanking method and auto-login differ.
#
# Target: Ubuntu Desktop (GNOME). Run from the project folder:  ./setup-kiosk-ubuntu.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVICE=/etc/systemd/system/familycal.service

TARGET_USER="${SUDO_USER:-$USER}"
USER_HOME="$(eval echo "~$TARGET_USER")"

echo "== Family Calendar kiosk setup (x86 Ubuntu) =="
echo "   app dir : $APP_DIR"
echo "   user    : $TARGET_USER"
echo ""

command -v systemctl >/dev/null 2>&1 || { echo "!! Needs a systemd Linux. Aborting."; exit 1; }
command -v apt-get   >/dev/null 2>&1 || { echo "!! This installer is for Ubuntu/Debian (apt). Aborting."; exit 1; }

if [ ! -f "$APP_DIR/.env" ]; then
  echo "!! No .env found in $APP_DIR."
  echo "   Copy .env.example to .env and fill it in (and copy token.json from wherever"
  echo "   you first ran 'Connect Google') before starting the kiosk. Continuing anyway…"
  echo ""
fi

echo "==> Installing packages (fonts, curl, unclutter)…"
sudo apt-get update -qq
sudo apt-get install -y fonts-noto-color-emoji curl ca-certificates unclutter >/dev/null || \
  sudo apt-get install -y fonts-noto-color-emoji curl ca-certificates >/dev/null
fc-cache -f >/dev/null 2>&1 || true

echo "==> Installing a browser (Chromium)…"
# Ubuntu ships Chromium as a snap via a transitional apt package; either way the
# launcher finds it. Fall back to the snap directly if apt has no candidate.
if ! command -v chromium-browser >/dev/null 2>&1 && ! command -v chromium >/dev/null 2>&1 \
     && ! command -v google-chrome >/dev/null 2>&1; then
  sudo apt-get install -y chromium-browser >/dev/null 2>&1 || \
  sudo apt-get install -y chromium >/dev/null 2>&1 || \
  { command -v snap >/dev/null 2>&1 && sudo snap install chromium >/dev/null 2>&1; } || \
  echo "   (could not auto-install Chromium — install Chromium or Google Chrome by hand)"
fi

# The app needs Node 18+ (global fetch). Install from NodeSource when missing/old.
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
fi
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "==> Installing Node 20 (found: ${NODE_MAJOR:-none}, need 18+)…"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - >/dev/null
  sudo apt-get install -y nodejs >/dev/null
fi
NODE_BIN="$(command -v node)"
echo "    node $(node -v) at $NODE_BIN"

if [ ! -d "$APP_DIR/node_modules" ]; then
  echo "==> Installing app dependencies (npm install)…"
  ( cd "$APP_DIR" && npm install --omit=dev )
fi

echo "==> Making boot guard + kiosk launcher executable…"
chmod +x "$APP_DIR/verify-assets.sh" "$APP_DIR/kiosk-ubuntu.sh"

echo "==> Writing systemd service $SERVICE…"
sudo tee "$SERVICE" >/dev/null <<EOF
[Unit]
Description=Family Calendar server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$TARGET_USER
WorkingDirectory=$APP_DIR
# Boot guard: repair missing/corrupted front-end assets before the server
# starts. The '-' prefix and the script's own exit 0 never block boot.
ExecStartPre=-$APP_DIR/verify-assets.sh
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now familycal.service

echo "==> Enabling auto-login (so the kiosk starts at boot)…"
GDM_CONF=/etc/gdm3/custom.conf
if [ -f "$GDM_CONF" ] && command -v python3 >/dev/null 2>&1; then
  sudo cp "$GDM_CONF" "$GDM_CONF.familycal.bak"
  sudo python3 - "$GDM_CONF" "$TARGET_USER" <<'PY'
import sys, configparser
path, user = sys.argv[1], sys.argv[2]
cp = configparser.ConfigParser(); cp.optionxform = str
cp.read(path)
if not cp.has_section('daemon'): cp.add_section('daemon')
cp.set('daemon', 'AutomaticLoginEnable', 'true')
cp.set('daemon', 'AutomaticLogin', user)
with open(path, 'w') as f: cp.write(f)
PY
  echo "    auto-login enabled for $TARGET_USER (backup: $GDM_CONF.familycal.bak)"
else
  echo "    (couldn't edit $GDM_CONF automatically — enable auto-login in"
  echo "     Settings → System → Users, or your display manager's config)"
fi

echo "==> Installing kiosk autostart entry…"
AUTOSTART_DIR="$USER_HOME/.config/autostart"
mkdir -p "$AUTOSTART_DIR"
cat > "$AUTOSTART_DIR/familycal-kiosk.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Family Calendar Kiosk
Exec=$APP_DIR/kiosk-ubuntu.sh
X-GNOME-Autostart-enabled=true
EOF
sudo chown -R "$TARGET_USER":"$TARGET_USER" "$AUTOSTART_DIR" 2>/dev/null || true

echo "==> Installing daily auto-update timer…"
chmod +x "$APP_DIR/update.sh"
# Let the app restart the service, trigger updates, reboot, and bounce the
# network without a password (the update timer + the Settings screen buttons).
sudo tee /etc/sudoers.d/familycal >/dev/null <<EOF
$TARGET_USER ALL=(root) NOPASSWD: /bin/systemctl restart familycal, /usr/bin/systemctl restart familycal, /bin/systemctl start familycal-update.service, /usr/bin/systemctl start familycal-update.service, /bin/systemctl reboot, /usr/bin/systemctl reboot, /bin/systemctl restart NetworkManager, /usr/bin/systemctl restart NetworkManager
EOF
sudo chmod 440 /etc/sudoers.d/familycal
sudo tee /etc/systemd/system/familycal-update.service >/dev/null <<EOF
[Unit]
Description=Family Calendar auto-update (git pull + restart)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$TARGET_USER
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/update.sh
EOF
sudo tee /etc/systemd/system/familycal-update.timer >/dev/null <<EOF
[Unit]
Description=Run Family Calendar auto-update daily

[Timer]
OnCalendar=*-*-* 04:00:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now familycal-update.timer

echo ""
echo "== Done =="
echo "  Server:   sudo systemctl status familycal   (logs: journalctl -u familycal -f)"
echo "  Kiosk:    reboot to launch it  ->  sudo reboot"
echo "  Update:   daily at 04:00 (pulls from the GitHub 'origin' remote)"
echo "            run now with:  ./update.sh"
echo ""
echo "  No mmWave radar or hardware backlight on this box — presence features"
echo "  fall back to the idle timer and the software dimmer, which is fine."
echo ""
echo "  If Google isn't connected yet, open http://localhost:3000 once and tap"
echo "  'Connect Google', or copy token.json from your PC into $APP_DIR."
