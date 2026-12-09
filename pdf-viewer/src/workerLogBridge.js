/* global WorkerGlobalScope */
// Injected (as raw source) at the top of the pdf.js worker bootstrap - see
// PdfViewer.jsx. Forwards the worker's warnings/errors (e.g. pdf.js's
// 'Unable to decode image', which makes it silently skip an image) to the
// viewer page so they show up in the host app's Diagnostics panel.
// The messages carry no pdf.js targetName, so pdf.js's own handler ignores
// them; diagnostics.js picks them up via the `ndp3WorkerLog` key.
;(() => {
  if (typeof WorkerGlobalScope === 'undefined' || !(self instanceof WorkerGlobalScope)) return

  const send = (level, message) => {
    try {
      self.postMessage({ ndp3WorkerLog: { level, message: String(message).slice(0, 500) } })
    } catch { /* never break logging */ }
  }

  const format = (args) => args
    .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : String(a)))
    .join(' ')

  for (const level of ['warn', 'error']) {
    const original = console[level].bind(console)
    console[level] = (...args) => {
      send(level, format(args))
      original(...args)
    }
  }

  self.addEventListener('error', (e) => send('error', `Uncaught: ${e.message}`))
  self.addEventListener('unhandledrejection', (e) => send('error', `Unhandled rejection: ${e.reason?.message ?? e.reason}`))
})()
