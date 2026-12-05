// src/components/LanShare.jsx
import React, { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { formatBytes } from "./FilePicker";

function fallbackCopy(text) {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.top = "-9999px";
    document.body.appendChild(area);
    area.focus();
    area.select();
    document.execCommand("copy");
    document.body.removeChild(area);
    return true;
  } catch (e) {
    return false;
  }
}

export default function LanShare({ info, status, files = [], onStop }) {
  const [copied, setCopied] = useState(false);

  const url = (info && info.url) || (status && status.url) || "";
  const urls =
    (info && Array.isArray(info.urls) && info.urls.length ? info.urls : null) ||
    (status && Array.isArray(status.urls) ? status.urls : []);
  const totalBytes =
    (status && status.totalBytes) || files.reduce((sum, file) => sum + (file.size || 0), 0);
  const sentBytes = (status && status.sentBytes) || 0;
  const percent = totalBytes > 0 ? Math.min(100, (sentBytes / totalBytes) * 100) : 0;
  const speedMBps = (status && status.speedMBps) || 0;
  const list = status && Array.isArray(status.files) && status.files.length ? status.files : files;

  const copy = async () => {
    if (!url) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        ok = true;
      }
    } catch (e) {
      ok = false;
    }
    if (!ok) ok = fallbackCopy(url);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div className="card lan-share-card">
      <h2 className="card-title">⚡ Fast Wi-Fi Transfer</h2>
      <p className="card-subtitle">
        On the other device, join the same Wi-Fi or hotspot, then open this link or scan the code:
      </p>

      <div className="lan-url-box">
        <code className="lan-url">{url || "Starting server…"}</code>
        <button type="button" className="btn btn-secondary btn-sm" onClick={copy} disabled={!url}>
          {copied ? "✓ Copied" : "📋 Copy"}
        </button>
      </div>

      {url && (
        <div className="qr-container">
          <div className="qr-box">
            <QRCodeSVG
              value={url}
              size={220}
              level="M"
              includeMargin={true}
              bgColor="#ffffff"
              fgColor="#111827"
              style={{ width: "100%", height: "auto", maxWidth: "220px", display: "block" }}
            />
          </div>
        </div>
      )}

      <div className="lan-progress">
        <div className="lan-progress-row">
          <span>
            {formatBytes(sentBytes)} / {formatBytes(totalBytes)}
          </span>
          <span className="lan-speed">{speedMBps.toFixed(1)} MB/s</span>
        </div>
        <div className="lan-bar">
          <span style={{ width: `${percent}%` }} />
        </div>
        <div className="lan-progress-percent">{Math.round(percent)}%</div>
      </div>

      {list.length > 0 && (
        <div className="file-list-container">
          <div className="file-list-header">
            <span>Files ({list.length})</span>
            <span className="text-muted">{formatBytes(totalBytes)}</span>
          </div>
          <ul className="file-list">
            {list.map((file, index) => {
              const filePercent =
                file.size > 0 ? Math.min(100, ((file.sent || 0) / file.size) * 100) : 0;
              return (
                <li key={file.id || `${file.name}-${index}`} className="file-item lan-file-item">
                  <div className="file-info">
                    <span className="file-name">{file.name}</span>
                    <span className="file-size">
                      {formatBytes(file.size || 0)}
                      {filePercent > 0 ? ` • ${Math.round(filePercent)}%` : ""}
                    </span>
                    <div className="lan-bar lan-bar-small">
                      <span style={{ width: `${filePercent}%` }} />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {urls.length > 1 && (
        <details className="lan-alt">
          <summary>Other addresses</summary>
          <ul>
            {urls.map((candidate) => (
              <li key={candidate}>
                <code>{candidate}</code>
              </li>
            ))}
          </ul>
        </details>
      )}

      <p className="text-muted lan-hint">
        Keep this screen open while sharing. The other device does not need the app — just a browser.
      </p>

      <button type="button" className="btn btn-ghost full-width" onClick={onStop}>
        Stop sharing
      </button>
    </div>
  );
}
