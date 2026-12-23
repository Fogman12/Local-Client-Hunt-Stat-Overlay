# Hunt KDA Overlay: local client

Shows the stats board in a transparent window on top of Hunt, so you can see it while you play. The window is click-through, so it never blocks the game.

## Quickstart:

1) Double-click Start Overlay.bat. The first run takes about a minute.
2) Enter lifetime totals at http://localhost:7777/control.
3) Set Hunt to Borderless or Windowed, or put the overlay on a second monitor.

## Start Here
Double-click **`Start Overlay.bat`**. After the first run it opens straight away.

On the first run:
- If **Node.js** isn't installed, it asks `Install Node.js now [Y,N]?`. Press **Y** to install it automatically with winget; Windows asks for permission, click **Yes**. Press **N** for a link to install it yourself from https://nodejs.org.
- Then it installs **Electron**, which takes a minute or two.

A small board icon appears in the system tray (the ^ by the clock). Click it for every setting.

## Hunt setting
Set Hunt's **Window Mode** to **Borderless** or **Windowed**. In exclusive **Fullscreen**, Windows draws the game over everything, so the overlay can't show. You could alternatively leave hunt in **Fullscreen** and have the overlay on another monitor

## Where the stats come from
- If the stream `start.bat` server is already running, the overlay uses it. You get the same numbers as OBS and the same Touch Portal buttons.
- If it isn't running, the overlay starts its own copy from the `server` folder. That copy also serves OBS at `http://localhost:7777/`, so you can use just this app instead of `start.bat` from the stream obs app.
- Settings such as lifetime totals, `deathTracking`, `lastMissionCheck` and the `gameLog` path are in `server/config.json`. They work the same way as in the main overlay.
- Kills and assists are corrected from the Last Mission Statistics page the same way as in the main overlay. Keep Hunt in borderless or windowed mode for that.
- The board, win streak (W/L with 🔥 and 💩), lifetime arrow and stamps are identical to the OBS overlay.

## Hotkeys
These work while you're in the game.

| Setting | Default | Action |
|---|---|---|
| `toggleOverlay` | Ctrl+Alt+O | Show / hide the overlay |
| `moveMode` | Ctrl+Alt+E | Move mode: drag the board to where you want it, then press again to lock it |
| `bigger` / `smaller` | Ctrl+Alt+Up / Down | Bigger / smaller |
| `kill` | Ctrl+Alt+K | Kill +1 |
| `assist` | Ctrl+Alt+A | Assist +1 |
| `death` | Ctrl+Alt+D | Death +1 (only needed if deathTracking is `manual`) |
| `undo` | Ctrl+Alt+Z | Undo |

### Changing hotkeys
1. In the tray menu, choose **Hotkeys → Edit hotkeys…**. This opens `client-settings.json`.
2. Change the keys in the `"hotkeys"` section, for example:
   ```json
   "kill": "F9",
   "assist": "Ctrl+Shift+F10",
   "death": "",
   ```
   - Combine `Ctrl`, `Alt` and `Shift` with a key using `+`.
   - Keys can be letters, numbers, `F1`–`F24`, `Up` `Down` `Left` `Right`, `Home` `End` `PageUp` `PageDown` `Insert` `Delete`, or number-pad keys `num0`–`num9`.
   - `""` turns a hotkey off.
3. Save the file, then choose **Hotkeys → Reload hotkeys** in the tray menu. You don't need to restart.

The **Hotkeys** menu shows each current key and marks any that are invalid or already taken by another app.

**Pick keys Hunt doesn't use.** A hotkey is captured before Hunt sees it, so binding something like `F` or `Shift` alone would stop it from working in the game.

## Vertical or horizontal
In the tray menu, choose **Layout → Vertical (tall)** or **Layout → Horizontal (wide)**. Both show the same stats. The board switches right away and keeps its size % and top-left corner.

Layout, size, opacity, position and hotkeys are all saved in `client-settings.json`.

## Streaming
- With **Game Capture** in OBS, the overlay window doesn't appear on stream. Keep the Browser Source for viewers.
- With **Display Capture**, viewers would see the overlay too. Hide it with Ctrl+Alt+O, or remove the Browser Source.

