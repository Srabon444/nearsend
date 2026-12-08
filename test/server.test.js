import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createApp, cleanPath, contentDisposition } from '../server.js'

let app
let base

before(async () => {
  app = createApp({ leaveGrace: 300 })
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${app.server.address().port}`
})

after(() => {
  app.server.closeAllConnections()
  app.server.close()
})

async function device(creds) {
  const ac = new AbortController()
  const query = creds ? `?id=${creds.id}&secret=${creds.secret}` : ''
  const res = await fetch(`${base}/api/events${query}`, { signal: ac.signal })
  const seen = []
  const waiters = []
  ;(async () => {
    const decoder = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const name = block.match(/^event: (.*)$/m)?.[1]
          const data = block.match(/^data: (.*)$/m)?.[1]
          if (!name) continue
          const ev = { name, data: JSON.parse(data) }
          seen.push(ev)
          for (const w of [...waiters]) if (w.match(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev.data) }
        }
      }
    } catch {}
  })()
  const next = (name, pred = () => true) => {
    const match = (ev) => ev.name === name && pred(ev.data)
    const hit = seen.find(match)
    if (hit) { seen.splice(seen.indexOf(hit), 1); return Promise.resolve(hit.data) }
    return new Promise((resolve, reject) => {
      waiters.push({ match: (ev) => { if (match(ev)) { seen.splice(seen.indexOf(ev), 1); return true } return false }, resolve })
      setTimeout(() => reject(new Error(`timeout waiting for ${name}`)), 5000)
    })
  }
  const hello = await next('hello')
  return { ...hello, next, close: () => ac.abort() }
}

const post = (path, body) => fetch(base + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

const upload = (who, tid, idx, data) => fetch(`${base}/up/${tid}/${idx}`, {
  method: 'POST', headers: { 'X-Id': who.id, 'X-Secret': who.secret }, body: data,
})

const dlUrl = (o, i = 0) => `${base}/dl/${o.tid}/${i}?k=${o.key}`

const sha = (b) => createHash('sha256').update(b).digest('hex')

test('two devices discover each other and a single file arrives byte-exact', async () => {
  const a = await device()
  const b = await device()
  const peersOfA = await a.next('peers', (list) => list.some((p) => p.id === b.id))
  assert.ok(peersOfA.find((p) => p.id === b.id).name)
  const data = randomBytes(3 * 1024 * 1024 + 7)
  const offer = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'clip.mp4', size: data.length }] })).json()
  const incoming = await b.next('offer')
  assert.equal(incoming.tid, offer.tid)
  assert.equal(incoming.count, 1)
  const dl = await fetch(dlUrl(incoming))
  assert.equal(dl.headers.get('content-length'), String(data.length))
  assert.match(dl.headers.get('content-disposition'), /filename="clip.mp4"/)
  const start = await a.next('start')
  assert.equal(start.next, 0)
  const [body, up] = await Promise.all([dl.arrayBuffer(), upload(a, offer.tid, 0, data)])
  assert.equal(up.status, 204)
  assert.equal(sha(Buffer.from(body)), sha(data))
  assert.deepEqual(await b.next('ended'), { tid: offer.tid, ok: true, reason: '' })
  a.close(); b.close()
})

test('a folder arrives as separate files, one finished before the next starts', async () => {
  const a = await device()
  const b = await device()
  const files = [
    { path: 'trip/day1/a.jpg', data: randomBytes(200_000) },
    { path: 'trip/day2/b.jpg', data: randomBytes(1) },
    { path: 'trip/notes.txt', data: Buffer.from('hello') },
  ]
  const offer = await (await post('/api/offer', {
    id: a.id, secret: a.secret, to: b.id, files: files.map((f) => ({ path: f.path, size: f.data.length })),
  })).json()
  const incoming = await b.next('offer')
  assert.deepEqual(incoming.files.map((f) => f.path), files.map((f) => f.path))
  assert.equal((await fetch(dlUrl(incoming, 1))).status, 409)
  for (const [i, f] of files.entries()) {
    const dl = await fetch(dlUrl(incoming, i))
    assert.equal(dl.headers.get('content-length'), String(f.data.length))
    assert.match(dl.headers.get('content-disposition'), new RegExp(`filename="${f.path.split('/').pop()}"`))
    assert.equal((await a.next('start', (s) => s.tid === offer.tid)).next, i)
    assert.equal((await b.next('start', (s) => s.tid === offer.tid)).next, i)
    const [body, up] = await Promise.all([dl.arrayBuffer(), upload(a, offer.tid, i, f.data)])
    assert.equal(up.status, 204)
    assert.equal(sha(Buffer.from(body)), sha(f.data))
    assert.deepEqual(await b.next('file', (e) => e.tid === offer.tid), { tid: offer.tid, idx: i })
  }
  assert.equal((await fetch(dlUrl(incoming, 0))).status, 404)
  assert.deepEqual(await a.next('ended', (e) => e.tid === offer.tid), { tid: offer.tid, ok: true, reason: '' })
  a.close(); b.close()
})

test('decline tells the sender, cancel mid-stream ends both sides', async () => {
  const a = await device()
  const b = await device()
  const files = [{ path: 'x.bin', size: 10 }]
  const first = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files })).json()
  await b.next('offer')
  assert.equal((await post('/api/decline', { id: b.id, secret: b.secret, tid: first.tid })).status, 200)
  const declined = await a.next('ended', (e) => e.tid === first.tid)
  assert.equal(declined.ok, false)
  assert.match(declined.reason, /declined/)

  const big = randomBytes(8 * 1024 * 1024)
  const second = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'big.bin', size: big.length }] })).json()
  const incoming = await b.next('offer', (o) => o.tid === second.tid)
  const dl = await fetch(dlUrl(incoming))
  await a.next('start', (s) => s.tid === second.tid)
  const reader = dl.body.getReader()
  const stream = new ReadableStream({
    start(c) { c.enqueue(big.subarray(0, 1024 * 1024)) },
  })
  const up = fetch(`${base}/up/${second.tid}/0`, {
    method: 'POST', headers: { 'X-Id': a.id, 'X-Secret': a.secret }, body: stream, duplex: 'half',
  }).catch(() => null)
  await reader.read()
  assert.equal((await post('/api/cancel', { id: b.id, secret: b.secret, tid: second.tid })).status, 200)
  const endedA = await a.next('ended', (e) => e.tid === second.tid)
  assert.equal(endedA.ok, false)
  await assert.rejects(async () => { for (;;) { const r = await reader.read(); if (r.done) throw new Error('ended cleanly, expected abort') } })
  await up
  assert.equal(app.transfers.has(second.tid), false)
  a.close(); b.close()
})

test('wrong size, wrong secret, wrong order and a late second download are all refused', async () => {
  const a = await device()
  const b = await device()
  assert.equal((await post('/api/offer', { id: a.id, secret: 'nope', to: b.id, files: [{ path: 'x', size: 1 }] })).status, 403)
  assert.equal((await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'x', size: -1 }] })).status, 400)
  assert.equal((await post('/api/offer', { id: a.id, secret: a.secret, to: a.id, files: [{ path: 'x', size: 1 }] })).status, 400)
  assert.equal((await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [] })).status, 400)

  const offer = await (await post('/api/offer', {
    id: a.id, secret: a.secret, to: b.id, files: [{ path: 'one', size: 4 }, { path: 'two', size: 4 }],
  })).json()
  const incoming = await b.next('offer', (o) => o.tid === offer.tid)
  assert.equal((await upload(a, offer.tid, 0, Buffer.from('1234'))).status, 409)
  const first = await fetch(dlUrl(incoming))
  const replacement = await fetch(dlUrl(incoming))
  assert.equal(replacement.status, 200)
  await assert.rejects(first.arrayBuffer())
  assert.equal((await upload(b, offer.tid, 0, Buffer.from('1234'))).status, 404)
  assert.equal((await upload(a, offer.tid, 1, Buffer.from('1234'))).status, 409)
  assert.equal((await upload(a, offer.tid, 0, Buffer.from('1234'))).status, 204)
  assert.equal(Buffer.from(await replacement.arrayBuffer()).toString(), '1234')
  assert.equal((await fetch(dlUrl(incoming, 0))).status, 410)
  const second = await fetch(dlUrl(incoming, 1))
  const bodyP = second.arrayBuffer().catch((e) => e)
  assert.equal((await upload(a, offer.tid, 1, Buffer.from('123456'))).status, 400)
  const ended = await b.next('ended', (e) => e.tid === offer.tid)
  assert.equal(ended.ok, false)
  assert.ok((await bodyP) instanceof Error)
  a.close(); b.close()
})

test('unicode filenames are safe in headers and paths are cleaned', async () => {
  assert.equal(cleanPath('../../etc/passwd'), 'etc/passwd')
  assert.equal(cleanPath('C:\\Users\\me\\..\\a.txt'), 'C_/Users/me/a.txt')
  assert.equal(cleanPath('/abs/./x'), 'abs/x')
  assert.equal(cleanPath('..'), 'file')
  assert.equal(contentDisposition('日本 "q".txt'), `attachment; filename="__ _q_.txt"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%20%22q%22.txt`)

  const a = await device()
  const b = await device()
  const offer = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: '日本語.txt', size: 2 }] })).json()
  const incoming = await b.next('offer', (o) => o.tid === offer.tid)
  const dl = await fetch(dlUrl(incoming))
  assert.equal(dl.status, 200)
  await upload(a, offer.tid, 0, Buffer.from('ok'))
  assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'ok')
  a.close(); b.close()
})

test('static files are a fixed set; anything else is 404', async () => {
  assert.equal((await fetch(`${base}/`)).status, 200)
  assert.match((await fetch(`${base}/`)).headers.get('content-security-policy'), /default-src 'self'/)
  assert.equal((await fetch(`${base}/app.js`)).status, 200)
  assert.equal((await fetch(`${base}/../server.js`)).status, 404)
  assert.equal((await fetch(`${base}/%2e%2e/server.js`)).status, 404)
  assert.equal((await fetch(`${base}/server.js`)).status, 404)
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('a sender that loses its event stream mid-transfer can still finish', async () => {
  const a = await device()
  const b = await device()
  const offer = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'd/1', size: 3 }, { path: 'd/2', size: 3 }] })).json()
  const incoming = await b.next('offer', (o) => o.tid === offer.tid)
  const dl = await fetch(dlUrl(incoming))
  await a.next('start', (s) => s.tid === offer.tid)
  const bodyP = dl.arrayBuffer()
  assert.equal((await upload(a, offer.tid, 0, Buffer.from('one'))).status, 204)
  assert.equal(Buffer.from(await bodyP).toString(), 'one')
  a.close()
  await sleep(800)
  const dl2 = await fetch(dlUrl(incoming, 1))
  assert.equal(dl2.status, 200)
  assert.equal((await upload(a, offer.tid, 1, Buffer.from('two'))).status, 204)
  assert.equal(Buffer.from(await dl2.arrayBuffer()).toString(), 'two')
  b.close()
})

test('a transfer that finished while the receiver was offline is reported as done on reconnect', async () => {
  const a = await device()
  const b = await device()
  const offer = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'x', size: 2 }] })).json()
  const incoming = await b.next('offer', (o) => o.tid === offer.tid)
  b.close()
  const dl = await fetch(dlUrl(incoming))
  await a.next('start', (s) => s.tid === offer.tid)
  await upload(a, offer.tid, 0, Buffer.from('ok'))
  await dl.arrayBuffer()
  const again = await device(b)
  assert.equal(again.id, b.id)
  const state = await again.next('state')
  assert.deepEqual(state.find((v) => v.tid === offer.tid), { tid: offer.tid, ended: true, ok: true, reason: '' })
  a.close(); again.close()
})

test('a probe download that aborts before any byte does not kill the transfer; HEAD only answers headers', async () => {
  const a = await device()
  const b = await device()
  const offer = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'p.bin', size: 4 }] })).json()
  const incoming = await b.next('offer', (o) => o.tid === offer.tid)
  const head = await fetch(dlUrl(incoming), { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), '4')
  const ac = new AbortController()
  await fetch(dlUrl(incoming), { signal: ac.signal })
  ac.abort()
  await sleep(100)
  const dl = await fetch(dlUrl(incoming))
  assert.equal(dl.status, 200)
  assert.equal((await upload(a, offer.tid, 0, Buffer.from('abcd'))).status, 204)
  assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'abcd')
  a.close(); b.close()
})

test('hostile names and bodies are cleaned or refused, never a 500', async () => {
  assert.equal(cleanPath('bad\ud83d.txt'), 'bad\ufffd.txt')
  assert.equal(cleanPath('evil\u202efdp.exe'), 'evilfdp.exe')
  assert.equal((await post('/api/offer', null)).status, 400)
  assert.equal((await post('/api/cancel', [])).status, 400)
  const a = await device()
  const b = await device()
  const offer = await (await post('/api/offer', { id: a.id, secret: a.secret, to: b.id, files: [{ path: 'bad\ud83d.txt', size: 1 }] })).json()
  const incoming = await b.next('offer', (o) => o.tid === offer.tid)
  const dl = await fetch(dlUrl(incoming))
  assert.equal(dl.status, 200)
  await upload(a, offer.tid, 0, Buffer.from('z'))
  assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'z')
  a.close(); b.close()
})
