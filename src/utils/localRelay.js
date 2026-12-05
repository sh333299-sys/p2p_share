// src/utils/localRelay.js
// Automatic Local Wi-Fi TCP fallback when WebRTC UDP is blocked by Firewall or Hotspot isolation

const RELAY_CHUNK_SIZE = 512 * 1024; // 512 KB chunks for fast local HTTP/TCP streaming

export async function isLocalRelayAvailable(code) {
  if (!code) return false;
  try {
    const res = await fetch(`/api/room/${code}/relay/meta`);
    if (!res.ok) return false;
    // A static host (Vercel/GitHub Pages) answers unknown paths with its SPA
    // index.html, which also has status 200. Only trust a real relay server:
    // the dev/preview endpoint returns JSON shaped like { current: ... }.
    const data = await res.json().catch(() => null);
    return Boolean(data && typeof data === "object" && "current" in data);
  } catch (e) {
    return false;
  }
}

export async function sendFileViaRelay(code, file, onProgress, isCancelled = () => false) {
  const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const totalChunks = Math.ceil(file.size / RELAY_CHUNK_SIZE);

  const startRes = await fetch(`/api/room/${code}/relay/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || "application/octet-stream",
      totalChunks
    })
  });
  if (!startRes.ok) throw new Error("Local TCP relay unavailable");

  let offset = 0;
  let chunkIndex = 0;
  let lastTime = Date.now();
  let lastBytes = 0;
  let lastSpeedMBps = 0;

  while (offset < file.size) {
    if (isCancelled()) throw new Error("Transfer cancelled by user");

    const blob = file.slice(offset, offset + RELAY_CHUNK_SIZE);
    const buffer = await blob.arrayBuffer();

    const chunkRes = await fetch(`/api/room/${code}/relay/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Chunk-Index": String(chunkIndex)
      },
      body: buffer
    });

    if (!chunkRes.ok) throw new Error("Relay chunk upload failed");
    const status = await chunkRes.json();

    // Backpressure: pause briefly if receiver hasn't drained buffered chunks yet
    if (status.buffered >= 16) {
      await new Promise((r) => setTimeout(r, 60));
    }

    offset += buffer.byteLength;
    chunkIndex++;

    const now = Date.now();
    const deltaSec = (now - lastTime) / 1000;
    if (deltaSec >= 0.4) {
      lastSpeedMBps = ((offset - lastBytes) / (1024 * 1024)) / deltaSec;
      lastTime = now;
      lastBytes = offset;
    }

    const percent = Math.min(100, Math.round((offset / file.size) * 100));
    const remaining = Math.max(0, file.size - offset);
    const eta = lastSpeedMBps > 0 ? Math.round(remaining / (lastSpeedMBps * 1024 * 1024)) : 0;

    if (onProgress) {
      onProgress({
        id: fileId,
        name: file.name,
        sentBytes: offset,
        totalBytes: file.size,
        percent,
        speedMBps: lastSpeedMBps.toFixed(1),
        eta
      });
    }
  }

  await fetch(`/api/room/${code}/relay/end`, { method: "POST" });
}

export function startRelayReceiver(code, callbacks = {}, isCancelled = () => false) {
  let stopped = false;
  const completedIds = new Set();

  const runLoop = async () => {
    while (!stopped && !isCancelled()) {
      try {
        const res = await fetch(`/api/room/${code}/relay/meta`);
        if (!res.ok) break;
        const { current } = await res.json();

        if (current && !completedIds.has(current.id)) {
          if (callbacks.onFileStart) callbacks.onFileStart(current);

          const chunks = [];
          let receivedBytes = 0;
          let lastTime = Date.now();
          let lastBytes = 0;
          let lastSpeedMBps = 0;

          for (let i = 0; i < current.totalChunks; i++) {
            if (stopped || isCancelled()) return;

            let chunkBuffer = null;
            while (!chunkBuffer && !stopped && !isCancelled()) {
              const cRes = await fetch(`/api/room/${code}/relay/chunk/${i}`);
              if (cRes.ok) {
                chunkBuffer = await cRes.arrayBuffer();
              } else {
                await new Promise((r) => setTimeout(r, 35));
              }
            }
            if (!chunkBuffer) return;

            chunks.push(chunkBuffer);
            receivedBytes += chunkBuffer.byteLength;

            const now = Date.now();
            const deltaSec = (now - lastTime) / 1000;
            if (deltaSec >= 0.4) {
              lastSpeedMBps = ((receivedBytes - lastBytes) / (1024 * 1024)) / deltaSec;
              lastTime = now;
              lastBytes = receivedBytes;
            }

            const percent =
              current.size === 0 ? 100 : Math.min(100, Math.round((receivedBytes / current.size) * 100));
            const remaining = Math.max(0, current.size - receivedBytes);
            const eta = lastSpeedMBps > 0 ? Math.round(remaining / (lastSpeedMBps * 1024 * 1024)) : 0;

            if (callbacks.onProgress) {
              callbacks.onProgress({
                id: current.id,
                name: current.name,
                receivedBytes,
                totalBytes: current.size,
                percent,
                speedMBps: lastSpeedMBps.toFixed(1),
                eta
              });
            }
          }

          const blob = new Blob(chunks, { type: current.mimeType || "application/octet-stream" });
          completedIds.add(current.id);

          if (callbacks.onFileComplete) {
            callbacks.onFileComplete({
              id: current.id,
              name: current.name,
              size: current.size,
              blob,
              url: URL.createObjectURL(blob)
            });
          }
        }
      } catch (e) {}

      await new Promise((r) => setTimeout(r, 250));
    }
  };

  runLoop();

  return () => {
    stopped = true;
  };
}
