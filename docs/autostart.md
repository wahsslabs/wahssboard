# Start Wahssboard when you log in

Optional. `wahss start` runs the server in a terminal, and that is all you need to try it. These templates keep it running in the background instead.

Install `wahss` first, stop any server you started by hand, and paste the block for your system into a terminal. It fills in the paths to Node and `wahss` on your computer. **If you later install another version of Node, paste the block again:** version managers such as nvm put each version in its own folder. The block replaces the service that is running and starts the new one.

## macOS

```bash
NODE="$(command -v node)"; WAHSS="$(command -v wahss)"
mkdir -p ~/Library/LaunchAgents ~/Library/Logs
cat > ~/Library/LaunchAgents/wahssboard.plist <<EOF_PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>wahssboard</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>exec "\$0" "\$@"</string>
    <string>$NODE</string>
    <string>$WAHSS</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/wahssboard.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/wahssboard.log</string>
</dict>
</plist>
EOF_PLIST
plutil -lint ~/Library/LaunchAgents/wahssboard.plist && {
  launchctl bootout "gui/$(id -u)/wahssboard" 2>/dev/null
  while launchctl print "gui/$(id -u)/wahssboard" >/dev/null 2>&1; do sleep 1; done
  launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/wahssboard.plist
}
```

| | |
|---|---|
| Restart, for example after an upgrade | `launchctl kickstart -k "gui/$(id -u)/wahssboard"` |
| Turn off | `launchctl bootout "gui/$(id -u)/wahssboard"`, then delete the file |
| Log | `~/Library/Logs/wahssboard.log` |

macOS protects Documents, Desktop and Downloads. If a project in one of them does not load, allow Node under **System Settings > Privacy & Security**, or move the project.

## Linux (systemd)

This template has not been tested on a Linux machine yet.

```bash
NODE="$(command -v node)"; WAHSS="$(command -v wahss)"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/wahssboard.service <<EOF_UNIT
[Unit]
Description=Wahssboard

[Service]
ExecStart="$NODE" "$WAHSS" start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF_UNIT
systemctl --user daemon-reload
systemctl --user enable wahssboard
systemctl --user restart wahssboard
```

| | |
|---|---|
| Restart, for example after an upgrade | `systemctl --user restart wahssboard` |
| Turn off | `systemctl --user disable --now wahssboard` |
| Log | `journalctl --user -u wahssboard` |
| Keep it running when you are logged out | `loginctl enable-linger "$USER"` |

## Another port

`wahss start` uses port 5004. To change it, set `PORT` in the template: an `EnvironmentVariables` dictionary on macOS, a line `Environment=PORT=5005` under `[Service]` on Linux. Then set `WAHSS_URL=http://127.0.0.1:5005` wherever you run `wahss`.
