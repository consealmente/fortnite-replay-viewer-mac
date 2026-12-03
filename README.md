# Vital Replay Viewer — macOS

Independent macOS update channel. Windows remains in `consealmente/fortnite-replay-viewer`.

v0.1.8 fixes dropped Board/Tournament mode clicks by using synchronous mode changes, makes the home header wrap at narrow widths, uses a stable active tab, positions admin panels below the header and restores scroll offsets when switching. The macOS updater, clipboard support, parser and Recent Replays remain unchanged. Tested isolated packaged Board/Tournament DOM scripts in Chromium at 540, 720, 900, 1100, 1280 and 1440 px with 40 rapid mode clicks; physical macOS execution not tested. The animation was removed for reliable switching.

Existing migrated Mac installations use Updates → Check for updates. This repository is the eleven-file update overlay, not a full installer.
