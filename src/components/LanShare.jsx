// src/components/LanShare.jsx
import React, { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { formatBytes } from "./FilePicker";
import { openNetworkSettings } from "../native/lanServer";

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

const KIND_LABELS = {
  hotspot: "Hotspot",
  usb: "USB tethering",
  wifi: "Wi-Fi",
  ethernet: "Ethernet",
  lan: "LAN"
};

export default function LanShare({ info, status, files = [], version, onStop }) {
  const [copied, setCopied] = useState(false);
  const [selectedUrl, setSelectedUrl] = useState(null);

  // Prefer the live status: when USB tethering is switched on, the plugin
  // re-ranks the interfaces and promotes the USB address, and this screen
  // (plus the QR code) should follow it without a restart.
  const urls =
    (info && Array.isArray(info.urls) && info.urls.length ? info.urls : null) ||
    (status && Array.isArray(status.urls) ? status.urls : []);
  const links =
    (status && Array.isArray(status.links) && status.links.length ? status.links : null) ||
    (info && Array.isArray(info.links) && info.links.length ? info.links : null) ||
    urls.map((candidate) => ({ url: candidate }));
  // A manual pick wins, unless that interface disappeared.
  const pickedUrl =
    selectedUrl && links.some((link) => link.url === selectedUrl) ? selectedUrl : null;
  const url = pickedUrl || (status && status.url) || (info && info.url) || "";
  const primary = links.find((link) => link.url === url) || links[0] || {};
  const usbLink = links.find((link) => link.kind === "usb");
  const usbIsPrimary = Boolean(usbLink && primary.kind === "usb");
  const showUsbHint = !usbLink && primary.kind !== "usb";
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

      {links.length > 1 && (
        <div className="lan-link-choices">
          <span className="text-muted">Share via:</span>
          {links.map((link) => (
            <button
              key={link.url}
              type="button"
              className={`lan-choice${link.url === url ? " is-active" : ""}`}
              onClick={() => setSelectedUrl(link.url)}
            >
              {KIND_LABELS[link.kind] || "LAN"}
            </button>
          ))}
        </div>
      )}

      <div className="lan-url-box">
        <span className="lan-kind">{KIND_LABELS[primary.kind] || "LAN"}</span>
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

      {usbLink && !usbIsPrimary && (
        <p className="text-muted lan-hint">
          ⚡ Faster link available: <strong>USB tethering</strong> at <code>{usbLink.url}</code>.
          Open that address on the connected computer.
        </p>
      )}

      {usbIsPrimary && (
        <p className="text-muted lan-hint">
          ✅ Using <strong>USB tethering</strong> — the fastest, most stable link.
        </p>
      )}

      {showUsbHint && (
        <div className="lan-usb-tip">
          <strong>⚡ Want 20+ MB/s?</strong> A 2.4 GHz hotspot tops out around 4–5 MB/s. Plug the
          phone into the computer, turn on <strong>USB tethering</strong>, and this screen switches
          to the fast USB address automatically. For Wi-Fi, set the hotspot band to{" "}
          <strong>5 GHz</strong>.
          <button
            type="button"
            className="btn btn-secondary btn-sm lan-settings-btn"
            onClick={() => openNetworkSettings("tether")}
          >
            Open hotspot &amp; USB settings
          </button>
        </div>
      )}

      {links.length > 1 && (
        <details className="lan-alt">
          <summary>Other addresses</summary>
          <ul>
            {links.map((link) => (
              <li key={link.url}>
                <span className="lan-kind">{KIND_LABELS[link.kind] || "LAN"}</span>{" "}
                <code>{link.url}</code>
              </li>
            ))}
          </ul>
        </details>
      )}

      <p className="text-muted lan-hint">
        Keep this screen open while sharing. The other device does not need the app — just a browser.
        The receiver page now checks the link automatically and tells you when the hotspot itself is
        the bottleneck.
      </p>

      {version && <p className="text-muted lan-build">Build v{version}</p>}

      <button type="button" className="btn btn-ghost full-width" onClick={onStop}>
        Stop sharing
      </button>
    </div>
  );
}
