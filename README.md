# Vital Replay Viewer — macOS

Independent macOS update channel. Windows releases remain in `consealmente/fortnite-replay-viewer` and are not modified here.

v0.1.6 is based on the Windows v0.1.5 feature overlay with macOS-specific startup, runtime path, native Edit menu, dedicated Updates menu and local Recent Replays history (50 successfully opened codes). The existing Mac parser and Electron runtime are retained. New update assets are named `Vital-Viewer-Mac-Update.json` and explicitly require `platform: darwin`.

This repository contains the update overlay, not a complete installer. Existing v0.1.5 Mac installations need a one-time migration. Subsequent updates use Updates → Check for updates. Recent history starts with replays successfully opened after installing this update.
