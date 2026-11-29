// src/webrtc/peerConnection.js
// Handles WebRTC PeerConnection, DataChannel, backpressure streaming, and file reconstruction

const CHUNK_SIZE = 128 * 1024; // 128 KB per chunk (2x throughput, low CPU overhead)
const BUFFER_THRESHOLD = 4 * 1024 * 1024; // 4 MB backpressure threshold for maximum Wi-Fi saturation

const rtcConfig = {
  // Empty iceServers prevents hanging on Google STUN when offline on a mobile hotspot
  iceServers: []
};

export function createPeerConnection() {
  const peer = new RTCPeerConnection(rtcConfig);
  return peer;
}

// SENDER: Creates data channel with binaryType 'arraybuffer'
export function setupDataChannel(peer, label = "p2p-transfer", callbacks = {}) {
  const channel = peer.createDataChannel(label, {
    ordered: true
  });
  channel.binaryType = "arraybuffer";

  channel.onopen = () => {
    console.log("DataChannel open on sender");
    if (callbacks.onOpen) callbacks.onOpen(channel);
  };

  channel.onclose = () => {
    console.log("DataChannel closed on sender");
    if (callbacks.onClose) callbacks.onClose();
  };

  channel.onerror = (err) => {
    console.error("DataChannel error:", err);
    if (callbacks.onError) callbacks.onError(err);
  };

  return channel;
}

// RECEIVER: Listens for incoming data channel
export function listenForDataChannel(peer, callbacks = {}) {
  peer.ondatachannel = (event) => {
    const channel = event.channel;
    channel.binaryType = "arraybuffer";

    channel.onopen = () => {
      console.log("DataChannel open on receiver");
      if (callbacks.onOpen) callbacks.onOpen(channel);
    };

    channel.onclose = () => {
      console.log("DataChannel closed on receiver");
      if (callbacks.onClose) callbacks.onClose();
    };

    channel.onerror = (err) => {
      console.error("DataChannel error on receiver:", err);
      if (callbacks.onError) callbacks.onError(err);
    };

    let activeFile = null;
    let lastTime = Date.now();
    let lastBytes = 0;

    channel.onmessage = (event) => {
      if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "FILE_START") {
            activeFile = {
              id: msg.id,
              name: msg.name,
              size: msg.size,
              mimeType: msg.mimeType || "application/octet-stream",
              totalChunks: msg.totalChunks,
              chunks: [],
              receivedBytes: 0,
              startTime: Date.now()
            };
            lastTime = Date.now();
            lastBytes = 0;
            if (callbacks.onFileStart) callbacks.onFileStart(activeFile);
          } else if (msg.type === "FILE_END" && activeFile) {
            // File completed
            const blob = new Blob(activeFile.chunks, { type: activeFile.mimeType });
            const fileResult = {
              id: activeFile.id,
              name: activeFile.name,
              size: activeFile.size,
              blob: blob,
              url: URL.createObjectURL(blob)
            };
            if (callbacks.onFileComplete) callbacks.onFileComplete(fileResult);
            activeFile = null;
          }
        } catch (e) {
          console.error("Error parsing control message:", e);
        }
      } else if (event.data instanceof ArrayBuffer && activeFile) {
        // Binary chunk received
        activeFile.chunks.push(event.data);
        activeFile.receivedBytes += event.data.byteLength;

        const now = Date.now();
        const deltaSec = (now - lastTime) / 1000;
        let speedMBps = 0;
        if (deltaSec >= 0.5) {
          speedMBps = ((activeFile.receivedBytes - lastBytes) / (1024 * 1024)) / deltaSec;
          lastTime = now;
          lastBytes = activeFile.receivedBytes;
        }

        const percent = Math.min(100, Math.round((activeFile.receivedBytes / activeFile.size) * 100));
        const remainingBytes = Math.max(0, activeFile.size - activeFile.receivedBytes);
        const eta = speedMBps > 0 ? Math.round(remainingBytes / (speedMBps * 1024 * 1024)) : 0;

        // Throttle React progress updates to ~6 times/sec to prevent freezing the JS thread
        if (!activeFile.lastProgressUpdate || (now - activeFile.lastProgressUpdate) >= 150 || activeFile.receivedBytes >= activeFile.size) {
          activeFile.lastProgressUpdate = now;
          if (callbacks.onProgress) {
            callbacks.onProgress({
              id: activeFile.id,
              name: activeFile.name,
              receivedBytes: activeFile.receivedBytes,
              totalBytes: activeFile.size,
              percent,
              speedMBps: speedMBps.toFixed(1),
              eta
            });
          }
        }
      }
    };
  };
}

// SENDER: Creates offer & waits for ICE candidates (fast local gathering)
export async function createOffer(peer) {
  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForIceGathering(peer, 600);
  return peer.localDescription;
}

// RECEIVER: Sets offer, creates answer & waits for ICE candidates
export async function createAnswer(peer, offerSdp) {
  await peer.setRemoteDescription(offerSdp);
  const answer = await peer.createAnswer();
  await peer.setLocalDescription(answer);
  await waitForIceGathering(peer, 600);
  return peer.localDescription;
}

// SENDER: Accepts answer from receiver
export async function acceptAnswer(peer, answerSdp) {
  await peer.setRemoteDescription(answerSdp);
}

// Helper: Waits for ICE gathering with timeout so offline Wi-Fi doesn't hang
function waitForIceGathering(peer, timeoutMs = 600) {
  return new Promise((resolve) => {
    if (peer.iceGatheringState === "complete") {
      return resolve();
    }

    let timer = null;
    const checkState = () => {
      if (peer.iceGatheringState === "complete") {
        if (timer) clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", checkState);
        resolve();
      }
    };

    peer.addEventListener("icegatheringstatechange", checkState);

    timer = setTimeout(() => {
      peer.removeEventListener("icegatheringstatechange", checkState);
      resolve();
    }, timeoutMs);
  });
}

// SENDER: High-speed file streamer with backpressure management
export async function sendFile(channel, file, onProgress, isCancelled = () => false) {
  if (channel.readyState !== "open") {
    throw new Error("Data channel is not open");
  }

  const fileId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

  // 1. Send metadata header
  const meta = {
    type: "FILE_START",
    id: fileId,
    name: file.name,
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    totalChunks,
    chunkSize: CHUNK_SIZE
  };
  channel.send(JSON.stringify(meta));

  channel.bufferedAmountLowThreshold = BUFFER_THRESHOLD;

  let offset = 0;
  let sentBytes = 0;
  let lastTime = Date.now();
  let lastBytes = 0;

  const waitBufferDrained = () => {
    if (channel.bufferedAmount <= BUFFER_THRESHOLD) return Promise.resolve();
    return new Promise((resolve) => {
      const handler = () => {
        channel.removeEventListener("bufferedamountlow", handler);
        resolve();
      };
      channel.addEventListener("bufferedamountlow", handler);
    });
  };

  const updateProgress = (bytesTransferred) => {
    const now = Date.now();
    const deltaSec = (now - lastTime) / 1000;
    let speedMBps = 0;
    if (deltaSec >= 0.5) {
      speedMBps = ((bytesTransferred - lastBytes) / (1024 * 1024)) / deltaSec;
      lastTime = now;
      lastBytes = bytesTransferred;
    }

    const percent = Math.min(100, Math.round((bytesTransferred / file.size) * 100));
    const remainingBytes = Math.max(0, file.size - bytesTransferred);
    const eta = speedMBps > 0 ? Math.round(remainingBytes / (speedMBps * 1024 * 1024)) : 0;

    // Smooth ~6 updates/sec to prevent UI thread starvation
    if (!file.lastProgressUpdate || (now - file.lastProgressUpdate) >= 150 || bytesTransferred >= file.size) {
      file.lastProgressUpdate = now;
      if (onProgress) {
        onProgress({
          id: fileId,
          name: file.name,
          sentBytes: bytesTransferred,
          totalBytes: file.size,
          percent,
          speedMBps: speedMBps.toFixed(1),
          eta
        });
      }
    }
  };

  // 2. High-speed direct streaming (ReadableStream with zero-copy Uint8Array)
  if (typeof file.stream === "function") {
    const reader = file.stream().getReader();
    try {
      while (true) {
        if (isCancelled()) {
          reader.cancel();
          throw new Error("Transfer cancelled by user");
        }
        await waitBufferDrained();

        const { done, value } = await reader.read();
        if (done) break;

        if (value.byteLength <= CHUNK_SIZE) {
          channel.send(value);
          sentBytes += value.byteLength;
          updateProgress(sentBytes);
        } else {
          for (let i = 0; i < value.byteLength; i += CHUNK_SIZE) {
            await waitBufferDrained();
            const sub = value.subarray(i, i + CHUNK_SIZE);
            channel.send(sub);
            sentBytes += sub.byteLength;
            updateProgress(sentBytes);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    // Fallback: 128 KB chunk slicing
    while (offset < file.size) {
      if (isCancelled()) throw new Error("Transfer cancelled by user");
      await waitBufferDrained();

      const chunkBlob = file.slice(offset, offset + CHUNK_SIZE);
      const buffer = await chunkBlob.arrayBuffer();
      channel.send(buffer);

      offset += CHUNK_SIZE;
      sentBytes = Math.min(file.size, offset);
      updateProgress(sentBytes);
    }
  }

  // 3. Send finish packet
  channel.send(JSON.stringify({ type: "FILE_END", id: fileId }));
}