// src/components/QRScanner.jsx
import React, { useEffect, useRef, useState } from "react";
import { Html5Qrcode } from "html5-qrcode";

export default function QRScanner({ onScanSuccess, title, subtitle, embedded = false }) {
  const [activeTab, setActiveTab] = useState("camera"); // 'camera' | 'paste'
  const [manualCode, setManualCode] = useState("");
  const [cameraError, setCameraError] = useState(null);
  const scannerRef = useRef(null);
  const isStartedRef = useRef(false);
  const onScanRef = useRef(onScanSuccess);

  useEffect(() => {
    onScanRef.current = onScanSuccess;
  }, [onScanSuccess]);

  useEffect(() => {
    if (activeTab !== "camera") return;

    let mounted = true;
    setCameraError(null);
    const elementId = "qr-reader-box";
    const element = document.getElementById(elementId);
    if (element) {
      element.innerHTML = "";
    }

    const scanner = new Html5Qrcode(elementId);
    scannerRef.current = scanner;

    const scanConfig = {
      fps: 10,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        const minEdge = Math.min(viewfinderWidth, viewfinderHeight);
        const size = Math.max(140, Math.min(250, Math.floor(minEdge * 0.72)));
        return { width: size, height: size };
      }
    };

    const handleDecoded = (decodedText) => {
      if (mounted) {
        mounted = false;
        if (isStartedRef.current) {
          isStartedRef.current = false;
          scanner
            .stop()
            .catch(() => {})
            .finally(() => {
              onScanRef.current(decodedText);
            });
        } else {
          onScanRef.current(decodedText);
        }
      }
    };

    const startWithCamera = async () => {
      try {
        await scanner.start({ facingMode: "environment" }, scanConfig, handleDecoded, () => {});
        if (mounted) {
          isStartedRef.current = true;
        } else {
          scanner.stop().catch(() => {});
        }
      } catch (firstErr) {
        // Fallback: enumerate cameras and try the first available one (laptop webcams / some Android WebViews)
        try {
          const cameras = await Html5Qrcode.getCameras();
          if (cameras && cameras.length > 0 && mounted) {
            const backCam =
              cameras.find((c) => /back|rear|environment/i.test(c.label)) || cameras[0];
            await scanner.start(backCam.id, scanConfig, handleDecoded, () => {});
            if (mounted) {
              isStartedRef.current = true;
            } else {
              scanner.stop().catch(() => {});
            }
            return;
          }
          throw firstErr;
        } catch (err) {
          console.warn("Camera start failed:", err);
          if (mounted) {
            setCameraError(
              "Camera unavailable or permission denied. Please grant camera permission in app settings or paste the code below."
            );
            setActiveTab("paste");
          }
        }
      }
    };

    startWithCamera();

    return () => {
      mounted = false;
      if (scannerRef.current && isStartedRef.current) {
        isStartedRef.current = false;
        scannerRef.current.stop().catch(() => {});
      }
    };
  }, [activeTab]);

  const handleManualSubmit = (e) => {
    e.preventDefault();
    if (manualCode.trim()) {
      if (scannerRef.current && isStartedRef.current) {
        isStartedRef.current = false;
        scannerRef.current.stop().catch(() => {});
      }
      onScanRef.current(manualCode.trim());
    }
  };

  return (
    <div className={embedded ? "qr-embedded" : "card qr-scanner-card"}>
      {title && <h2 className="card-title">{title}</h2>}
      {subtitle && <p className="card-subtitle">{subtitle}</p>}

      {/* Mode toggle tabs */}
      <div className="scanner-tabs">
        <button
          type="button"
          className={`btn btn-sm ${activeTab === "camera" ? "btn-primary" : "btn-secondary"}`}
          onClick={() => setActiveTab("camera")}
        >
          📷 Use Camera
        </button>
        <button
          type="button"
          className={`btn btn-sm ${activeTab === "paste" ? "btn-primary" : "btn-secondary"}`}
          onClick={() => setActiveTab("paste")}
        >
          📋 Paste Code Directly
        </button>
      </div>

      {activeTab === "camera" && (
        <>
          <div className="scanner-container">
            <div id="qr-reader-box" className="scanner-viewbox"></div>
          </div>
          {cameraError && <div className="alert-warning">{cameraError}</div>}
        </>
      )}

      {/* Manual Paste Form */}
      <form onSubmit={handleManualSubmit} style={{ marginTop: activeTab === "camera" ? "16px" : "8px" }}>
        <label className="text-muted" style={{ fontSize: "13px" }}>
          {activeTab === "paste"
            ? "Paste the code copied from the other device:"
            : "Or paste connection code:"}
        </label>
        <div className="input-group">
          <input
            type="text"
            className="input-field"
            placeholder="Paste code here (starts with c:)..."
            value={manualCode}
            onChange={(e) => setManualCode(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={!manualCode.trim()}>
            Connect
          </button>
        </div>
      </form>
    </div>
  );
}
