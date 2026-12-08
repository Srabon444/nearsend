#!/usr/bin/env node
import http from 'node:http'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const MAX_FILES = 10000
const MAX_JSON = 8 * 1024 * 1024
const MAX_PEERS = 200
const MAX_PENDING_PER_RECEIVER = 10
const OFFER_TTL = 60_000
const STALL_TTL = 60_000
const RECEIVER_PAUSE_TTL = 300_000
const RECENT_TTL = 120_000
const LEAVE_GRACE = 5_000
const PROGRESS_EVERY = 400

const ADJECTIVES = ['Brave', 'Calm', 'Clever', 'Cosmic', 'Crisp', 'Daring', 'Eager', 'Fancy', 'Gentle', 'Happy', 'Jolly',
  'Lucky', 'Mellow', 'Nimble', 'Proud', 'Quick', 'Quiet', 'Rapid', 'Shiny', 'Sunny', 'Swift', 'Witty', 'Zesty', 'Bold']
const ANIMALS = ['Otter', 'Falcon', 'Panda', 'Koala', 'Lynx', 'Heron', 'Gecko', 'Bison', 'Moose', 'Raven', 'Tiger',
  'Walrus', 'Dolphin', 'Badger', 'Beaver', 'Coyote', 'Ferret', 'Llama', 'Puffin', 'Turtle', 'Weasel', 'Yak', 'Fox']

const dir = fileURLToPath(new URL('./public/', import.meta.url))
const CSP = "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const STATIC = Object.fromEntries([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ['/icon.svg', 'icon.svg', 'image/svg+xml'],
].map(([route, file, type]) => [route, { body: readFileSync(dir + file), type }]))

const id = (bytes = 9) => randomBytes(bytes).toString('base64url')
const digest = (s) => createHash('sha256').update(String(s)).digest()
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(digest(a), digest(b))
const pick = (list) => list[Math.floor(Math.random() * list.length)]

export function lanUrls(port) {
  return Object.values(networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${port}`)
}

export function deviceLabel(ua = '') {
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'Device'
  const browser = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung' : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /OPR\//.test(ua) ? 'Opera' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser'
  return `${os} · ${browser}`
}

export function cleanPath(raw) {
  const parts = String(raw).toWellFormed().replace(/\\/g, '/').split('/')
    .map((p) => p.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/[\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').trim())
    .filter((p) => p && p !== '.' && p !== '..')
    .map((p) => Buffer.byteLength(p) > 200 ? Buffer.from(p).subarray(0, 200).toString().replace(/\uFFFD+$/, '') : p)
  return parts.join('/') || 'file'
}

export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  const utf = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf}`
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export function createApp({ log = () => {}, leaveGrace = LEAVE_GRACE } = {}) {
  const peers = new Map()
  const transfers = new Map()
  const recent = new Map()

  const publicPeer = (p) => ({ id: p.id, name: p.name, device: p.device })
  const live = () => [...peers.values()].filter((p) => p.stream)

  function send(peer, event, data) {
    if (peer?.stream && !peer.stream.writableEnded) peer.stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  function broadcastPeers() {
    const list = live().map(publicPeer)
    for (const p of live()) send(p, 'peers', list.filter((x) => x.id !== p.id))
  }

  function auth(peerId, secret) {
    const peer = peers.get(peerId)
    if (!peer || !sameSecret(secret, peer.secret)) throw new HttpError(403, 'Unknown device, reload the page')
    return peer
  }

  function transferView(t, forPeer) {
    const sender = peers.get(t.from)
    return {
      tid: t.id,
      direction: t.from === forPeer ? 'out' : 'in',
      state: t.state,
      peer: publicPeer(peers.get(t.from === forPeer ? t.to : t.from) ?? { id: '', name: 'Gone', device: '' }),
      count: t.files.length,
      total: t.total,
      files: t.files,
      sent: t.sent,
      next: t.nextIdx,
      ready: Boolean(t.dl) && !t.upload,
      key: t.to === forPeer ? t.key : undefined,
      from: sender ? publicPeer(sender) : undefined,
    }
  }

  function end(t, ok, reason = '') {
    if (t.ended) return
    t.ended = true
    transfers.delete(t.id)
    recent.set(t.id, { tid: t.id, from: t.from, to: t.to, ended: true, ok, reason, at: Date.now() })
    t.abort.abort()
    if (!ok) {
      t.dl?.destroy()
      t.upload?.destroy()
    }
    for (const pid of [t.from, t.to]) send(peers.get(pid), 'ended', { tid: t.id, ok, reason })
    log(`transfer ${t.id} ${ok ? 'done' : `failed: ${reason}`}`)
  }

  function progress(t, force) {
    const now = Date.now()
    t.lastActivity = now
    if (!force && now - t.lastProgress < PROGRESS_EVERY) return
    t.lastProgress = now
    const data = { tid: t.id, sent: t.sent, total: t.total, idx: t.nextIdx, fileSent: t.fileSent }
    for (const pid of [t.from, t.to]) send(peers.get(pid), 'progress', data)
  }

  function events(req, res, url) {
    let peer = peers.get(url.searchParams.get('id'))
    if (peer && !sameSecret(url.searchParams.get('secret'), peer.secret)) peer = undefined
    if (!peer) {
      if (peers.size >= MAX_PEERS) throw new HttpError(503, 'Too many devices')
      const taken = new Set([...peers.values()].map((p) => p.name))
      let name = `${pick(ADJECTIVES)} ${pick(ANIMALS)}`
      for (let i = 0; taken.has(name) && i < 50; i++) name = `${pick(ADJECTIVES)} ${pick(ANIMALS)}`
      peer = { id: id(), secret: id(18), name }
      peers.set(peer.id, peer)
    }
    peer.device = deviceLabel(req.headers['user-agent'])
    clearTimeout(peer.leaveTimer)
    if (peer.stream) {
      send(peer, 'kicked', {})
      peer.stream.end()
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    })
    req.socket.setKeepAlive(true, 10_000)
    req.socket.setNoDelay(true)
    peer.stream = res
    res.write('retry: 2000\n\n')
    send(peer, 'hello', { ...publicPeer(peer), secret: peer.secret, urls: lanUrls(req.socket.localPort) })
    const mine = (t) => t.from === peer.id || t.to === peer.id
    send(peer, 'state', [
      ...[...transfers.values()].filter(mine).map((t) => transferView(t, peer.id)),
      ...[...recent.values()].filter(mine).map(({ tid, ended, ok, reason }) => ({ tid, ended, ok, reason })),
    ])
    broadcastPeers()
    const beat = setInterval(() => send(peer, 'ping', Date.now()), 15_000)
    res.on('close', () => {
      clearInterval(beat)
      if (peer.stream !== res) return
      peer.stream = null
      const leave = () => {
        if (peer.stream) return
        const busy = [...transfers.values()].some((t) => t.state === 'streaming' && (t.from === peer.id || t.to === peer.id))
        if (busy) {
          peer.leaveTimer = setTimeout(leave, leaveGrace)
          return
        }
        peers.delete(peer.id)
        for (const t of transfers.values()) {
          if ((t.from === peer.id || t.to === peer.id) && t.state === 'offered') end(t, false, `${peer.name} left`)
        }
        broadcastPeers()
      }
      peer.leaveTimer = setTimeout(leave, leaveGrace)
      broadcastPeers()
    })
  }

  async function readJson(req) {
    let size = 0
    const chunks = []
    for await (const c of req) {
      size += c.length
      if (size > MAX_JSON) throw new HttpError(413, 'Request too large')
      chunks.push(c)
    }
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(400, 'Bad JSON') }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected a JSON object')
    return body
  }

  function offer(body) {
    const from = auth(body.id, body.secret)
    const to = peers.get(body.to)
    if (!to || !to.stream) throw new HttpError(404, 'That device is no longer online')
    if (to.id === from.id) throw new HttpError(400, 'Cannot send to yourself')
    const raw = body.files
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_FILES) {
      throw new HttpError(400, `Pick between 1 and ${MAX_FILES} files`)
    }
    for (const f of raw) {
      if (!f || typeof f.path !== 'string' || !f.path || f.path.length > 4096) throw new HttpError(400, 'Bad file name')
      if (!Number.isSafeInteger(f.size) || f.size < 0) throw new HttpError(400, 'Bad file size')
    }
    const pending = [...transfers.values()].filter((t) => t.to === to.id && t.state === 'offered').length
    if (pending >= MAX_PENDING_PER_RECEIVER) throw new HttpError(429, `${to.name} has too many pending requests`)
    const files = raw.map((f) => ({ path: cleanPath(f.path), size: f.size }))
    const total = files.reduce((n, f) => n + f.size, 0)
    if (!Number.isSafeInteger(total)) throw new HttpError(400, 'Total size too large')
    const t = {
      id: id(16), key: id(16), from: from.id, to: to.id, files, total,
      state: 'offered', nextIdx: 0, sent: 0, written: 0, fileSent: 0,
      created: Date.now(), lastActivity: Date.now(), lastProgress: 0,
      abort: new AbortController(), dl: null, upload: null, ended: false,
    }
    transfers.set(t.id, t)
    send(to, 'offer', transferView(t, to.id))
    log(`offer ${t.id}: ${from.name} -> ${to.name}, ${files.length} file(s), ${total} bytes`)
    return { tid: t.id, ...transferView(t, from.id) }
  }

  function byParticipant(body) {
    const peer = auth(body.id, body.secret)
    const t = transfers.get(body.tid)
    if (!t || (t.from !== peer.id && t.to !== peer.id)) throw new HttpError(404, 'Transfer not found')
    return { peer, t }
  }

  function decline(body) {
    const { peer, t } = byParticipant(body)
    if (t.to !== peer.id) throw new HttpError(403, 'Only the receiver can decline')
    end(t, false, `${peer.name} declined`)
    return { ok: true }
  }

  function cancel(body) {
    const { peer, t } = byParticipant(body)
    end(t, false, `${peer.name} cancelled`)
    return { ok: true }
  }

  function download(req, res, tid, idx, key) {
    const t = transfers.get(tid)
    if (!t || !sameSecret(key, t.key)) throw new HttpError(404, 'This transfer has ended or the link is wrong')
    if (idx < t.nextIdx) throw new HttpError(410, 'This file was already received')
    if (idx > t.nextIdx) throw new HttpError(409, `Waiting for file #${t.nextIdx + 1} first`)
    const file = t.files[idx]
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': file.size,
      'Content-Disposition': contentDisposition(file.path.split('/').pop()),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }
    if (req.method === 'HEAD') return res.writeHead(200, headers).end()
    if (t.written > 0) throw new HttpError(409, 'Download already in progress')
    if (t.dl) {
      const old = t.dl
      t.dl = null
      old.destroy()
    }
    t.dl = res
    res.writeHead(200, headers)
    res.strictContentLength = true
    res.flushHeaders()
    req.socket.setKeepAlive(true, 10_000)
    res.on('close', () => {
      if (t.dl !== res || t.ended || res.writableFinished) return
      if (t.written === 0) t.dl = null
      else end(t, false, 'Receiver stopped the download')
    })
    if (t.state === 'offered') log(`transfer ${t.id} accepted`)
    t.state = 'streaming'
    t.lastActivity = Date.now()
    for (const pid of [t.from, t.to]) send(peers.get(pid), 'start', { tid: t.id, next: idx })
  }

  async function write(t, chunk) {
    if (!t.dl) throw new Error('Receiver went away')
    t.written += chunk.length
    if (t.dl.write(chunk)) return
    t.receiverBusy = true
    try { await once(t.dl, 'drain', { signal: t.abort.signal }) } finally { t.receiverBusy = false }
  }

  async function upload(req, res, tid, idx) {
    const peer = auth(req.headers['x-id'], req.headers['x-secret'])
    const t = transfers.get(tid)
    if (!t || t.from !== peer.id) throw new HttpError(404, 'Transfer not found')
    if (t.state !== 'streaming' || !t.dl) throw new HttpError(409, 'Receiver has not accepted yet')
    if (t.upload || idx !== t.nextIdx) throw new HttpError(409, `Expected file #${t.nextIdx}`)
    const file = t.files[idx]
    const declared = req.headers['content-length']
    if (declared !== undefined && Number(declared) !== file.size) {
      end(t, false, `${file.path} changed size since it was picked`)
      throw new HttpError(400, 'File size changed')
    }
    t.upload = req
    t.fileSent = 0
    req.socket.setKeepAlive(true, 10_000)
    let got = 0
    try {
      for await (const chunk of req) {
        got += chunk.length
        if (got > file.size) throw new Error(`${file.path} is bigger than declared`)
        t.sent += chunk.length
        t.fileSent = got
        await write(t, chunk)
        progress(t)
      }
      if (got !== file.size) throw new Error(`${file.path} ended early (${got} of ${file.size} bytes)`)
    } catch (err) {
      if (!t.ended) end(t, false, req.destroyed && got < file.size ? 'Sender stopped' : err.message)
      throw new HttpError(409, t.ended ? 'Transfer ended' : err.message)
    } finally {
      t.upload = null
    }
    t.dl.end()
    t.dl = null
    t.written = 0
    t.fileSent = 0
    t.nextIdx++
    t.lastActivity = Date.now()
    for (const pid of [t.from, t.to]) send(peers.get(pid), 'file', { tid: t.id, idx })
    progress(t, true)
    if (t.nextIdx === t.files.length) end(t, true)
    res.writeHead(204).end()
  }

  function sweep() {
    const now = Date.now()
    for (const t of transfers.values()) {
      if (t.state === 'offered' && now - t.created > OFFER_TTL) end(t, false, 'Request expired')
      else if (t.state === 'streaming' && now - t.lastActivity > (t.receiverBusy || !t.dl ? RECEIVER_PAUSE_TTL : STALL_TTL)) {
        end(t, false, 'Transfer stalled')
      }
    }
    for (const [tid, r] of recent) if (now - r.at > RECENT_TTL) recent.delete(tid)
  }
  const sweeper = setInterval(sweep, 5_000)
  sweeper.unref()

  const routes = { '/api/offer': offer, '/api/decline': decline, '/api/cancel': cancel }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x')
    const path = url.pathname
    if (req.method === 'GET' && STATIC[path]) {
      const s = STATIC[path]
      res.writeHead(200, {
        'Content-Type': s.type,
        'Content-Length': s.body.length,
        'Cache-Control': path === '/' ? 'no-cache' : 'public, max-age=300',
        'Content-Security-Policy': CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      return res.end(s.body)
    }
    if (req.method === 'GET' && path === '/api/events') return events(req, res, url)
    const dl = path.match(/^\/dl\/([\w-]{1,64})\/(\d{1,6})$/)
    if ((req.method === 'GET' || req.method === 'HEAD') && dl) return download(req, res, dl[1], Number(dl[2]), url.searchParams.get('k'))
    const up = path.match(/^\/up\/([\w-]{1,64})\/(\d{1,6})$/)
    if (req.method === 'POST' && up) return upload(req, res, up[1], Number(up[2]))
    if (req.method === 'POST' && routes[path]) return json(res, 200, routes[path](await readJson(req)))
    throw new HttpError(404, 'Not found')
  }

  function json(res, status, body) {
    const data = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(data)
  }

  const server = http.createServer({ requestTimeout: 0, headersTimeout: 15_000, keepAliveTimeout: 65_000 }, (req, res) => {
    handle(req, res).catch((err) => {
      if (!(err instanceof HttpError)) log(`error: ${err.stack || err}`)
      if (res.headersSent) return res.destroy()
      if (!req.readableEnded) {
        res.setHeader('Connection', 'close')
        res.on('finish', () => req.destroy())
      }
      json(res, err.status || 500, { error: err instanceof HttpError ? err.message : 'Server error' })
    })
  })
  server.on('close', () => clearInterval(sweeper))
  return { server, peers, transfers }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on('uncaughtException', (err) => console.error('uncaught:', err))
  const port = Number(process.env.PORT) || 7070
  const host = process.env.HOST || '0.0.0.0'
  const { server } = createApp({ log: (m) => console.log(new Date().toISOString().slice(11, 19), m) })
  server.listen(port, host, () => {
    console.log(`NearSend is running. Open one of these on every device on your Wi-Fi:`)
    for (const u of [`http://localhost:${port}`, ...lanUrls(port)]) console.log(`  ${u}`)
  })
}
