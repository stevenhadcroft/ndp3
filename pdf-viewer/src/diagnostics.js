// Collects diagnostics for the host app's Diagnostics panel (opened from the
// ndp3 side menu). The host can't see inside this iframe or the pdf.js
// worker, so it asks with an 'ndp3-pdf-viewer-get-diagnostics' message and
// this module replies with a snapshot: viewer state, JS heap usage and the
// recent pdf.js warnings/errors from both the page and the worker.

const MAX_LOG = 200

const log = []
let viewerState = {}
const counters = {
  imageDecodeFailures: 0, // worker: 'Unable to decode image' - image is then skipped
  imagesNotReady: 0,      // canvas: "Dependent image isn't ready yet" - image skipped
  renderErrors: 0,        // main page render rejected (other than cancellation)
  thumbnailErrors: 0,
}

function formatArg(arg) {
  if (arg instanceof Error) return arg.message
  if (typeof arg === 'string') return arg
  try { return JSON.stringify(arg) } catch { return String(arg) }
}

export function addLog(level, source, message) {
  const text = String(message).slice(0, 500)
  if (text.includes('Unable to decode image')) counters.imageDecodeFailures++
  if (text.includes("Dependent image isn't ready yet")) counters.imagesNotReady++
  log.push({ time: new Date().toISOString(), level, source, message: text })
  if (log.length > MAX_LOG) log.shift()
}

export function countError(kind) {
  if (kind in counters) counters[kind]++
}

export function setViewerState(partial) {
  viewerState = { ...viewerState, ...partial }
}

// Messages posted by workerLogBridge.js from inside the pdf.js worker.
export function handleWorkerMessage(event) {
  const entry = event.data?.ndp3WorkerLog
  if (entry) addLog(entry.level, 'worker', entry.message)
}

function snapshot() {
  const mem = performance.memory
  return {
    viewer: viewerState,
    counters: { ...counters },
    jsHeap: mem
      ? { usedBytes: mem.usedJSHeapSize, totalBytes: mem.totalJSHeapSize, limitBytes: mem.jsHeapSizeLimit }
      : null,
    devicePixelRatio: window.devicePixelRatio,
    screen: { width: screen.width, height: screen.height },
    userAgent: navigator.userAgent,
    log: [...log],
  }
}

// Capture warnings/errors logged on the page itself (pdf.js's canvas code
// logs "Warning: Dependent image isn't ready yet" here).
for (const level of ['warn', 'error']) {
  const original = console[level].bind(console)
  console[level] = (...args) => {
    try { addLog(level, 'viewer', args.map(formatArg).join(' ')) } catch { /* never break logging */ }
    original(...args)
  }
}

window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return
  const msg = event.data
  if (!msg || msg.type !== 'ndp3-pdf-viewer-get-diagnostics') return
  event.source?.postMessage(
    { type: 'ndp3-pdf-viewer-diagnostics', requestId: msg.requestId, data: snapshot() },
    window.location.origin
  )
})
