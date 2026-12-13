# Skippy

Group video calls for up to 10 people - audio, video, chat with history, file transfer and direct calls.
Apps for **Windows, macOS, Linux, Android and iPhone**, plus a small server you run for your group. All apps share the same interface and talk to the same server.

| Platform | Download | Status | Guide |
|---|---|---|---|
| **Windows** | [`Skippy-Setup-<version>.exe`](https://github.com/lrizio/Skippy/releases/latest) | Stable | [Skippy User Guide](docs/Skippy%20User%20Guide.pdf) |
| **Android** | [`Skippy-Android-<version>.apk`](https://github.com/lrizio/Skippy/releases/latest) | Stable (phone client) | [Skippy for Android User Guide](docs/Skippy%20for%20Android%20User%20Guide.pdf) |
| **macOS** | [`Skippy-<version>-mac.dmg`](https://github.com/lrizio/Skippy/releases/latest) | **Test release** (not yet run on real Apple hardware) | [Skippy for Mac and iPhone User Guide](docs/Skippy%20for%20Mac%20and%20iPhone%20User%20Guide.pdf) |
| **iPhone / iPad** | [`Skippy-unsigned.ipa`](https://github.com/lrizio/Skippy/releases/latest) (you sign it yourself) | **Test release** (phone client) | same guide as macOS |
| **Linux** | [AppImage / .deb, x86_64 + arm64](https://github.com/lrizio/Skippy/releases/latest) | **Test release** | [Skippy for Linux User Guide](docs/Skippy%20for%20Linux%20User%20Guide.pdf) |
| **Server** | [`Skippy-Server-*` in the latest release](https://github.com/lrizio/Skippy/releases/latest) | Stable; runs on Windows, Linux, macOS (Node 22.13+) | see below |

**Every download is on one page: the [latest release](https://github.com/lrizio/Skippy/releases/latest)** - all the apps, the server and the guides are attached to it, and the in-app "update available" banner opens it.

The phone apps (Android, iPhone) are clients only: no recording, no screen sharing, and no ringing while the app is closed.
**Test releases** are built and start-tested on GitHub's machines but need feedback from real users - please report what works and what doesn't at [Issues](https://github.com/lrizio/Skippy/issues).

## Download and install

1. **Install the app** (Windows shown; other platforms below) - download `Skippy-Setup-<version>.exe` from the [latest release](https://github.com/lrizio/Skippy/releases/latest) and run it.
   Windows SmartScreen will say "unknown publisher" because the installer isn't code-signed: click *More info -> Run anyway*.
2. **Get a server** - one person per group runs the Skippy server (everyone else just connects to it):
   - **Windows, easiest:** download `Skippy-Server-Windows-<version>.zip` from the release, unzip it and double-click `Start Skippy Server.bat` (or `Run Skippy Server in Background.bat` to run it hidden). No Node.js needed - `Skippy-Server.exe` has everything inside. Same SmartScreen note as above.
   - **Any OS (or if you prefer Node):**
   - Install [Node.js 22.13 or newer](https://nodejs.org/) (24+ recommended).
   - Download `Skippy-Server-<version>.zip` from the same release, unzip it, and in that folder run:
     ```
     npm install
     node server.js
     ```
     (on Windows you can then use `Start Skippy Server.bat`). It listens on port 8470 and keeps its data in `skippy.db`.
   - **Keep that window open** - closing it stops the server. To avoid that trap, double-click `Run Skippy Server in Background.bat` instead: it runs the server hidden, starts it whenever you sign in to Windows and restarts it if it crashes (log in `server.log`). `Stop Skippy Server Background.bat` undoes it.
   - Everyone must be able to reach that machine: same LAN, a VPN such as Tailscale, or port 8470 forwarded on the router.
3. **First run** - start Skippy, open **Server** on the login screen, enter the server address (`ws://<host-ip>:8470`), choose **Create account**, log in, pick your camera/microphone and join a room.

Full instructions with screenshots: **[Skippy User Guide (PDF)](docs/Skippy%20User%20Guide.pdf)**, also attached to each release.

### macOS
Test release, `Skippy-<version>-mac.dmg` (universal: Apple silicon + Intel), unsigned. Built by the **Build Apple apps** workflow, so no Mac is needed to get the file.
First launch: right-click the app > Open (or `xattr -dr com.apple.quarantine /Applications/Skippy.app`). macOS asks for camera/microphone at launch; screen sharing needs *System Settings > Privacy & Security > Screen Recording*. It lives in the menu bar, like the tray on Windows. Transcripts: `brew install whisper-cpp`, then the in-app setup downloads the language model.
Local build on a Mac: `cd app && npm install && npm run dist:mac`.

### iPhone / iPad (client only)
Test release, `Skippy-unsigned.ipa`. It must be signed to install: sideload with [Sideloadly](https://sideloadly.io/) or AltStore using a free Apple ID (re-sign every 7 days), or open `android/ios/App/App.xcodeproj` in Xcode, pick your team and press Run. No speaker picker (iOS chooses the audio route). Received files appear in *Files > On My iPhone > Skippy*. If the server is on Tailscale, the iPhone needs Tailscale running too.
Local build (on a Mac): `cd android && npm install && npm run build:ios`. Guide: "Skippy for Mac and iPhone User Guide" (attached to the latest release).

### Linux
Test release: `Skippy-<version>-linux-x86_64.AppImage` / `-arm64.AppImage` (any distro; `chmod +x` and run) and `Skippy-<version>-linux-amd64.deb` / `-arm64.deb` (Debian/Ubuntu/Raspberry Pi OS; `sudo apt install ./file.deb`), built by the **Build Linux apps** workflow. Ubuntu 23.10+ may need `--no-sandbox` for the AppImage (the .deb is fine); GNOME needs the AppIndicator extension to show the tray icon; screen sharing under Wayland uses PipeWire; transcripts need `whisper-cli` on the PATH.
Local build on Linux: `cd app && npm install && npm run dist:linux`. Guide: "Skippy for Linux User Guide" (attached to the latest release).

### Android (client only)
[`Skippy-Android-<version>.apk`](https://github.com/lrizio/Skippy/releases/latest) (in the latest release, with the "Skippy for Android User Guide" PDF) is a phone client for the same server: log in, rooms, direct calls, chat and file transfer.
Install it by sideloading (allow "install unknown apps", or `adb install -r Skippy-Android-<version>.apk`), then enter the server address under **Server** - if the server is on Tailscale, the phone needs Tailscale running too.
Build it yourself: needs JDK 21 and the Android SDK (platform 36); `cd android && npm install && npm run build`, then `gradlew assembleDebug` in `android/android`. Gradle must be told where the SDK is: set the `ANDROID_HOME` environment variable, or create `android/android/local.properties` containing `sdk.dir=C:/path/to/Android/Sdk` (that file is machine-specific and git-ignored).
The Android and iPhone apps share `app/renderer` with the desktop apps (`android/shim` holds the phone-specific parts; the Capacitor project for both lives in `android/`).

## What it does
- **Accounts**: register with name, email and optional callsign + password (8+ chars). Log in with *any* of name / email / callsign.
- **Remembers the last login**: the app signs straight back in as the last user on startup (session token kept encrypted via the OS keystore). **Log out** clears the token, returns to the login screen with the last name prefilled, and you can log in as someone else.
- **Rooms**: type a room name to create/join it. Hard cap of 10 per room (enforced by the server).
- **Audio/video devices**: choose microphone, camera and speaker in the lobby or live during a call; choices are remembered. Mute / stop-video buttons; hot-plugged devices are picked up.
- **Clickable links**: web addresses in chat open in the default browser.
- **Chat with history**: messages and file notices are stored per room on the server (last 200 shown on join).
- **File transfer**: the paperclip sends a file (max **2 GB**) directly to everyone in the call over WebRTC data channels. Received files stream to a temp folder on disk (not memory); the Save link copies them where you choose. Files are only delivered to people present at the time; history keeps the file *name*, not the content.
- **Two-factor authentication (optional, per user)**: **🔒 Security** (lobby) turns on TOTP - scan the QR code with any authenticator app (Google/Microsoft Authenticator, Authy, 1Password…), confirm a code, and save the 10 one-time backup codes. After that, login asks for the password and then a 6-digit code (or a backup code). Auto-login on startup is unaffected (it uses the remembered session). Turning it off needs the password plus a code. A used code cannot be replayed, and 5 wrong codes cancel the login attempt. If someone loses their phone *and* backup codes, the host runs `node reset-totp.js <name or callsign>` in `server/`.
- **Password recovery**: every new account is shown a one-time **recovery key** (save it in a password manager). On the login screen, **Forgot password?** takes your name plus that key and lets you choose a new password (other devices are signed out and you get a fresh key; two-factor still applies). If the key is lost, the server owner runs `node reset-password.js <name>` in the server folder to print a one-time code (valid 1 hour) that works the same way. Accounts that pre-date this can make a key under **Security**.
- **Mute and call clock**: calls start with your microphone on (a lobby option makes them start muted), every video window shows a microphone / muted symbol, the control strip sits at the top of the call screen, and a clock in the header shows how long you have been connected.
- **Screen sharing**: "Share screen" lets you pick a screen or window to show everyone instead of your camera.
- **Free-floating video windows**: drag any window to move it (put one participant above another) and drag its edges or corners to resize it; "Reset layout" tiles them again, double-click fills the call area. The chat can be hidden or resized, and all call controls sit in the title bar.
- **Full screen**: a button on every video window (shared screens too); Esc to leave. Your own tile shows a placeholder while you share, so Skippy never mirrors itself.
- **Clean installs**: the Windows installer closes any running Skippy and removes the previous version first.
- **Who is online**: the lobby lists everyone logged in, with a Call button each. In a call, the title bar is right-justified with a large call timer just before the buttons.
- **Rooms in use / Add someone**: the lobby lists every named room that has people in it (click to join; private direct calls are never listed). Inside a call, **➕ Add someone** rings a person and brings them into the call you are already in (up to 10); people added to a private call only see chat from after they joined.
- **Direct messages**: **💬 Messages** (lobby or call screen, or the *Message* button next to anyone online) sends a text to one person without a call. Messages are stored on the server; if the person is offline they find them (with an unread badge) at next login, and online people get a chime and a desktop notification. Opening a conversation marks it read. Chat typed inside a direct call is the same conversation.
- **Direct calls**: **📞 Call someone** (lobby or in a call) lists who is online - click Call, or type a name/callsign. They get a ringing dialog (and the window pops up from the tray); Accept opens a private two-person room (with its own chat history). Rings for 45 s. You can only call people who are logged in.
- **Missed calls**: calls you didn't answer (rang out, caller hung up first, or you were offline) are kept on the server and listed under **Missed calls** on the lobby screen with the caller and time. **Call back** rings them, ✕ dismisses one, **Clear all** empties the list (last 50 are kept).
- **Call recording and transcripts**: **Record** saves the call audio on your PC, one track per speaker (everyone sees a REC indicator). **🎙 Recordings → Make text** transcribes it offline with whisper.cpp (one-time ~190 MB download of the engine and model, Windows) into `Transcript.txt`, each line naming the speaker: `[0:03:12] Alice: ...`.
- **Runs in the background**: closing the window or logging out hides Skippy to the system tray instead of quitting; click the tray icon to reopen, or use *Quit Skippy* there. While logged in it keeps its server connection, so calls still ring. Open **⚙ Settings** (login screen or lobby) and tick *Start Skippy automatically when Windows starts* to launch hidden at sign-in (the tray menu has the same switch). *Keep me signed in* (on by default) saves the login, encrypted, so Skippy skips the login page; if the server or Tailscale is not up yet, it keeps retrying until it answers. (This is a tray app, not an OS service; logged-out users cannot receive calls.)
- **Version + updates**: the version is in the title bar and on the login screen. On startup the app asks the server for `/update.json`; if it announces a newer version a banner offers a download link. To announce a release, edit `server/update.json` (`version`, `url`, `notes`). Opt out with *Check for updates on startup*.

## Run it
1. Start the server: `Start Skippy Server.bat` (or `cd server && npm start`). Listens on port 8470, data in `server/skippy.db`.
2. Start the app: `Start Skippy.bat` (or `cd app && npm start`).
3. On the login screen, expand **Server** and set the server address (default `ws://localhost:8470`). Everyone must use the same server.

First time: `npm install` in both `server/` and `app/`, then `node app/node_modules/electron/install.js` if the Electron binary didn't download.

## Packaging
`cd app && npm run dist` builds an installer for the current OS (NSIS / dmg / AppImage+deb) via electron-builder; `dist:mac` and `dist:linux` are the explicit variants. Mac and iPhone builds need macOS, so they run on GitHub Actions (`.github/workflows/build-apple.yml`); `build-linux.yml` does the same for Linux. Both are started by hand from the Actions tab.

## Things to know
- **Topology is a full mesh**: each participant sends video to each other participant. Fine for small groups; bitrate is lowered automatically as the room fills (800 kbps -> 400 -> 200 kbps per stream). 10 people on a weak uplink will struggle.
- **Internet use**: STUN (Google's public server) is configured by default, which handles most home NATs. Since 1.19.2 the **server also runs a TURN media relay** (UDP port 3478, only for logged-in users; the apps get the credentials automatically), so two people who can't reach each other directly - for example two phones on mobile data - can still call through it. It advertises the server PC's Tailscale address (or set `SKIPPY_TURN_IP`; `SKIPPY_TURN_PORT` changes the port, `SKIPPY_TURN=0` turns it off) - allow UDP 3478 in the firewall. You can still add your own TURN server to `iceServers` in the app's `settings.json`.
- **Security**: passwords are scrypt-hashed server-side. Authenticator secrets are stored in the server database (they must be readable to check codes), so the host can see them - 2FA protects against stolen passwords, not a malicious host. Over the internet, put the server behind TLS (e.g. a reverse proxy) and use `wss://` in the Server field - plain `ws://` sends the password unencrypted. Media is always DTLS-SRTP encrypted by WebRTC.
- Direct-call rooms are private to the two users; the server rejects anyone else.
- Settings file: `%APPDATA%\skippy\settings.json` (Windows), `~/Library/Application Support/skippy/settings.json` (macOS), `~/.config/skippy/settings.json` (Linux).

## Tests
`server/test.js` - server integration test (auth, 10-person cap, history). Run: `cd server && node test.js`.
