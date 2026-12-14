<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
    <img src="assets/brand/logo-light.svg" alt="NearSend" width="355">
  </picture>
</p>

<p align="center"><b>Share files and folders between devices on your Wi-Fi, straight from the browser.</b></p>

<p align="center">
  <img alt="Node &gt;=22.2" src="https://img.shields.io/badge/Node-%3E%3D22.2-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="dependencies 0" src="https://img.shields.io/badge/dependencies-0-0ea5e9?style=flat-square">
  <a href="https://hub.docker.com/r/srbon444/nearsend"><img alt="Docker Hub srbon444/nearsend" src="https://img.shields.io/badge/Docker%20Hub-srbon444%2Fnearsend-2496ED?style=flat-square&logo=docker&logoColor=white"></a>
  <a href="LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-075985?style=flat-square"></a>
</p>

<p align="center">
  <a href="http://4.240.59.204:7070/">Live demo</a> ·
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-to-use-it">How to use it</a> ·
  <a href="#hosting">Hosting</a> ·
  <a href="#security">Security</a>
</p>

Share files and whole folders between any devices on your Wi-Fi, straight from the browser.
No app to install on phones, no cloud, no account, no file size limit.

Run one small Node server on any machine in your network. Open its address on your phone, laptop or tablet. Every
open browser shows up as a device. Tap one, pick files or a folder, and they land in the other device's Downloads,
one file after another.

## Link: (http://4.240.59.204:7070/)
Pull the Docker image from Docker Hub:

[![Docker Hub](https://img.shields.io/badge/Docker%20Hub-nearsend-blue?logo=docker)](https://hub.docker.com/r/srbon444/nearsend)

```bash
docker pull srbon444/nearsend
```

![Phone receiving a folder, one file at a time](docs/phone.png)

## Why another LocalSend-style tool?

Browser-only tools like LocalSend Web send data over WebRTC and collect it in the receiving tab's memory. On phones a
large file makes the tab lag and then crash.

NearSend never keeps file data in JavaScript:

- **Sender**: the browser uploads the picked `File` directly. It streams from disk and is never read into memory.
- **Server**: a zero-buffer pipe. Each upload is written straight into the receiver's download response, so the TCP
  backpressure of the slower side paces the faster one. Nothing is stored on the server.
- **Receiver**: every file arrives as a normal browser download. The browser's own download manager writes it to disk
  and shows real progress and time left, because the server sends an exact `Content-Length`.

Measured on the loopback interface (Node 24, one process running both client and server): a 2 GB transfer peaked at
179 MB RSS and a 6 GB one at 180 MB, so memory stays flat whatever the file size. Throughput was 477 to 649 MB/s, so on
a real network the Wi-Fi is the limit, not NearSend.

## Features

- Automatic device list: every device with the page open, with a friendly name ("Swift Walrus") and its OS and browser.
- Send many files at once, or a whole folder (desktop folder picker or drag and drop, subfolders included).
- Files are queued and sent **one at a time**, each saved as its own file. No zip, nothing to extract.
- Both sides see the whole queue: every file with its size, the one in progress with its percent, and the ones already
  saved.
- The receiver has to accept every transfer and sees the sender, the file count, the total size and the first names.
- Live progress, speed and time left on both sides. Either side can cancel at any time.
- Survives a phone switching apps: the page reconnects and picks up the state of its transfers.
- Works in plain `http://` on the LAN, with no certificates needed.
- Light and dark theme, and a mobile bottom-sheet layout.
- No runtime dependencies. The whole web page is about 30 KB.

## Quick start

You need [Node.js](https://nodejs.org) 22.2 or newer on the machine that hosts it.

```bash
git clone https://github.com/Srabon444/nearsend.git
cd nearsend
npm start
```

The terminal prints the addresses to open:

```
NearSend is running. Open one of these on every device on your Wi-Fi:
  http://localhost:7070
  http://192.168.0.108:7070
```

Open `http://<that-ip>:7070` on every device that should share files. The host machine can use it too.

## How to use it

1. Open the address on two or more devices on the same Wi-Fi. They appear under **Nearby devices** within a second.
2. Tap the device you want to send to. A window opens.
3. Pick **Files**, pick a **Folder** (desktop only), or drag and drop files and folders into the window.
4. Press **Send**. The other device gets a request showing who is sending what.
5. The receiver taps **Accept**. The first file starts downloading, and each next file starts as soon as the one
   before it is saved.
6. Keep both tabs open until the transfer finishes. Phones pause background tabs.

| Sending | Arrives as |
|---|---|
| 1 file | the file itself, same name |
| several files | each file on its own, same names, in the order shown in the list |
| a folder | every file inside it on its own, sorted by path. The browser saves them flat into Downloads |

Browsers cannot create folders inside Downloads, so a folder's files land side by side. If two files share a name,
the browser adds a number, for example `photo (1).jpg`.

### "Allow multiple downloads?"

Some browsers ask once before a page may save several files. Tap **Allow**. If a browser blocks the next file
without asking, the transfer shows a **Save next file** button; one tap continues the queue. The server waits up to
5 minutes for that tap before it gives up.

## Hosting

NearSend has to run **inside the network** whose devices it connects, because the bytes flow through it. Any always-on
machine works: a desktop, a Raspberry Pi, a NAS or a home server.

### Node

```bash
PORT=7070 HOST=0.0.0.0 npm start
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `7070` | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind. Use one LAN IP to limit it to one network |

To keep it running in the background, use any process manager, for example `pm2 start server.js --name nearsend`, or a
systemd unit with `ExecStart=/usr/bin/node /opt/nearsend/server.js`.

### Docker

```bash
docker build -t nearsend .
docker run -d --name nearsend --restart unless-stopped -p 7070:7070 nearsend
```

Inside Docker the printed address is the container's internal one. Open the **host machine's** LAN IP instead, or run
with `--network host` on Linux to get the right address printed.

### Firewall

Allow incoming TCP on the port, for example `sudo ufw allow 7070/tcp` on Ubuntu, or allow Node.js through the Windows
Defender Firewall prompt.

### Why not Vercel, Netlify or another cloud host?

Serverless hosts cannot hold a stream open between two different visitors, they cap request bodies at a few MB, and a
cloud server is not inside your Wi-Fi. Running NearSend on one would mean switching to WebRTC with an external database
for signaling. Phones would then have to buffer files in the browser again, which is exactly the crash this project
avoids.

## How it works

```
 Phone (sender)                  NearSend server                  Laptop (receiver)
      |  SSE /api/events  <-------------------------------->  SSE /api/events
      |  POST /api/offer  ------> offer event ------------->  Accept = GET /dl/:id/0
      |  <------------- start 0 --  (download response held open)
      |  POST /up/:id/0 (file body) ==> piped as-is ======>  download 1 saved
      |  <------------- file 0 done --------------------->  GET /dl/:id/1
      |  <------------- start 1 --
      |  POST /up/:id/1 ...           ==> ...           ==>  download 2 saved ...
```

- **Signaling**: Server-Sent Events for server-to-browser messages and `fetch` for browser-to-server. Each tab gets an
  id and a secret, kept in `sessionStorage`, so a reload keeps the same device and a second tab is a second device.
- **Accept is the download**: the Accept button is a real `<a download>` link for the first file, so there is no
  second step for a mobile browser to block. Each next file is requested when the one before it is done.
- **One file per request**: the receiver opens the download for file *n*, the server tells the sender, and the sender
  uploads exactly that file. The server refuses any other index, so files always arrive in order and never overlap.
- **Paced downloads**: Chromium silently drops script-started downloads beyond about 10 per second, so the page keeps
  at least 150 ms between two downloads. Tiny files go at roughly 6 per second, big files at full network speed.
- **Safety nets**: no request timeout for long uploads, a 60 s stall watchdog while bytes should be flowing, 5 minutes
  of patience while a receiver is busy or has to tap to continue, offers that expire after 60 s, a file that turns out
  larger or smaller than declared cancels the transfer instead of producing a corrupt download, and a
  receiver that drops in the middle of a file stops the sender at once.

## Tech stack

| Part | Choice |
|---|---|
| Server | Node.js 24, `node:http`, `node:events`, no npm dependencies |
| Realtime | Server-Sent Events (`EventSource`) |
| Transfer | HTTP streaming upload, piped into an HTTP download, one request pair per file |
| Front end | Plain HTML, CSS and JavaScript, `<dialog>`, `<template>`, no framework and no build step |
| Tests | `node:test` for the HTTP API, Playwright for the browser flows (desktop and Android emulation) |
| Packaging | Docker (`node:24-alpine`) |

## Browser notes

| | Notes |
|---|---|
| Chrome, Edge (desktop, Android) | Everything works. May ask once to allow multiple downloads. Folder picking is desktop only |
| Firefox | Everything works |
| Safari (macOS, iOS) | Downloads go to the Files app on iOS. Keep Safari in the foreground while sending |
| Any phone | Folder picking is not offered by mobile browsers, so pick several files instead |

A transfer holds up to 10,000 files. Thousands of tiny files take one request pair each, so expect about 2.5 minutes
per 1,000 files; large files are limited only by the network.

## Security

- Meant for trusted home or office networks. Anyone who can reach the port can see the device names and send you a
  request, but nothing is ever saved without the receiver pressing Accept.
- Every action is checked on the server: a per-tab secret for each action, a random per-transfer key for the downloads,
  and uploads accepted only from the device that made the offer, in order, with the declared size.
- File names are cleaned on the server (no `..`, no absolute paths, no control or bidi characters) and sent with an
  RFC 5987 `Content-Disposition`, so a name cannot trick the browser. Names are shown with `textContent` only, under a
  strict Content Security Policy.
- Traffic is plain HTTP inside your LAN. Do not expose the port to the internet.

## Development

```bash
npm test
```

The suite drives full transfers through the HTTP API: a single file, a folder sent as separate files in order,
decline, cancel mid-stream, size mismatch, wrong secret, wrong or repeated file index, a replaced download request,
a sender that loses its event stream, a transfer that finished while the receiver was offline, aborted probe
downloads, Unicode file names, and hostile names and bodies.

## License

MIT
