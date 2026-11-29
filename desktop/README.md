# Companion Desktop (Floating Nikki)

Electron desktop wrapper for **Floating Nikki** on Windows.

## Requirements

- Windows 10 / 11
- Node.js 18+ and npm

## Build and install on Windows

From the repository root, run these commands in PowerShell:

```powershell
cd desktop
npm install
npm run dist
```

Run the generated `Companion-Setup-1.0.0.exe` installer from `desktop/dist` (the version in the filename follows `package.json`). The installer creates desktop and Start menu shortcuts and launches Companion when setup finishes. Companion then starts as a floating Nikki window and stays in the system tray when its windows are closed.

To uninstall, open **Windows Settings → Apps → Installed apps**, choose **Companion**, then select **Uninstall**. To stop Companion launching when you sign in to Windows, right-click its tray icon and turn off **Launch at login**. The app remembers that choice.

## Run from source

From the `desktop` folder, `npm start` still launches the development app. To load a local web app, start the web app separately and set `COMPANION_URL=http://localhost:3000` (the `npm run dev` script does this).

### Custom Backend URL

By default, the app loads `https://companion-app-pied-chi.vercel.app` (or `http://localhost:3000` if the production health check fails and a local dev server is running). To override the URL explicitly:

```powershell
$env:COMPANION_URL="https://companion-app-pied-chi.vercel.app"
npm start
```

Or in Command Prompt (`cmd.exe`):

```bat
set COMPANION_URL=https://companion-app-pied-chi.vercel.app
npm start
```

## Features

- Frameless, transparent, always-on-top, draggable Floating Nikki window positioned at the bottom-right of the primary display (no taskbar entry).
- System tray icon with **Open Companion**, **Show Nikki / Hide Nikki**, **Pause / Resume Nikki**, **Do Not Disturb**, **Launch at login**, and **Exit Companion**.
- Single-instance lock so launching again focuses the existing instance.
- Automatic retry page if the remote app fails to load.
- Secure Electron settings (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`).
