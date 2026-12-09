import { useCallback, useEffect, useRef, useState } from "react";
import { useDispatch } from "react-redux";
import { setGeneric } from "../features/viewSlice";

// Diagnostics overlay, opened from the side menu. Shows system RAM, memory
// per Electron process, GPU status and - if a PDF viewer is open - the
// viewer's state, JS heap and recent pdf.js warnings (e.g. images it failed
// to decode). "Copy report" puts the full data on the clipboard so a user
// can paste it into an email.
//
// It's an overlay rather than an eMode so the PDF viewer stays open
// underneath and can be queried.

const REFRESH_MS = 2000;
const VIEWER_TIMEOUT_MS = 1500;

const mb = (bytes) => (bytes == null ? "–" : `${Math.round(bytes / (1024 * 1024))} MB`);
const mbFromKB = (kb) => (kb == null ? "–" : `${Math.round(kb / 1024)} MB`);

// Ask the pdf-viewer iframe (if one is open) for its diagnostics - see
// pdf-viewer/src/diagnostics.js.
function requestViewerDiagnostics() {
  const iframe = document.querySelector('iframe[src*="pdf-viewer/index.html"]');
  const target = iframe?.contentWindow;
  if (!target) return Promise.resolve(null);
  return new Promise((resolve) => {
    const requestId = Math.random().toString(36).slice(2);
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      const msg = event.data;
      if (!msg || msg.type !== "ndp3-pdf-viewer-diagnostics" || msg.requestId !== requestId) return;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(msg.data);
    };
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      resolve({ error: "PDF viewer did not respond" });
    }, VIEWER_TIMEOUT_MS);
    window.addEventListener("message", onMessage);
    target.postMessage({ type: "ndp3-pdf-viewer-get-diagnostics", requestId }, window.location.origin);
  });
}

async function collect() {
  let host = null;
  if (window.electronAPI?.getDiagnostics) {
    try {
      host = await window.electronAPI.getDiagnostics();
    } catch (error) {
      host = { error: error.message };
    }
  }
  const mem = performance.memory;
  return {
    host,
    appWindow: {
      jsHeap: mem ? { usedBytes: mem.usedJSHeapSize, limitBytes: mem.jsHeapSizeLimit } : null,
      userAgent: navigator.userAgent,
    },
    viewer: await requestViewerDiagnostics(),
  };
}

const s = {
  backdrop: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 10000, display: "flex", alignItems: "center", justifyContent: "center" },
  panel: { background: "#fff", color: "#1a2a3a", width: "min(860px, 94vw)", maxHeight: "90vh", borderRadius: 8, boxShadow: "0 10px 40px rgba(0,0,0,0.35)", display: "flex", flexDirection: "column", fontSize: 14 },
  header: { display: "flex", alignItems: "center", gap: 10, padding: "14px 18px", borderBottom: "1px solid #dde3ea" },
  title: { fontSize: 18, fontWeight: 600, flex: 1 },
  body: { overflowY: "auto", padding: "8px 18px 18px" },
  h: { fontSize: 15, fontWeight: 600, margin: "16px 0 6px" },
  table: { borderCollapse: "collapse", width: "100%" },
  th: { textAlign: "left", padding: "3px 8px", borderBottom: "1px solid #dde3ea", fontWeight: 600, color: "#4a5a6a" },
  td: { padding: "3px 8px", borderBottom: "1px solid #f0f3f6", verticalAlign: "top" },
  warn: { color: "#c0392b", fontWeight: 600 },
  muted: { color: "#6a7a8a" },
  btn: { padding: "6px 14px", borderRadius: 4, border: "1px solid #2c6aa8", background: "#2c6aa8", color: "#fff", cursor: "pointer", fontSize: 14 },
  btnGhost: { padding: "6px 14px", borderRadius: 4, border: "1px solid #b8c4d0", background: "#fff", color: "#1a2a3a", cursor: "pointer", fontSize: 14 },
  log: { fontFamily: "ui-monospace, Consolas, monospace", fontSize: 12, background: "#f5f7f9", padding: 8, borderRadius: 4, maxHeight: 220, overflowY: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word" },
};

const Row = ({ label, children, warn }) => (
  <tr>
    <td style={{ ...s.td, width: 220, ...s.muted }}>{label}</td>
    <td style={{ ...s.td, ...(warn ? s.warn : null) }}>{children}</td>
  </tr>
);

const DiagnosticsPanel = () => {
  const dispatch = useDispatch();
  const [data, setData] = useState(null);
  const [copied, setCopied] = useState("");
  const latest = useRef(null);

  const refresh = useCallback(async () => {
    const result = await collect();
    latest.current = result;
    setData(result);
  }, []);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (alive) await refresh();
    };
    tick();
    const timer = setInterval(tick, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [refresh]);

  const close = () => dispatch(setGeneric({ key: "showDiagnostics", value: false }));

  const copyReport = async () => {
    const text = JSON.stringify(latest.current, null, 2);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied("Copied to clipboard");
    setTimeout(() => setCopied(""), 2500);
  };

  const host = data?.host;
  const sys = host?.system;
  const viewer = data?.viewer;
  const v = viewer?.viewer;
  const counters = viewer?.counters;
  const usedPct = sys ? Math.round((1 - sys.freeMemBytes / sys.totalMemBytes) * 100) : null;
  const totalWorkingSetKB = host?.processes?.reduce((sum, p) => sum + (p.memoryKB?.workingSetSize || 0), 0);
  const gpu = host?.gpu?.featureStatus;
  const gpuDevice = host?.gpu?.info?.gpuDevice?.find((d) => d.active) || host?.gpu?.info?.gpuDevice?.[0];

  return (
    <div style={s.backdrop} onClick={close}>
      <div style={s.panel} onClick={(e) => e.stopPropagation()}>
        <div style={s.header}>
          <span style={s.title}>Diagnostics</span>
          {copied && <span style={s.muted}>{copied}</span>}
          <button style={s.btn} onClick={copyReport} disabled={!data}>Copy report</button>
          <button style={s.btnGhost} onClick={close}>Close</button>
        </div>

        <div style={s.body}>
          {!data && <p style={s.muted}>Collecting…</p>}

          {data && (
            <>
              <div style={s.h}>System</div>
              {!host && <p style={s.muted}>System details are only available in the desktop app.</p>}
              {host?.error && <p style={s.warn}>{host.error}</p>}
              {sys && (
                <table style={s.table}><tbody>
                  <Row label="RAM total">{mb(sys.totalMemBytes)}</Row>
                  <Row label="RAM free" warn={usedPct >= 90}>{mb(sys.freeMemBytes)} ({usedPct}% in use)</Row>
                  <Row label="This app (all processes)">{mbFromKB(totalWorkingSetKB)}</Row>
                  <Row label="OS">{sys.platform} {sys.arch} · {sys.osVersion || sys.osRelease}</Row>
                  <Row label="CPU">{sys.cpuModel} ({sys.cpuCount} cores)</Row>
                  <Row label="App">v{host.app.version} · Electron {host.app.electron} · Chrome {host.app.chrome}</Row>
                </tbody></table>
              )}

              {gpu && (
                <>
                  <div style={s.h}>Graphics</div>
                  <table style={s.table}><tbody>
                    <Row label="Canvas (2D)" warn={gpu["2d_canvas"] !== "enabled"}>{gpu["2d_canvas"]}</Row>
                    <Row label="GPU compositing">{gpu.gpu_compositing}</Row>
                    <Row label="Rasterization">{gpu.rasterization}</Row>
                    {gpuDevice && (
                      <Row label="GPU device">
                        vendor 0x{gpuDevice.vendorId?.toString(16)} · device 0x{gpuDevice.deviceId?.toString(16)}
                        {gpuDevice.driverVersion ? ` · driver ${gpuDevice.driverVersion}` : ""}
                      </Row>
                    )}
                  </tbody></table>
                </>
              )}

              {host?.processes && (
                <>
                  <div style={s.h}>Processes</div>
                  <table style={s.table}>
                    <thead>
                      <tr>
                        <th style={s.th}>Type</th>
                        <th style={s.th}>Name</th>
                        <th style={s.th}>Memory</th>
                        <th style={s.th}>Peak</th>
                        <th style={s.th}>CPU</th>
                      </tr>
                    </thead>
                    <tbody>
                      {host.processes.map((p) => (
                        <tr key={p.pid}>
                          <td style={s.td}>{p.type}</td>
                          <td style={s.td}>{p.name}</td>
                          <td style={s.td}>{mbFromKB(p.memoryKB?.privateBytes ?? p.memoryKB?.workingSetSize)}</td>
                          <td style={s.td}>{mbFromKB(p.memoryKB?.peakWorkingSetSize)}</td>
                          <td style={s.td}>{p.cpuPercent != null ? `${p.cpuPercent.toFixed(1)}%` : "–"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}

              <div style={s.h}>PDF viewer</div>
              {!viewer && <p style={s.muted}>No PDF is open. Open one from the menu, then reopen Diagnostics.</p>}
              {viewer?.error && <p style={s.warn}>{viewer.error}</p>}
              {v && (
                <table style={s.table}><tbody>
                  <Row label="Document">{v.url ? decodeURIComponent(v.url.split("/").pop()) : "–"} ({v.docStatus})</Row>
                  <Row label="Page">{v.currentPage ?? "–"} / {v.numPages || "–"} · zoom {v.zoom != null ? `${Math.round(v.zoom * 100)}%` : "–"}</Row>
                  <Row label="Canvas">{v.canvas ? `${v.canvas.width}×${v.canvas.height} (${v.canvas.megapixels} MP) · DPR ${viewer.devicePixelRatio}` : "–"}</Row>
                  <Row label="Last render" warn={v.lastRender?.status === "error"}>
                    {v.lastRender ? `page ${v.lastRender.page}: ${v.lastRender.status}${v.lastRender.ms != null ? ` in ${v.lastRender.ms} ms` : ""}${v.lastRender.error ? ` – ${v.lastRender.error}` : ""}` : "–"}
                  </Row>
                  <Row label="Thumbnails rendered">{v.thumbnailsRendered ?? 0}</Row>
                  <Row label="Viewer JS heap">{viewer.jsHeap ? `${mb(viewer.jsHeap.usedBytes)} of ${mb(viewer.jsHeap.limitBytes)}` : "–"}</Row>
                  <Row label="Images failed to decode" warn={counters?.imageDecodeFailures > 0}>{counters?.imageDecodeFailures ?? 0}</Row>
                  <Row label="Images skipped (not ready)" warn={counters?.imagesNotReady > 0}>{counters?.imagesNotReady ?? 0}</Row>
                  <Row label="Render errors" warn={counters?.renderErrors > 0}>{counters?.renderErrors ?? 0}</Row>
                  <Row label="Thumbnail errors" warn={counters?.thumbnailErrors > 0}>{counters?.thumbnailErrors ?? 0}</Row>
                </tbody></table>
              )}

              {viewer?.log && (
                <>
                  <div style={s.h}>PDF viewer log ({viewer.log.length})</div>
                  {viewer.log.length === 0
                    ? <p style={s.muted}>No warnings or errors.</p>
                    : (
                      <div style={s.log}>
                        {viewer.log.slice(-50).reverse().map((e, i) => (
                          <div key={i}>{e.time.slice(11, 19)} [{e.source} {e.level}] {e.message}</div>
                        ))}
                      </div>
                    )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default DiagnosticsPanel;
