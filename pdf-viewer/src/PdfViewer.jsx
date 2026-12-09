import { useEffect, useRef, useState, useCallback } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import workerPolyfillsSource from './polyfills.js?raw'
import workerLogBridgeSource from './workerLogBridge.js?raw'
import './PdfViewer.css'
import { metaphone, PHONETIC_SYMBOLS } from './phonetics'
import { printPdf } from './print'
import { addLog, countError, setViewerState, handleWorkerMessage } from './diagnostics'

// polyfills.js is only imported by main.jsx, which patches the main thread's
// Uint8Array. pdf.js does its parsing inside pdf.worker.min.mjs, which runs in
// its own module Worker global scope with its own Uint8Array - the main
// thread's patch never reaches it. So wrap the real worker script in a blob
// that applies the same polyfill first, then dynamically imports it.
// workerLogBridge.js is prepended too, to forward worker warnings to the
// Diagnostics panel (see diagnostics.js).
const resolvedWorkerUrl = new URL(workerUrl, document.baseURI).href
const workerBootstrap = `${workerPolyfillsSource}\n${workerLogBridgeSource}\nawait import(${JSON.stringify(resolvedWorkerUrl)});\n`
const wrappedWorkerUrl = URL.createObjectURL(new Blob([workerBootstrap], { type: 'text/javascript' }))

pdfjsLib.GlobalWorkerOptions.workerSrc = wrappedWorkerUrl

// Each document gets its own worker, terminated when the document is closed
// or switched, so everything the worker decoded is freed with it. We create
// the Worker ourselves (rather than letting pdf.js do it) so we can listen for
// the log messages from workerLogBridge.js. pdf.js's worker announces itself
// with a 'ready' message once loaded; wait for that before handing the port
// to pdf.js, or its first messages could arrive before the worker listens.
function createPdfWorker() {
  const rawWorker = new Worker(wrappedWorkerUrl, { type: 'module' })
  rawWorker.addEventListener('message', handleWorkerMessage)
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('pdf.js worker did not start within 30s')), 30000)
    const onMessage = (event) => {
      if (event.data?.action !== 'ready') return
      clearTimeout(timer)
      rawWorker.removeEventListener('message', onMessage)
      resolve(new pdfjsLib.PDFWorker({ port: rawWorker }))
    }
    rawWorker.addEventListener('message', onMessage)
    rawWorker.addEventListener('error', (e) => {
      clearTimeout(timer)
      reject(new Error(`pdf.js worker failed to start: ${e.message || 'unknown error'}`))
    })
  })
  return { rawWorker, ready }
}

// Largest decoded image pdf.js keeps at full size, in bytes (RGBA). Bigger
// images are downscaled in the worker instead. 24 MiB is ~6.3 megapixels,
// still more than the page canvas needs at normal zoom.
const MAX_IMAGE_BYTES = 24 * 1024 * 1024

// Cap on the main page canvas. Past this, render at a lower resolution and
// let CSS scale it up rather than allocating a huge canvas.
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024

const isCancelled = (err) => err?.name === 'RenderingCancelledException'

// Under Electron the iframe is loaded via file://, where the browser's
// fetch()/XHR can't reliably read local files from a nested frame. Instead,
// ask the parent (ndp3) frame to read the bytes via its Node/IPC bridge.
function requestPdfFromElectron(filename) {
  return new Promise((resolve, reject) => {
    const requestId = Math.random().toString(36).slice(2)
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return
      const msg = event.data
      if (!msg || msg.requestId !== requestId) return
      if (msg.type === 'ndp3-pdf-viewer-pdf-data') {
        window.removeEventListener('message', onMessage)
        resolve(msg.data)
      } else if (msg.type === 'ndp3-pdf-viewer-pdf-error') {
        window.removeEventListener('message', onMessage)
        reject(new Error(msg.message))
      }
    }
    window.addEventListener('message', onMessage)
    window.parent.postMessage({ type: 'ndp3-pdf-viewer-request-pdf', requestId, filename }, window.location.origin)
  })
}

function loadPdfSource(url, isElectron) {
  if (!isElectron) return Promise.resolve(url)
  const filename = url.split('/').pop()
  return requestPdfFromElectron(filename).then((data) => ({ data }))
}

const THUMB_W        = 118
const ZOOM_STEP      = 0.15
const ZOOM_MIN       = 0.5
const ZOOM_MAX       = 4
const SIDEBAR_MIN    = 60
const SIDEBAR_MAX    = 580
const SIDEBAR_DEFAULT = 166

export default function PdfViewer({ url, title, onMenu, docOptions, onSelectDoc, isElectron, trialInfo }) {
  const [pdfDoc, setPdfDoc]           = useState(null)
  const [, setNumPages]               = useState(0)
  const [currentPage, setCurrentPage] = useState(1)
  const [thumbnails, setThumbnails]   = useState({}) // { [pageNum]: dataUrl }, filled lazily
  const [thumbAspect, setThumbAspect] = useState(595 / 842) // width / height, from page 1
  const [zoom, setZoom]               = useState(1)

  const [sidebarW, setSidebarW]           = useState(() => {
    const saved = localStorage.getItem('pdf-sidebar-width')
    return saved ? Number(saved) : SIDEBAR_DEFAULT
  })

  const [sidebarOpen, setSidebarOpen]     = useState(() => {
    return localStorage.getItem('pdf-sidebar-open') !== '0'
  })

  const toggleSidebar = () => {
    setSidebarOpen(open => {
      const next = !open
      localStorage.setItem('pdf-sidebar-open', next ? '1' : '0')
      return next
    })
  }

  const [searchOpen, setSearchOpen]       = useState(false)
  const [searchTerm, setSearchTerm]       = useState('')
  const [phoneticMode, setPhoneticMode]   = useState(false)
  const [searchResults, setSearchResults] = useState([]) // [{page, items: [{item, startIdx, length}]}]
  const [activeMatch, setActiveMatch]     = useState(0)  // flat index across all results
  const [pageTexts, setPageTexts]         = useState([]) // [{page, items: [{str, transform, width, height}]}]

  const mainCanvasRef  = useRef(null)
  const mainAreaRef    = useRef(null)
  const highlightRef   = useRef(null)
  const renderTaskRef  = useRef(null)
  const renderSeqRef   = useRef(0)     // bumped per renderPage call; stale calls bail out
  const shownPageRef   = useRef(null)  // page proxy last shown in the main view
  const sidebarRef     = useRef(null)
  const thumbsDoneRef  = useRef(new Set()) // pages whose thumbnail is rendered or in progress
  const currentPageRef = useRef(1)
  const zoomRef        = useRef(1)
  const searchInputRef = useRef(null)

  useEffect(() => { currentPageRef.current = currentPage }, [currentPage])
  useEffect(() => { zoomRef.current = zoom }, [zoom])

  // Load PDF. On switch/unmount the document and its worker are destroyed,
  // releasing everything decoded for it (previously the old document stayed
  // alive for the life of the viewer).
  useEffect(() => {
    let cancelled = false
    let loadingTask = null
    const { rawWorker, ready } = createPdfWorker()
    setViewerState({ url, docStatus: 'loading', numPages: 0, thumbnailsRendered: 0 })

    Promise.all([loadPdfSource(url, isElectron), ready])
      .then(([source, worker]) => {
        if (cancelled) return null
        const params = typeof source === 'string' ? { url: source } : source
        loadingTask = pdfjsLib.getDocument({ ...params, worker, canvasMaxAreaInBytes: MAX_IMAGE_BYTES })
        return loadingTask.promise
      })
      .then(doc => {
        if (!doc || cancelled) return
        thumbsDoneRef.current = new Set() // set before pdfDoc so the thumbnail effect sees it
        setPdfDoc(doc)
        setNumPages(doc.numPages)
        setCurrentPage(1)
        setThumbnails({})
        setZoom(1)
        setPageTexts([])
        setSearchResults([])
        setSearchTerm('')
        setViewerState({ docStatus: 'loaded', numPages: doc.numPages, loadedAt: new Date().toISOString() })
      })
      .catch(err => {
        if (cancelled) return
        setViewerState({ docStatus: 'error' })
        addLog('error', 'viewer', `Failed to load PDF: ${err?.message ?? err}`)
      })

    return () => {
      cancelled = true
      setPdfDoc(null)
      Promise.resolve(loadingTask?.destroy())
        .catch(() => {})
        .finally(() => {
          ready.then(worker => worker.destroy(), () => {})
          rawWorker.terminate()
        })
    }
  }, [url, isElectron])

  // Extract text content from all pages
  useEffect(() => {
    if (!pdfDoc) return
    let cancelled = false

    async function extractText() {
      const texts = []
      for (let i = 1; i <= pdfDoc.numPages; i++) {
        if (cancelled) return
        let page, content
        try {
          page = await pdfDoc.getPage(i)
          content = await page.getTextContent()
        } catch (err) {
          // The document is destroyed when switching/closing - just stop
          if (!cancelled) addLog('error', 'viewer', `Text extraction failed on page ${i}: ${err?.message ?? err}`)
          return
        }
        const viewport = page.getViewport({ scale: 1 })
        texts.push({
          page: i,
          viewport,
          items: content.items.map(item => ({
            str: item.str,
            transform: item.transform,
            width: item.width,
            height: item.height,
            fontName: item.fontName,
          })),
          styles: content.styles,
        })
      }
      if (!cancelled) setPageTexts(texts)
    }

    extractText()
    return () => { cancelled = true }
  }, [pdfDoc])

  // Phonetic mode only "sounds like" a plain English word (a-z). With IPA
  // symbols from the phonetic keyboard it's a literal look-up of those glyphs,
  // and a single symbol (e.g. "ɳ") is a valid search.
  const soundsLikeSearch = phoneticMode && /^[a-z]+$/i.test(searchTerm.trim())
  const minSearchLen = phoneticMode && !soundsLikeSearch ? 1 : 2

  // Search logic
  useEffect(() => {
    if (!searchTerm || searchTerm.length < minSearchLen || pageTexts.length === 0) {
      setSearchResults([])
      setActiveMatch(0)
      return
    }
    const term = searchTerm.toLowerCase()
    const results = []

    if (soundsLikeSearch) {
      const termCode = metaphone(searchTerm)
      if (!termCode) { setSearchResults([]); setActiveMatch(0); return }

      const wordRegex = /[a-zA-Z]+/g
      for (const pageData of pageTexts) {
        const pageMatches = []
        for (const item of pageData.items) {
          let match
          wordRegex.lastIndex = 0
          while ((match = wordRegex.exec(item.str)) !== null) {
            const wordCode = metaphone(match[0])
            if (wordCode === termCode) {
              pageMatches.push({ item, startIdx: match.index, length: match[0].length })
            }
          }
        }
        if (pageMatches.length > 0) {
          results.push({ page: pageData.page, viewport: pageData.viewport, styles: pageData.styles, items: pageMatches })
        }
      }
    } else {
      // Literal, case-insensitive substring — used by normal search and by
      // phonetic search when the term contains IPA symbols.
      for (const pageData of pageTexts) {
        const pageMatches = []
        for (const item of pageData.items) {
          const str = item.str.toLowerCase()
          let idx = str.indexOf(term)
          while (idx !== -1) {
            pageMatches.push({ item, startIdx: idx, length: term.length })
            idx = str.indexOf(term, idx + 1)
          }
        }
        if (pageMatches.length > 0) {
          results.push({ page: pageData.page, viewport: pageData.viewport, styles: pageData.styles, items: pageMatches })
        }
      }
    }

    setSearchResults(results)
    setActiveMatch(0)
  }, [searchTerm, pageTexts, phoneticMode, soundsLikeSearch, minSearchLen])

  // Flatten results for navigation
  const flatMatches = searchResults.flatMap(r =>
    r.items.map(item => ({ page: r.page, viewport: r.viewport, ...item }))
  )
  const totalMatches = flatMatches.length

  // Navigate to active match page
  useEffect(() => {
    if (flatMatches.length > 0 && activeMatch < flatMatches.length) {
      const match = flatMatches[activeMatch]
      if (match.page !== currentPageRef.current) {
        setCurrentPage(match.page)
      }
    }
  }, [activeMatch, flatMatches])

  const goNextMatch = () => {
    if (totalMatches === 0) return
    setActiveMatch(i => (i + 1) % totalMatches)
  }
  const goPrevMatch = () => {
    if (totalMatches === 0) return
    setActiveMatch(i => (i - 1 + totalMatches) % totalMatches)
  }

  // Ctrl+F to toggle search
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault()
        setSearchOpen(open => {
          const next = !open
          if (!next) {
            setSearchTerm('')
            setSearchResults([])
          }
          return next
        })
        setTimeout(() => searchInputRef.current?.focus(), 50)
      }
      if (e.key === 'Escape' && searchOpen) {
        setSearchOpen(false)
        setSearchTerm('')
        setSearchResults([])
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [searchOpen])

  // Thumbnail placeholders take page 1's proportions until rendered
  useEffect(() => {
    if (!pdfDoc) return
    let cancelled = false
    pdfDoc.getPage(1).then(page => {
      if (cancelled) return
      const vp = page.getViewport({ scale: 1 })
      setThumbAspect(vp.width / vp.height)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [pdfDoc])

  // Render thumbnails lazily: only those scrolled into (or near) view, one
  // at a time. Previously all pages were rendered up front, which decoded
  // every image in the document at full size and kept it all in memory.
  useEffect(() => {
    const root = sidebarRef.current
    if (!pdfDoc || !sidebarOpen || !root) return
    let cancelled = false
    let running = false
    const visible = new Set()
    const done = thumbsDoneRef.current

    async function processQueue() {
      if (running) return
      running = true
      try {
        while (!cancelled) {
          const pending = [...visible].filter(n => !done.has(n))
          if (pending.length === 0) break
          const pageNum = Math.min(...pending)
          done.add(pageNum)
          let page = null
          let canvas = null
          try {
            page = await pdfDoc.getPage(pageNum)
            const viewport = page.getViewport({ scale: 1 })
            const scaled   = page.getViewport({ scale: THUMB_W / viewport.width })
            canvas = document.createElement('canvas')
            canvas.width  = scaled.width
            canvas.height = scaled.height
            await page.render({ canvasContext: canvas.getContext('2d'), viewport: scaled }).promise
            if (cancelled) {
              done.delete(pageNum) // retry next time the panel is shown
              break
            }
            const dataUrl = canvas.toDataURL()
            setThumbnails(prev => ({ ...prev, [pageNum]: dataUrl }))
          } catch (err) {
            if (cancelled) {
              done.delete(pageNum)
              break
            }
            // Leave it marked done (blank placeholder) so a bad page
            // can't be retried in a loop; move on to the next one.
            if (!isCancelled(err)) {
              countError('thumbnailErrors')
              addLog('error', 'viewer', `Thumbnail ${pageNum} failed: ${err?.message ?? err}`)
            }
          } finally {
            // Free the page's decoded images now that the thumbnail is a
            // data URL. If the main view is rendering this page, pdf.js
            // defers the cleanup until that render finishes.
            page?.cleanup()
            if (canvas) { canvas.width = 0; canvas.height = 0 }
          }
        }
      } finally {
        running = false
      }
    }

    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const n = Number(entry.target.dataset.page)
        if (entry.isIntersecting) visible.add(n)
        else visible.delete(n)
      }
      processQueue()
    }, { root, rootMargin: '600px 0px' })

    root.querySelectorAll('[data-page]').forEach(el => observer.observe(el))

    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [pdfDoc, sidebarOpen])

  useEffect(() => {
    setViewerState({ thumbnailsRendered: Object.keys(thumbnails).length })
  }, [thumbnails])

  // Render main page at fit-height × zoom
  const renderPage = useCallback(async (doc, pageNum, zoomLevel) => {
    if (!doc || !mainCanvasRef.current || !mainAreaRef.current) return

    // Several calls can arrive together (e.g. two effects on document load,
    // bursts of resize events). Only the latest may touch the canvas: a stale
    // call resizing it would wipe a render already in progress.
    const seq = ++renderSeqRef.current
    let page
    try {
      page = await doc.getPage(pageNum)
    } catch (err) {
      if (seq === renderSeqRef.current) addLog('error', 'viewer', `getPage(${pageNum}) failed: ${err?.message ?? err}`)
      return
    }
    if (seq !== renderSeqRef.current || !mainCanvasRef.current || !mainAreaRef.current) return

    if (renderTaskRef.current) {
      renderTaskRef.current.cancel()
      renderTaskRef.current = null
    }

    // Moving to a different page: free the previous page's decoded images.
    // (Deferred by pdf.js until any render still using that page finishes.)
    if (shownPageRef.current && shownPageRef.current !== page) {
      shownPageRef.current.cleanup()
    }
    shownPageRef.current = page

    const naturalVp  = page.getViewport({ scale: 1 })
    const containerH = mainAreaRef.current.clientHeight - 16
    const fitScale   = containerH / naturalVp.height
    const scale      = fitScale * zoomLevel
    const cssW       = naturalVp.width * scale
    const cssH       = naturalVp.height * scale
    // Render at device resolution, unless that would exceed the canvas cap
    const dpr        = window.devicePixelRatio || 1
    const outputScale = Math.min(dpr, Math.sqrt(MAX_CANVAS_PIXELS / (cssW * cssH)))
    const viewport   = page.getViewport({ scale: scale * outputScale })
    const canvas     = mainCanvasRef.current
    canvas.width     = Math.floor(viewport.width)
    canvas.height    = Math.floor(viewport.height)
    canvas.style.width  = cssW + 'px'
    canvas.style.height = cssH + 'px'

    const task = page.render({ canvasContext: canvas.getContext('2d'), viewport })
    renderTaskRef.current = task
    const started = performance.now()
    setViewerState({
      currentPage: pageNum,
      zoom: zoomLevel,
      canvas: { width: canvas.width, height: canvas.height, megapixels: +(canvas.width * canvas.height / 1e6).toFixed(1) },
      lastRender: { page: pageNum, status: 'rendering' },
    })
    task.promise.then(() => {
      setViewerState({ lastRender: { page: pageNum, status: 'ok', ms: Math.round(performance.now() - started) } })
    }, (err) => {
      if (isCancelled(err)) return
      countError('renderErrors')
      setViewerState({ lastRender: { page: pageNum, status: 'error', error: err?.message ?? String(err) } })
      addLog('error', 'viewer', `Render of page ${pageNum} failed: ${err?.message ?? err}`)
    }).finally(() => {
      // Don't keep a finished task around: cancelling it later would
      // re-run pdf.js's completion/abort logic for that page.
      if (renderTaskRef.current === task) renderTaskRef.current = null
    })

    // Size highlight overlay to match CSS size of canvas
    if (highlightRef.current) {
      highlightRef.current.style.width  = cssW + 'px'
      highlightRef.current.style.height = cssH + 'px'
    }
  }, [])

  useEffect(() => {
    renderPage(pdfDoc, currentPage, zoom)
  }, [pdfDoc, currentPage, zoom, renderPage])

  // Re-fit the page when the thumbnail panel is shown/hidden (main area resizes)
  useEffect(() => {
    renderPage(pdfDoc, currentPageRef.current, zoomRef.current)
  }, [sidebarOpen, pdfDoc, renderPage])

  // Re-render on window resize
  useEffect(() => {
    const onResize = () => renderPage(pdfDoc, currentPageRef.current, zoomRef.current)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [pdfDoc, renderPage])

  // Render search highlights on current page
  useEffect(() => {
    const overlay = highlightRef.current
    if (!overlay) return
    // Clear old highlights
    overlay.innerHTML = ''

    if (!searchTerm || searchResults.length === 0 || !pdfDoc || !mainAreaRef.current) return

    const pageResult = searchResults.find(r => r.page === currentPage)
    if (!pageResult) return

    const naturalVp  = pageResult.viewport
    const containerH = mainAreaRef.current.clientHeight - 16
    const fitScale   = containerH / naturalVp.height
    // Use CSS scale (not canvas scale) since overlay matches CSS-sized canvas
    const scale      = fitScale * zoom

    // Figure out which flat indices belong to this page for active highlight
    let flatIdxOffset = 0
    for (const r of searchResults) {
      if (r.page === currentPage) break
      flatIdxOffset += r.items.length
    }

    // Shared canvas for measuring text widths
    const measureCanvas = document.createElement('canvas')
    const measureCtx = measureCanvas.getContext('2d')

    pageResult.items.forEach((match, i) => {
      const { item, startIdx, length } = match
      const tx = item.transform[4]
      const ty = item.transform[5]
      // Use transform matrix for accurate font metrics
      const scaleX = item.transform[0]
      const scaleY = Math.abs(item.transform[3])
      const fontHeight = scaleY || item.height

      // Get font family from styles if available
      const style = pageResult.styles?.[item.fontName]
      const fontFamily = style?.fontFamily || 'sans-serif'
      measureCtx.font = `${scaleY}px ${fontFamily}`

      // Measure the prefix (before match) and the match itself
      const prefixStr = item.str.substring(0, startIdx)
      const matchStr = item.str.substring(startIdx, startIdx + length)
      const fullMeasured = measureCtx.measureText(item.str).width
      const prefixMeasured = measureCtx.measureText(prefixStr).width
      const matchMeasured = measureCtx.measureText(matchStr).width

      // Scale measurement to PDF coordinate width using the actual item width
      const ratio = fullMeasured > 0 ? item.width / fullMeasured : 1
      const offsetX = prefixMeasured * ratio
      const matchW = matchMeasured * ratio

      // PDF coords: origin bottom-left → convert to top-left CSS coords
      const x = (tx + offsetX) * scale
      const y = (naturalVp.height - ty - fontHeight) * scale
      const w = matchW * scale
      const h = fontHeight * scale

      const div = document.createElement('div')
      div.className = 'pdf-search-highlight'
      const isActive = (flatIdxOffset + i) === activeMatch
      if (isActive) div.classList.add('active')
      const padX = 2 * scale
      const padY = 2 * scale
      div.style.left   = (x - padX) + 'px'
      div.style.top    = y + 'px'
      div.style.width  = (w + padX * 2) + 'px'
      div.style.height = (h + padY * 2) + 'px'
      overlay.appendChild(div)

      if (isActive) {
        div.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    })
  }, [searchResults, currentPage, activeMatch, zoom, pdfDoc, searchTerm])

  // Scroll wheel zoom
  useEffect(() => {
    const el = mainAreaRef.current
    if (!el) return
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setZoom(z => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP))))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const changeZoom = (delta) =>
    setZoom(z => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z + delta)))

  const activeThumbRef = useRef(null)

  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ block: 'nearest' })
  }, [currentPage])

  // Sidebar drag-resize
  const startSidebarDrag = useCallback((e) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarW
    let lastW = startW
    const onMove = (ev) => {
      lastW = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startW + ev.clientX - startX))
      setSidebarW(lastW)
    }
    const onUp = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      localStorage.setItem('pdf-sidebar-width', String(lastW))
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [sidebarW])

  const handlePrint = () => printPdf(url)

  const numPages = pdfDoc?.numPages ?? 0
  const goPrevPage = () => setCurrentPage(p => Math.max(1, p - 1))
  const goNextPage = () => setCurrentPage(p => Math.min(numPages, p + 1))

  const sidebarCols = sidebarW >= 446 ? 4 : sidebarW >= 330 ? 3 : sidebarW >= 215 ? 2 : 1

  // Left offset that keeps a floating control just right of the thumbnail panel
  const stageInset = (sidebarOpen ? sidebarW + 6 : 0) + 12

  const handleSidebarKeyDown = (e) => {
    if (!pdfDoc) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCurrentPage(p => Math.min(pdfDoc.numPages, p + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCurrentPage(p => Math.max(1, p - 1))
    }
  }

  return (
    <div className="pdf-viewer">
      <div className="pdf-toolbar">
        {onMenu && (
          <button className="pdf-toolbar-menu" title="Menu" onClick={onMenu}>
            <img src="./imgs/gui/menu.png" alt="Menu" />
          </button>
        )}
        <span className="pdf-brand"><strong>NDP3</strong><sup>&reg;</sup> Digital</span>
        {title && <span className="pdf-title">{title}</span>}
        {docOptions && docOptions.length > 1 && (
          <select
            className="doc-switcher"
            title="Choose document"
            value={url}
            onChange={(e) => onSelectDoc(e.target.value)}
          >
            {docOptions.map((doc) => (
              <option key={doc.url} value={doc.url}>{doc.label}</option>
            ))}
          </select>
        )}
        {trialInfo && <span className="pdf-trial-info">{trialInfo}</span>}
      </div>
      <div className="pdf-body">
        {sidebarOpen && (
          <>
            <div className="pdf-sidebar" ref={sidebarRef} style={{ width: sidebarW }} tabIndex={0} onKeyDown={handleSidebarKeyDown}>
              <div className="pdf-sidebar-inner" style={{ gridTemplateColumns: `repeat(${sidebarCols}, 1fr)` }}>
                {Array.from({ length: numPages }, (_, i) => i + 1).map(pageNum => (
                  <div
                    key={pageNum}
                    data-page={pageNum}
                    ref={pageNum === currentPage ? activeThumbRef : null}
                    className={`pdf-thumb${pageNum === currentPage ? ' active' : ''}`}
                    onClick={() => setCurrentPage(pageNum)}
                  >
                    {thumbnails[pageNum]
                      ? <img src={thumbnails[pageNum]} alt={`Page ${pageNum}`} />
                      : <div className="pdf-thumb-placeholder" style={{ aspectRatio: thumbAspect }} />}
                    <span className="pdf-thumb-label">{pageNum}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="pdf-sidebar-handle" onMouseDown={startSidebarDrag}>
              <div className="pdf-sidebar-handle-tab" onMouseDown={startSidebarDrag}>
                <svg width="10" height="26" viewBox="0 0 14 36" fill="currentColor">
                  <circle cx="4" cy="3" r="1.5"/>
                  <circle cx="10" cy="3" r="1.5"/>
                  <circle cx="4" cy="9" r="1.5"/>
                  <circle cx="10" cy="9" r="1.5"/>
                  <circle cx="4" cy="15" r="1.5"/>
                  <circle cx="10" cy="15" r="1.5"/>
                  <circle cx="4" cy="21" r="1.5"/>
                  <circle cx="10" cy="21" r="1.5"/>
                  <circle cx="4" cy="27" r="1.5"/>
                  <circle cx="10" cy="27" r="1.5"/>
                  <circle cx="4" cy="33" r="1.5"/>
                  <circle cx="10" cy="33" r="1.5"/>
                </svg>
              </div>
            </div>
          </>
        )}

        <div className="pdf-main" ref={mainAreaRef}>
          {!pdfDoc && <p className="pdf-placeholder">Loading…</p>}
          <div className="pdf-canvas-wrapper">
            <canvas ref={mainCanvasRef} className="pdf-canvas" />
            <div ref={highlightRef} className="pdf-highlight-overlay" />
          </div>
        </div>
      </div>

      <button
        className={`pdf-panel-toggle ${sidebarOpen ? 'is-active' : ''}`}
        style={{ left: stageInset }}
        title={sidebarOpen ? 'Hide page thumbnails' : 'Show page thumbnails'}
        aria-pressed={sidebarOpen}
        onClick={toggleSidebar}
      >
        <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="16" rx="2"/>
          <line x1="9" y1="4" x2="9" y2="20"/>
        </svg>
      </button>

      <div className="pdf-page-nav" style={{ left: stageInset }}>
        <button title="Previous page" onClick={goPrevPage} disabled={!pdfDoc || currentPage <= 1}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 18 9 12 15 6"/>
          </svg>
        </button>
        <span className="pdf-page-nav-count">{pdfDoc ? `${currentPage} / ${numPages}` : '–'}</span>
        <button title="Next page" onClick={goNextPage} disabled={!pdfDoc || currentPage >= numPages}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="9 18 15 12 9 6"/>
          </svg>
        </button>
      </div>

      {searchOpen && (
        <div className="pdf-search-panel">
          <div className="pdf-search-bar">
            <div className="pdf-search-input-group">
              <input
                ref={searchInputRef}
                type="text"
                placeholder={phoneticMode ? "Phonetic search…" : "Search in PDF…"}
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.shiftKey ? goPrevMatch() : goNextMatch()
                  }
                  if (e.key === 'Escape') {
                    setSearchOpen(false)
                    setSearchTerm('')
                    setSearchResults([])
                  }
                }}
              />
              <button
                title="Phonetic keyboard"
                className={`phonetic-toggle ${phoneticMode ? 'phonetic-active' : ''}`}
                onClick={() => setPhoneticMode(m => !m)}
              >
                ð
              </button>
            </div>
            <span className="pdf-search-count">
              {totalMatches > 0 ? `${activeMatch + 1} / ${totalMatches}` : searchTerm.length >= minSearchLen ? 'No results' : ''}
            </span>
            <button title="Previous match" onClick={goPrevMatch} disabled={totalMatches === 0}>
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="18 15 12 9 6 15"/>
              </svg>
            </button>
            <button title="Next match" onClick={goNextMatch} disabled={totalMatches === 0}>
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="6 9 12 15 18 9"/>
              </svg>
            </button>
            <button title="Close search" onClick={() => { setSearchOpen(false); setSearchTerm(''); setSearchResults([]) }}>
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
          {phoneticMode && (
            <div className="phonetic-grid">
              {PHONETIC_SYMBOLS.map((sym, i) => sym === null
                ? <div key={i} className="phonetic-spacer" />
                : <button
                    key={i}
                    className="phonetic-btn"
                    onClick={() => {
                      setSearchTerm(t => t + sym)
                      searchInputRef.current?.focus()
                    }}
                  >
                    {sym}
                  </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="toolbar-controls">
        <button title="Search (Ctrl+F)" onClick={() => { setSearchOpen(o => !o); setTimeout(() => searchInputRef.current?.focus(), 50) }}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
          </svg>
        </button>
        <button title="Print PDF" onClick={handlePrint}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="6 9 6 2 18 2 18 9"/>
            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
            <rect x="6" y="14" width="12" height="8"/>
          </svg>
        </button>
      </div>

      <div className="zoom-controls">
        <button title="Zoom out" onClick={() => changeZoom(-ZOOM_STEP)}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
            <line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
        </button>
        <button title="Reset zoom" onClick={() => setZoom(1)}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 3 21 3 21 9"/>
            <polyline points="9 21 3 21 3 15"/>
            <polyline points="21 15 21 21 15 21"/>
            <polyline points="3 9 3 3 9 3"/>
          </svg>
        </button>
        <button title="Zoom in" onClick={() => changeZoom(ZOOM_STEP)}>
          <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
            <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
        </button>
      </div>
    </div>
  )
}
