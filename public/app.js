'use strict'

const $ = (sel) => document.querySelector(sel)
const STORE_KEY = 'nearsend:identity'
const SHOW_NAMES = 5
const NEXT_FILE_PATIENCE = 4000
const DOWNLOAD_GAP = 150

const ui = {
  status: $('#status'),
  meName: $('#me-name'),
  meDevice: $('#me-device'),
  peers: $('#peers'),
  empty: $('#empty'),
  urls: $('#urls'),
  transfersBox: $('#transfers-box'),
  transfers: $('#transfers'),
  peerTpl: $('#peer-tpl'),
  transferTpl: $('#transfer-tpl'),
  sendDialog: $('#send-dialog'),
  sendTo: $('#send-to'),
  drop: $('#drop'),
  pickFiles: $('#pick-files'),
  pickFolder: $('#pick-folder'),
  folderLabel: $('#folder-label'),
  selection: $('#selection'),
  selSummary: $('#sel-summary'),
  selNames: $('#sel-names'),
  selClear: $('#sel-clear'),
  sendGo: $('#send-go'),
  sendClose: $('#send-close'),
  inDialog: $('#in-dialog'),
  inFrom: $('#in-from'),
  inSummary: $('#in-summary'),
  inNames: $('#in-names'),
  inAccept: $('#in-accept'),
  inDecline: $('#in-decline'),
}

let me = readIdentity()
let source = null
let retryDelay = 1000
let retryTimer = 0
let lastEventAt = 0
let target = null
let picked = []
const peers = new Map()
const transfers = new Map()
const offerQueue = []
let shownOffer = null
let paintQueued = false
let lastDownloadAt = 0

function readIdentity() {
  try { return JSON.parse(sessionStorage.getItem(STORE_KEY)) || {} } catch { return {} }
}

function writeIdentity(value) {
  try {
    if (value) sessionStorage.setItem(STORE_KEY, JSON.stringify(value))
    else sessionStorage.removeItem(STORE_KEY)
  } catch {}
}

function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${units[i]}`
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  if (seconds < 60) return `${Math.ceil(seconds)}s`
  const m = Math.floor(seconds / 60)
  return m < 60 ? `${m}m ${Math.round(seconds % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

const baseName = (path) => path.split('/').pop()

function listItem(text) {
  const li = document.createElement('li')
  li.textContent = text
  return li
}

function setStatus(text, bad = false) {
  ui.status.textContent = text
  ui.status.classList.toggle('bad', bad)
}

function isMobile(device) {
  return /Android|iOS/.test(device)
}

async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: me.id, secret: me.secret, ...body }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`)
  return data
}

function connect() {
  clearTimeout(retryTimer)
  source?.close()
  const query = me.id ? `?id=${encodeURIComponent(me.id)}&secret=${encodeURIComponent(me.secret)}` : ''
  const es = new EventSource(`/api/events${query}`)
  source = es
  lastEventAt = Date.now()
  const on = (name, fn) => es.addEventListener(name, (e) => {
    if (source !== es) return
    lastEventAt = Date.now()
    fn(JSON.parse(e.data))
  })
  on('ping', () => {})
  on('hello', (data) => {
    me = { id: data.id, secret: data.secret }
    writeIdentity(me)
    retryDelay = 1000
    ui.meName.textContent = data.name
    ui.meDevice.textContent = data.device
    renderUrls(data.urls)
    setStatus('Online. Tap a device to send files.')
  })
  on('peers', renderPeers)
  on('state', reconcile)
  on('offer', (view) => { upsertTransfer(view); queueOffer(view) })
  on('start', onStart)
  on('file', onFileDone)
  on('progress', onProgress)
  on('ended', ({ tid, ok, reason }) => finish(tid, ok, reason))
  on('kicked', () => {
    me = {}
    writeIdentity(null)
    connect()
  })
  es.onerror = () => {
    if (source !== es) return
    es.close()
    source = null
    setStatus('Connection lost. Reconnecting…', true)
    retryTimer = setTimeout(connect, retryDelay)
    retryDelay = Math.min(retryDelay * 2, 10000)
  }
}

function renderUrls(serverUrls) {
  const urls = [...new Set([location.origin, ...serverUrls])].filter((u) => !/\/\/(localhost|127\.)/.test(u))
  ui.urls.replaceChildren(...urls.map(listItem))
}

function renderPeers(list) {
  const ids = new Set(list.map((p) => p.id))
  for (const [id, entry] of peers) {
    if (!ids.has(id)) { entry.el.remove(); peers.delete(id) }
  }
  for (const p of list) {
    let entry = peers.get(p.id)
    if (!entry) {
      const el = ui.peerTpl.content.firstElementChild.cloneNode(true)
      el.querySelector('button').addEventListener('click', () => openSend(p.id))
      ui.peers.append(el)
      entry = { el, name: '', device: '' }
      peers.set(p.id, entry)
    }
    if (entry.name !== p.name) {
      entry.name = p.name
      entry.el.querySelector('.peer-name').textContent = p.name
    }
    if (entry.device !== p.device) {
      entry.device = p.device
      entry.el.querySelector('.peer-device').textContent = p.device
      entry.el.querySelector('use').setAttribute('href', isMobile(p.device) ? '#i-phone' : '#i-laptop')
    }
  }
  ui.empty.hidden = list.length > 0
  if (target && !peers.has(target)) ui.sendTo.textContent = 'a device that left'
  updateSendButton()
}

function openSend(peerId) {
  target = peerId
  ui.sendTo.textContent = peers.get(peerId)?.name ?? ''
  picked = []
  renderSelection()
  if (!ui.sendDialog.open) ui.sendDialog.showModal()
}

function addPicked(items) {
  picked = picked.concat(items).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
  renderSelection()
}

function renderSelection() {
  ui.selection.hidden = picked.length === 0
  const total = picked.reduce((n, x) => n + x.file.size, 0)
  ui.selSummary.textContent = `${picked.length} file${picked.length === 1 ? '' : 's'} · ${formatBytes(total)}`
  const items = picked.slice(0, SHOW_NAMES).map((x) => listItem(x.path))
  if (picked.length > SHOW_NAMES) items.push(listItem(`+ ${picked.length - SHOW_NAMES} more`))
  ui.selNames.replaceChildren(...items)
  updateSendButton()
}

function updateSendButton() {
  ui.sendGo.disabled = picked.length === 0 || !peers.has(target)
}

function fileEntry(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject))
}

function readBatch(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject))
}

async function walkEntry(entry, out) {
  if (entry.isFile) {
    out.push({ file: await fileEntry(entry), path: entry.fullPath.replace(/^\/+/, '') })
    return
  }
  if (!entry.isDirectory) return
  const reader = entry.createReader()
  for (let batch = await readBatch(reader); batch.length; batch = await readBatch(reader)) {
    for (const child of batch) await walkEntry(child, out)
  }
}

async function handleDrop(e) {
  e.preventDefault()
  ui.drop.classList.remove('over')
  const dt = e.dataTransfer
  const entries = [...(dt.items || [])].map((item) => item.webkitGetAsEntry?.()).filter(Boolean)
  const files = [...(dt.files || [])]
  if (!entries.length) {
    addPicked(files.map((file) => ({ file, path: file.name })))
    return
  }
  setStatus('Reading dropped folders…')
  const out = []
  try {
    for (const entry of entries) await walkEntry(entry, out)
    addPicked(out)
    setStatus('Online. Tap a device to send files.')
  } catch {
    setStatus('Could not read some dropped items.', true)
  }
}

async function sendPicked() {
  const files = picked
  ui.sendGo.disabled = true
  try {
    const view = await api('/api/offer', { to: target, files: files.map((x) => ({ path: x.path, size: x.file.size })) })
    const t = upsertTransfer(view)
    t.blobs = files.map((x) => x.file)
    ui.sendDialog.close()
    picked = []
  } catch (err) {
    setStatus(err.message, true)
    updateSendButton()
  }
}

async function upload(tid, idx) {
  const t = transfers.get(tid)
  if (!t?.blobs || t.done) return
  if (t.uploading) {
    t.pendingUpload = idx
    return
  }
  t.uploading = true
  t.pendingUpload = null
  try {
    await fetch(`/up/${tid}/${idx}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Id': me.id, 'X-Secret': me.secret },
      body: t.blobs[idx],
    })
  } catch {} finally {
    t.uploading = false
  }
  if (t.pendingUpload != null && t.pendingUpload > idx) upload(tid, t.pendingUpload)
}

function downloadUrl(t, idx) {
  return `/dl/${t.view.tid}/${idx}?k=${encodeURIComponent(t.view.key)}`
}

function requestDownload(t, idx) {
  if (t.done || t.view.direction !== 'in') return
  t.waitingFor = idx
  clearTimeout(t.clickTimer)
  const wait = lastDownloadAt + DOWNLOAD_GAP - Date.now()
  if (wait > 0) t.clickTimer = setTimeout(() => startDownload(t, idx), wait)
  else startDownload(t, idx)
}

function startDownload(t, idx) {
  if (t.done || t.waitingFor !== idx) return
  lastDownloadAt = Date.now()
  const a = document.createElement('a')
  a.href = downloadUrl(t, idx)
  a.download = baseName(t.view.files[idx].path)
  a.click()
  clearTimeout(t.nextTimer)
  t.nextTimer = setTimeout(() => offerManualNext(t, idx), NEXT_FILE_PATIENCE)
}

function offerManualNext(t, idx) {
  if (t.done || t.waitingFor !== idx) return
  const btn = t.refs.next
  btn.textContent = `Save next file: ${baseName(t.view.files[idx].path)}`
  btn.onclick = () => startDownload(t, idx)
  btn.hidden = false
}

function onStart({ tid, next }) {
  const t = transfers.get(tid)
  if (!t) return
  t.view.state = 'streaming'
  t.view.next = next
  if (t.waitingFor === next) {
    t.waitingFor = null
    clearTimeout(t.nextTimer)
    t.refs.next.hidden = true
  }
  markFile(t, next, 'active', '0%')
  paint(t)
  if (t.view.direction === 'out') upload(tid, next)
}

function onFileDone({ tid, idx }) {
  const t = transfers.get(tid)
  if (!t) return
  markFile(t, idx, 'done', t.view.direction === 'out' ? 'Sent' : 'Saved')
  t.view.next = idx + 1
  if (t.view.direction === 'in' && idx + 1 < t.view.count) requestDownload(t, idx + 1)
}

function onProgress({ tid, sent, total, idx, fileSent }) {
  const t = transfers.get(tid)
  if (!t) return
  const now = performance.now()
  if (t.lastAt && now > t.lastAt) {
    const rate = ((sent - t.view.sent) / (now - t.lastAt)) * 1000
    t.rate = t.rate ? t.rate * 0.7 + rate * 0.3 : rate
  }
  t.lastAt = now
  t.view.sent = sent
  t.view.total = total
  t.view.state = 'streaming'
  t.activeIdx = idx
  t.activeSent = fileSent
  schedulePaint(t)
}

function upsertTransfer(view) {
  let t = transfers.get(view.tid)
  if (t) {
    t.view = { ...t.view, ...view }
  } else {
    const el = ui.transferTpl.content.firstElementChild.cloneNode(true)
    el.querySelector('.t-cancel').addEventListener('click', () => cancel(view.tid))
    ui.transfers.prepend(el)
    t = { view, el, refs: {
      dir: el.querySelector('.t-dir'),
      title: el.querySelector('.t-title'),
      name: el.querySelector('.t-name'),
      fill: el.querySelector('.bar-fill'),
      info: el.querySelector('.t-info'),
      cancel: el.querySelector('.t-cancel'),
      next: el.querySelector('.t-next'),
      files: el.querySelector('.t-files'),
    }, rows: [] }
    transfers.set(view.tid, t)
    ui.transfersBox.hidden = false
    renderFiles(t)
  }
  const v = t.view
  t.refs.dir.textContent = v.direction === 'out' ? '↑' : '↓'
  t.refs.title.textContent = `${v.direction === 'out' ? 'To' : 'From'} ${v.peer.name}`
  t.refs.name.textContent = v.count === 1 ? baseName(v.files[0].path) : `${v.count} files · ${formatBytes(v.total)}`
  for (let i = 0; i < v.next; i++) markFile(t, i, 'done', v.direction === 'out' ? 'Sent' : 'Saved')
  paint(t)
  return t
}

function renderFiles(t) {
  const { files } = t.view
  if (files.length < 2) return
  const frag = document.createDocumentFragment()
  t.rows = files.map((f) => {
    const li = document.createElement('li')
    const name = document.createElement('span')
    name.className = 'f-name'
    name.textContent = f.path
    name.title = f.path
    const state = document.createElement('span')
    state.className = 'f-state'
    state.textContent = formatBytes(f.size)
    li.append(name, state)
    frag.append(li)
    return { li, state, status: 'queued' }
  })
  t.refs.files.append(frag)
  t.refs.files.hidden = false
}

function markFile(t, idx, status, text) {
  const row = t.rows[idx]
  if (!row) return
  if (row.status !== status) {
    row.li.className = status
    row.status = status
    if (status === 'active') keepVisible(t.refs.files, row.li)
  }
  if (row.state.textContent !== text) row.state.textContent = text
}

function keepVisible(box, li) {
  const top = li.offsetTop
  if (top < box.scrollTop || top + li.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top - box.clientHeight / 3
}

function schedulePaint(t) {
  t.dirty = true
  if (paintQueued) return
  paintQueued = true
  requestAnimationFrame(() => {
    paintQueued = false
    for (const x of transfers.values()) if (x.dirty) paint(x)
  })
}

function paint(t) {
  t.dirty = false
  if (t.done) return
  const v = t.view
  const ratio = v.total ? v.sent / v.total : 0
  t.refs.fill.style.transform = `scaleX(${ratio})`
  if (v.state === 'offered') {
    t.refs.info.textContent = v.direction === 'out' ? 'Waiting for them to accept…' : 'Waiting for you to accept…'
    return
  }
  if (t.activeIdx != null && t.activeIdx < v.count) {
    const size = v.files[t.activeIdx].size
    markFile(t, t.activeIdx, 'active', size ? `${Math.floor((t.activeSent / size) * 100)}%` : '…')
  }
  const fileNo = Math.min(v.next + 1, v.count)
  const prefix = v.count > 1 ? `File ${fileNo} of ${v.count} · ` : ''
  const speed = t.rate ? ` · ${formatBytes(t.rate)}/s` : ''
  const eta = t.rate ? ` · ${formatTime((v.total - v.sent) / t.rate)} left` : ''
  t.refs.info.textContent = `${prefix}${Math.floor(ratio * 100)}% · ${formatBytes(v.sent)} of ${formatBytes(v.total)}${speed}${eta}`
}

function finish(tid, ok, reason) {
  const t = transfers.get(tid)
  if (shownOffer?.tid === tid) closeOffer()
  dropQueued(tid)
  if (!t || t.done) return
  t.done = true
  t.blobs = null
  clearTimeout(t.nextTimer)
  t.refs.next.hidden = true
  t.el.classList.add(ok ? 'ok' : 'bad')
  const v = t.view
  if (!ok) {
    for (const row of t.rows) {
      if (row.status === 'active') { row.li.className = 'failed'; row.state.textContent = 'Failed' }
      else if (row.status === 'queued') row.state.textContent = 'Skipped'
    }
  }
  t.refs.fill.style.transform = `scaleX(${ok ? 1 : (v.total ? v.sent / v.total : 0)})`
  const what = v.count > 1 ? `${v.count} files · ${formatBytes(v.total)}` : formatBytes(v.total)
  t.refs.info.textContent = ok
    ? (v.direction === 'out' ? `Sent ${what}` : `Saved to your downloads · ${what}`)
    : reason || 'Failed'
  t.refs.cancel.textContent = 'Dismiss'
}

async function cancel(tid) {
  const t = transfers.get(tid)
  if (!t) return
  if (t.done) {
    t.el.remove()
    transfers.delete(tid)
    ui.transfersBox.hidden = transfers.size === 0
    return
  }
  try { await api('/api/cancel', { tid }) } catch { finish(tid, false, 'Cancelled') }
}

function reconcile(views) {
  const known = new Set(views.map((v) => v.tid))
  for (const [tid, t] of transfers) {
    if (!t.done && !known.has(tid)) finish(tid, false, 'Lost while reconnecting')
  }
  for (const v of views) {
    if (v.ended) {
      finish(v.tid, v.ok, v.reason)
      continue
    }
    const t = upsertTransfer(v)
    if (v.direction === 'in' && v.state === 'offered') queueOffer(v)
    if (v.state !== 'streaming') continue
    if (v.direction === 'out' && v.ready) upload(v.tid, v.next)
    if (v.direction === 'in' && !v.ready && t.waitingFor !== v.next) requestDownload(t, v.next)
  }
}

function queueOffer(view) {
  if (shownOffer?.tid === view.tid || offerQueue.some((v) => v.tid === view.tid)) return
  offerQueue.push(view)
  showNextOffer()
}

function dropQueued(tid) {
  const i = offerQueue.findIndex((v) => v.tid === tid)
  if (i >= 0) offerQueue.splice(i, 1)
}

function showNextOffer() {
  if (shownOffer || !offerQueue.length) return
  const v = offerQueue.shift()
  shownOffer = v
  ui.inFrom.textContent = `${v.peer.name} (${v.peer.device})`
  ui.inSummary.textContent = `${v.count} file${v.count === 1 ? '' : 's'} · ${formatBytes(v.total)}`
  const items = v.files.slice(0, SHOW_NAMES).map((f) => listItem(f.path))
  if (v.count > SHOW_NAMES) items.push(listItem(`+ ${v.count - SHOW_NAMES} more`))
  ui.inNames.replaceChildren(...items)
  const t = transfers.get(v.tid)
  ui.inAccept.href = downloadUrl(t, 0)
  ui.inAccept.setAttribute('download', baseName(v.files[0].path))
  if (!ui.inDialog.open) ui.inDialog.showModal()
}

function closeOffer() {
  shownOffer = null
  if (ui.inDialog.open) ui.inDialog.close()
  setTimeout(showNextOffer, 0)
}

ui.pickFiles.addEventListener('change', () => {
  addPicked([...ui.pickFiles.files].map((file) => ({ file, path: file.name })))
  ui.pickFiles.value = ''
})
ui.pickFolder.addEventListener('change', () => {
  addPicked([...ui.pickFolder.files].map((file) => ({ file, path: file.webkitRelativePath || file.name })))
  ui.pickFolder.value = ''
})
if (!('webkitdirectory' in ui.pickFolder) || matchMedia('(pointer: coarse)').matches) ui.folderLabel.hidden = true

ui.drop.addEventListener('dragover', (e) => { e.preventDefault(); ui.drop.classList.add('over') })
ui.drop.addEventListener('dragleave', () => ui.drop.classList.remove('over'))
ui.drop.addEventListener('drop', handleDrop)
ui.selClear.addEventListener('click', () => { picked = []; renderSelection() })
ui.sendGo.addEventListener('click', sendPicked)
ui.sendClose.addEventListener('click', () => ui.sendDialog.close())

ui.inAccept.addEventListener('click', () => {
  if (!shownOffer) return
  lastDownloadAt = Date.now()
  const t = transfers.get(shownOffer.tid)
  if (t) {
    t.view.state = 'streaming'
    t.waitingFor = 0
    clearTimeout(t.nextTimer)
    t.nextTimer = setTimeout(() => offerManualNext(t, 0), NEXT_FILE_PATIENCE)
    paint(t)
  }
  setTimeout(closeOffer, 50)
})
ui.inDecline.addEventListener('click', async () => {
  const v = shownOffer
  closeOffer()
  if (v) try { await api('/api/decline', { tid: v.tid }) } catch {}
})
ui.inDialog.addEventListener('cancel', (e) => e.preventDefault())

window.addEventListener('dragover', (e) => e.preventDefault())
window.addEventListener('drop', (e) => e.preventDefault())
window.addEventListener('beforeunload', (e) => {
  if ([...transfers.values()].some((t) => !t.done && t.view.state === 'streaming')) e.preventDefault()
})
const stale = (ms) => !source || Date.now() - lastEventAt > ms
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && stale(20000)) connect()
})
setInterval(() => { if (source && stale(40000)) connect() }, 10000)

connect()
