# FileHop

Send files and folders between computers on the same network: Windows, Mac and Linux, in any
combination. The computers talk to each other directly. No cloud, no account, no third-party server.

- Finds the other computers on your network by itself (or add one by its IP address), and shows each
  as a picture of that kind of machine: laptop, all-in-one, mini, studio box, tower
  (Macs report their model; PCs their case type and maker/model)
- Sends whole folders, keeping their structure, empty folders included
- Every computer can send and receive at the same time, to and from several computers at once
- Nothing is saved until the receiver clicks **Accept**
- Every file is checked (SHA-256) on arrival
- Updates itself from this repository's Releases
- System, Light and Dark appearance

## Install

Download the latest version from the [Releases page](../../releases/latest) and install it on each
computer:

| Computer | Download | First launch |
| --- | --- | --- |
| Windows 10/11 | `FileHop-Setup-x.y.z.exe` | If you see "Windows protected your PC", click **More info → Run anyway**. When Windows Firewall asks, tick **Private networks** and click **Allow**. |
| Mac with Apple chip (M1 or later) | `FileHop-x.y.z-mac-arm64.dmg` | Drag FileHop to Applications. The first time, macOS refuses to open it: go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**. Allow incoming connections when asked. |
| Mac with Intel chip | `FileHop-x.y.z-mac-x64.dmg` | Same as above. |
| Linux | `FileHop-x.y.z-linux-x86_64.AppImage` | Make it executable (`chmod +x FileHop-*.AppImage`) and run it. If you use a firewall, allow TCP 48620 and UDP 48621. |

The warnings appear because the app isn't signed with a paid Windows or Apple developer certificate.

## Use it

1. Open FileHop on both computers. Each shows the other under **Nearby devices** within a few seconds.
2. Drop files or folders into the window (or use **Choose files** / **Choose folder**).
3. Pick the other computer and click **Send**.
4. The other computer asks to **Accept** or **Decline**. Received files go to `Downloads/FileHop`
   (change it under **Change…** or in Settings).

You can start more sends while others are running, to the same computer or to different ones.

## Updates

FileHop checks this repository's Releases when it starts and every 4 hours.

- **Windows and Linux (AppImage):** the new version downloads in the background. A banner offers
  **Restart now**; otherwise it installs the next time FileHop is closed.
- **Mac:** the same, using FileHop's own updater (macOS's built-in one needs a paid Apple certificate).
  FileHop downloads the new version, checks it against the published checksum and signature, and swaps
  it in when you restart or quit. This needs FileHop to be in your Applications folder; if it isn't, a
  banner offers the download instead. (Copies older than 1.0.5 need one manual update to get this.)

### Publishing a new version

```
npm version patch        # or minor / major: bumps the version and tags it
git push --follow-tags
```

GitHub Actions then builds the Windows, Mac and Linux versions (about 10 minutes) and publishes them
as a Release. Installed copies pick it up on their next check.

## If the other computer doesn't show up

- Both computers must be on the same network. Guest Wi-Fi and some office networks keep devices
  apart, which blocks FileHop.
- On Windows, set the network to **Private** (Settings → Network & internet → your connection).
- Type the other computer's address into **Add by IP**. Each FileHop window shows its own address under
  **This computer** (with a copy button). Adding it on one side is enough.
- If you dismissed the Windows Firewall prompt, allow FileHop from an administrator PowerShell:

  ```powershell
  New-NetFirewallRule -DisplayName "FileHop" -Direction Inbound -Program "$env:LOCALAPPDATA\Programs\FileHop\FileHop.exe" -Action Allow -Profile Private
  ```

FileHop uses TCP port 48620 (transfers) and UDP port 48621 (finding other computers).

## Safety

- Nothing is written until you accept, and requests nobody answers expire after 2 minutes.
- Files land only inside your receive folder. Names that try to escape it (`..`, drive letters) are
  refused, and names Windows can't store are cleaned up.
- Nothing is ever overwritten: a second `Photos` folder arrives as `Photos (1)`.
- Half-received files are deleted if a transfer is cancelled or fails.
- Only the computer running FileHop can use its window. Other computers can only ask to send you files,
  never browse or download from you.

**Not encrypted:** files travel as plain data over your local network, so someone else on the same
network could in principle capture them. Fine at home; avoid sending sensitive files on public Wi-Fi.

## Development

```
npm install
npx install-electron     # Electron 45+ downloads its runtime as a separate step
npm start                # run the desktop app
npm test                 # end-to-end tests (several FileHop instances talking on this machine)
npm run dist             # build an installer for this OS into dist/
```

`node src/cli.js` runs FileHop without the desktop app (in a terminal, with the window in your web
browser), which is handy on a headless Linux machine. `--help` lists its options.

| Path | What it is |
| --- | --- |
| `src/core.js` | Discovery, transfers and the local server behind the window. Node.js built-ins only. |
| `src/ui.html` | The FileHop window (works in the desktop app and in a browser). |
| `src/devices/` | Device pictures for the device cards (generated with ChatGPT image generation for FileHop). `src/devices.js` shows them, with drawn fallbacks. |
| `src/cli.js` | Command-line version. |
| `electron/` | Desktop app: window, file dialogs, notifications, automatic updates. |
| `test/e2e.js` | End-to-end tests, including simultaneous transfers between several devices. |
| `.github/workflows/` | Tests on every push; builds and publishes Releases for version tags. |
