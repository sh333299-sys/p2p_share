// src/webrtc/peerConnection.js
// High-Speed Multi-Channel WebRTC File Streaming Engine

const CHUNK_SIZE = 128 * 1024; // 128 KB per chunk
const BUFFER_THRESHOLD = 4 * 1024 * 1024; // 4 MB backpressure threshold per channel
const NUM_CHANNELS = 4; // 4 Parallel DataChannels for multi-core network striping

// --- ICE configuration -------------------------------------------------------
// STUN lets peers discover their public address. TURN is the only way to connect
// when a firewall / CGNAT blocks direct UDP: the relay is tried automatically,
// in the same ICE round, so the user never has to do anything.
// Configure once per deployment with VITE_TURN_URLS / VITE_TURN_USERNAME /
// VITE_TURN_CREDENTIAL (comma-separated URLs allowed).
const TURN_URLS = String(import.meta.env.VITE_TURN_URLS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const TURN_USERNAME = String(import.meta.env.VITE_TURN_USERNAME || "");
const TURN_CREDENTIAL = String(import.meta.env.VITE_TURN_CREDENTIAL || "");

export const TURN_AVAILABLE = TURN_URLS.length > 0 && Boolean(TURN_USERNAME) && Boolean(TURN_CREDENTIAL);

function buildIceServers() {
  const servers = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }
  ];
  if (TURN_AVAILABLE) {
    servers.push({
      urls: TURN_URLS,
      username: TURN_USERNAME,
      credential: TURN_CREDENTIAL
    });
  }
  return servers;
}

const rtcConfig = {
  iceServers: buildIceServers(),
  iceCandidatePoolSize: 2
};

export function createPeerConnection(onStateChange) {
  const peer = new RTCPeerConnection(rtcConfig);

  if (onStateChange) {
    peer.oniceconnectionstatechange = () => {
      onStateChange(peer.iceConnectionState);
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState) {
        onStateChange(peer.connectionState);
      }
    };
  }

  return peer;
}

// Checks whether an SDP contains a real private IPv4 host candidate (not hidden behind .local mDNS)
export function hasRealLocalIp(sdpObj) {
  if (!sdpObj || !sdpObj.sdp) return false;
  const lines = sdpObj.sdp.split("\n");
  for (const line of lines) {
    if (line.includes("a=candidate:") && line.includes(" typ host")) {
      if (/\b(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)\b/.test(line)) {
        return true;
      }
    }
  }
  return false;
}

// Briefly requests camera permission so the browser/WebView exposes real 192.168.x.x local IPs instead of .local mDNS
export async function unlockLocalIpPermission() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return false;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    stream.getTracks().forEach((track) => track.stop());
    return true;
  } catch (err) {
    console.warn("Permission not granted for local IP unlock:", err);
    return false;
  }
}

// SENDER: Creates 4 parallel DataChannels for high-speed multi-lane striping
export function setupDataChannel(peer, label = "p2p-transfer", callbacks = {}) {
  const channels = [];
  let openCount = 0;
  let hasTriggeredOpen = false;

  for (let i = 0; i < NUM_CHANNELS; i++) {
    const ch = peer.createDataChannel(`${label}-${i}`, {
      ordered: true
    });
    ch.binaryType = "arraybuffer";

    ch.onopen = () => {
      openCount++;
      ch.bufferedAmountLowThreshold = BUFFER_THRESHOLD;
      if (!hasTriggeredOpen) {
        hasTriggeredOpen = true;
        console.log(`Parallel DataChannels opening (${openCount}/${NUM_CHANNELS})`);
        if (callbacks.onOpen) callbacks.onOpen(channels);
      }
    };

    ch.onclose = () => {
      console.log(`DataChannel ${i} closed`);
      if (callbacks.onClose) callbacks.onClose();
    };

    ch.onerror = (err) => {
      console.error(`DataChannel ${i} error:`, err);
      if (callbacks.onError) callbacks.onError(err);
    };

    channels.push(ch);
  }

  return channels;
}

// RECEIVER: Listens for incoming parallel data channels with Direct-to-Disk OPFS Streaming
export function listenForDataChannel(peer, callbacks = {}) {
  let activeFile = null;
  let pendingChunks = []; // Buffer chunks if a parallel lane delivers before FILE_START
  let lastTime = Date.now();
  let lastBytes = 0;
  let openCount = 0;
  const receivedChannels = [];

  async function processChunkBuffer(buffer) {
    if (!activeFile || buffer.byteLength < 4) return;

    const view = new DataView(buffer);
    const chunkIndex = view.getUint32(0, false);
    const payload = buffer.slice(4);

    if (!activeFile.chunks[chunkIndex]) {
      activeFile.receivedChunksCount++;
      activeFile.receivedBytes += payload.byteLength;

      // Stream directly to physical disk if OPFS writable is available
      if (activeFile.opfsWritable) {
        activeFile.chunks[chunkIndex] = true;
        const pos = chunkIndex * activeFile.chunkSize;
        activeFile.writePromises.push(
          activeFile.opfsWritable.write({ type: "write", position: pos, data: payload }).catch(() => {})
        );
      } else {
        activeFile.chunks[chunkIndex] = payload;
      }

      const now = Date.now();
      const deltaSec = (now - lastTime) / 1000;
      if (deltaSec >= 0.4) {
        activeFile.lastSpeedMBps = ((activeFile.receivedBytes - lastBytes) / (1024 * 1024)) / deltaSec;
        lastTime = now;
        lastBytes = activeFile.receivedBytes;
      }
      const speedMBps = activeFile.lastSpeedMBps || 0;

      const percent = Math.min(100, Math.round((activeFile.receivedBytes / activeFile.size) * 100));
      const remainingBytes = Math.max(0, activeFile.size - activeFile.receivedBytes);
      const eta = speedMBps > 0 ? Math.round(remainingBytes / (speedMBps * 1024 * 1024)) : 0;

      // Throttle UI progress updates to ~6 times/sec to keep receiver CPU free
      if (
        !activeFile.lastProgressUpdate ||
        now - activeFile.lastProgressUpdate >= 150 ||
        activeFile.receivedChunksCount >= activeFile.totalChunks
      ) {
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

      if (activeFile.receivedChunksCount >= activeFile.totalChunks) {
        await finishActiveFile();
      }
    }
  }

  peer.ondatachannel = (event) => {
    const channel = event.channel;
    channel.binaryType = "arraybuffer";
    receivedChannels.push(channel);

    channel.onopen = () => {
      openCount++;
      if (openCount === 1) {
        console.log("Receiver DataChannels connected");
        if (callbacks.onOpen) callbacks.onOpen(channel);
      }
    };

    channel.onclose = () => {
      if (callbacks.onClose) callbacks.onClose();
    };

    channel.onerror = (err) => {
      if (callbacks.onError) callbacks.onError(err);
    };

    channel.onmessage = async (event) => {
      // 1. Handle JSON Control Messages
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
              chunkSize: msg.chunkSize || CHUNK_SIZE,
              chunks: new Array(msg.totalChunks),
              receivedChunksCount: 0,
              receivedBytes: 0,
              startTime: Date.now(),
              lastProgressUpdate: 0,
              opfsHandle: null,
              opfsWritable: null,
              writePromises: []
            };

            try {
              if (typeof navigator !== "undefined" && navigator.storage && navigator.storage.getDirectory) {
                const root = await navigator.storage.getDirectory();
                const tempName = `p2p_${Date.now()}_${msg.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
                activeFile.opfsHandle = await root.getFileHandle(tempName, { create: true });
                activeFile.opfsWritable = await activeFile.opfsHandle.createWritable();
              }
            } catch (err) {
              console.warn("OPFS direct-to-disk unavailable, using RAM fallback:", err);
              activeFile.opfsWritable = null;
            }

            lastTime = Date.now();
            lastBytes = 0;
            if (callbacks.onFileStart) callbacks.onFileStart(activeFile);

            // Handle zero-byte files cleanly
            if (activeFile.totalChunks === 0) {
              await finishActiveFile();
              return;
            }

            // Flush any chunks that arrived slightly ahead of FILE_START
            if (pendingChunks.length > 0) {
              const buffered = pendingChunks;
              pendingChunks = [];
              for (const buf of buffered) {
                await processChunkBuffer(buf);
              }
            }
          } else if (msg.type === "FILE_END" && activeFile) {
            if (activeFile.receivedChunksCount >= activeFile.totalChunks) {
              await finishActiveFile();
            } else {
              activeFile.endSignaled = true;
            }
          }
        } catch (e) {
          console.error("Error parsing control message:", e);
        }
        return;
      }

      // 2. Handle Binary Data Chunks with 4-byte chunk index prefix
      if (event.data instanceof ArrayBuffer) {
        if (!activeFile) {
          pendingChunks.push(event.data);
          return;
        }
        await processChunkBuffer(event.data);
      }
    };
  };

  async function finishActiveFile() {
    if (!activeFile || activeFile.finished) return;
    activeFile.finished = true;

    let blob = null;

    if (activeFile.opfsWritable) {
      try {
        await Promise.all(activeFile.writePromises);
        await activeFile.opfsWritable.close();
        const diskFile = await activeFile.opfsHandle.getFile();
        blob = diskFile.slice(0, activeFile.size, activeFile.mimeType);
      } catch (err) {
        console.warn("OPFS close failed, using memory fallback:", err);
      }
    }

    if (!blob) {
      blob = new Blob(
        activeFile.chunks.filter((c) => c instanceof ArrayBuffer),
        { type: activeFile.mimeType }
      );
    }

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
}

// SENDER: Creates offer & waits for ICE candidates
export async function createOffer(peer) {
  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForIceGathering(peer, 1800);
  return peer.localDescription;
}

// RECEIVER: Sets offer, creates answer & waits for ICE candidates
export async function createAnswer(peer, offerSdp) {
  await peer.setRemoteDescription(offerSdp);
  const answer = await peer.createAnswer();
  await peer.setLocalDescription(answer);
  await waitForIceGathering(peer, 1800);
  return augmentLocalDescription(peer, offerSdp);
}

// SENDER: Accepts answer from receiver
export async function acceptAnswer(peer, answerSdp) {
  await peer.setRemoteDescription(augmentRemoteDescription(peer, answerSdp));
}

// --- Hotspot address discovery ----------------------------------------------
// When a phone is the Wi-Fi hotspot, Android binds the WebView's WebRTC sockets
// to the cellular network, so the phone advertises its carrier address instead
// of its hotspot address (10.x / 192.168.x). The laptop can never reach that.
// Fix without any relay: probe the local /24 on the peer's ICE port, so the
// real hotspot interface answers. Only used when no candidate is already on
// the same subnet, so normal router Wi-Fi is untouched.
const PRIVATE_IP_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const isPrivateIpv4 = (addr) => /^\d{1,3}(\.\d{1,3}){3}$/.test(addr) && PRIVATE_IP_RE.test(addr);
const subnetOf = (ip) => ip.split(".").slice(0, 3).join(".");

function parseHostCandidates(sdp) {
  const lines = sdp.match(/^a=candidate:.*$/gm) || [];
  return lines
    .map((line) => {
      const m = line.match(/^a=candidate:(\S+) (\d+) (udp|tcp) (\d+) (\S+) (\d+) typ (\w+)/);
      if (!m || m[7] !== "host") return null;
      return { component: m[2], proto: m[3], priority: Number(m[4]), address: m[5], port: m[6] };
    })
    .filter(Boolean);
}

function withSubnetProbes(sdp, subnet, ports, skipAddresses) {
  const probes = [];
  for (const port of ports) {
    for (let i = 1; i <= 254; i++) {
      const ip = `${subnet}.${i}`;
      if (skipAddresses.has(ip)) continue;
      probes.push(`a=candidate:probe${i}-${port} 1 udp 2113937151 ${ip} ${port} typ host generation 0`);
    }
  }
  if (probes.length === 0) return sdp;

  const block = probes.join("\r\n") + "\r\n";
  if (sdp.includes("a=end-of-candidates")) {
    return sdp.replace("a=end-of-candidates", block + "a=end-of-candidates");
  }
  return sdp.replace(/\s*$/, "\r\n") + block;
}

function augmentRemoteDescription(peer, remote) {
  if (!remote || !remote.sdp || !peer.localDescription) return remote;

  const localIp = parseHostCandidates(peer.localDescription.sdp)
    .map((c) => c.address)
    .find(isPrivateIpv4);
  if (!localIp) return remote;

  const subnet = subnetOf(localIp);
  const remoteHosts = parseHostCandidates(remote.sdp);
  if (remoteHosts.length === 0) return remote;
  if (remoteHosts.some((c) => isPrivateIpv4(c.address) && subnetOf(c.address) === subnet)) return remote;

  const ports = [...new Set(remoteHosts.map((c) => c.port))].slice(0, 3);
  return { type: remote.type, sdp: withSubnetProbes(remote.sdp, subnet, ports, new Set([localIp])) };
}

// RECEIVER: advertises hotspot-interface probes for its own ICE ports, using the
// subnet learned from the sender's offer.
function augmentLocalDescription(peer, remoteOffer) {
  const local = peer.localDescription;
  if (!local || !local.sdp || !remoteOffer || !remoteOffer.sdp) return local;

  const remoteIp = parseHostCandidates(remoteOffer.sdp)
    .map((c) => c.address)
    .find(isPrivateIpv4);
  const localHosts = parseHostCandidates(local.sdp);
  if (!remoteIp || localHosts.length === 0) return local;

  const subnet = subnetOf(remoteIp);
  if (localHosts.some((c) => isPrivateIpv4(c.address) && subnetOf(c.address) === subnet)) return local;

  const ports = [...new Set(localHosts.map((c) => c.port))].slice(0, 3);
  const ownPrivate = new Set(localHosts.map((c) => c.address).filter(isPrivateIpv4));
  return { type: local.type, sdp: withSubnetProbes(local.sdp, subnet, ports, ownPrivate) };
}

function waitForIceGathering(peer, timeoutMs = 800) {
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

// SENDER: Parallel 4-Channel Multi-Lane File Streamer
export async function sendFile(channels, file, onProgress, isCancelled = () => false) {
  const channelList = (Array.isArray(channels) ? channels : [channels]).filter(
    (c) => c && c.readyState === "open"
  );

  if (channelList.length === 0) {
    throw new Error("No open DataChannels available");
  }

  const controlChannel = channelList[0];
  const fileId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

  // 1. Send metadata header on control channel
  const meta = {
    type: "FILE_START",
    id: fileId,
    name: file.name,
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    totalChunks,
    chunkSize: CHUNK_SIZE
  };
  controlChannel.send(JSON.stringify(meta));

  // Yield briefly so FILE_START arrives ahead of parallel chunks
  await new Promise((r) => setTimeout(r, 15));

  let sentBytes = 0;
  let lastTime = Date.now();
  let lastBytes = 0;
  let lastSpeedMBps = 0;

  // Helper: Find open channel with least buffer backlog
  const getOptimalChannel = async () => {
    while (true) {
      if (isCancelled()) throw new Error("Transfer cancelled by user");

      const openChannels = (Array.isArray(channels) ? channels : [channels]).filter(
        (c) => c && c.readyState === "open"
      );
      if (openChannels.length === 0) {
        throw new Error("DataChannel closed during transfer");
      }

      let best = openChannels[0];
      for (let i = 1; i < openChannels.length; i++) {
        if (openChannels[i].bufferedAmount < best.bufferedAmount) {
          best = openChannels[i];
        }
      }

      if (best.bufferedAmount <= BUFFER_THRESHOLD) {
        return best;
      }

      await new Promise((resolve) => {
        let resolved = false;
        const handler = () => {
          if (!resolved) {
            resolved = true;
            openChannels.forEach((c) => c.removeEventListener("bufferedamountlow", handler));
            resolve();
          }
        };
        openChannels.forEach((c) => c.addEventListener("bufferedamountlow", handler));
        setTimeout(handler, 100);
      });
    }
  };

  const updateProgress = (bytes) => {
    const now = Date.now();
    const deltaSec = (now - lastTime) / 1000;
    if (deltaSec >= 0.4) {
      lastSpeedMBps = ((bytes - lastBytes) / (1024 * 1024)) / deltaSec;
      lastTime = now;
      lastBytes = bytes;
    }
    const speedMBps = lastSpeedMBps;

    const percent = file.size === 0 ? 100 : Math.min(100, Math.round((bytes / file.size) * 100));
    const remainingBytes = Math.max(0, file.size - bytes);
    const eta = speedMBps > 0 ? Math.round(remainingBytes / (speedMBps * 1024 * 1024)) : 0;

    if (!file.lastProgressUpdate || now - file.lastProgressUpdate >= 150 || bytes >= file.size) {
      file.lastProgressUpdate = now;
      if (onProgress) {
        onProgress({
          id: fileId,
          name: file.name,
          sentBytes: bytes,
          totalBytes: file.size,
          percent,
          speedMBps: speedMBps.toFixed(1),
          eta
        });
      }
    }
  };

  // Helper: Pack chunk index + payload into one zero-copy binary buffer
  const sendIndexedChunk = async (chunkIndex, rawChunk) => {
    const targetChannel = await getOptimalChannel();
    const packet = new Uint8Array(4 + rawChunk.byteLength);
    const view = new DataView(packet.buffer);
    view.setUint32(0, chunkIndex, false);
    packet.set(rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk), 4);
    targetChannel.send(packet.buffer);

    sentBytes += rawChunk.byteLength;
    updateProgress(sentBytes);
  };

  // 2. High-speed disk streaming with ReadableStream
  if (typeof file.stream === "function") {
    const reader = file.stream().getReader();
    let currentChunkIndex = 0;

    try {
      while (true) {
        if (isCancelled()) {
          reader.cancel();
          throw new Error("Transfer cancelled by user");
        }

        const { done, value } = await reader.read();
        if (done) break;

        if (value.byteLength <= CHUNK_SIZE) {
          await sendIndexedChunk(currentChunkIndex++, value);
        } else {
          for (let offset = 0; offset < value.byteLength; offset += CHUNK_SIZE) {
            const sub = value.subarray(offset, Math.min(offset + CHUNK_SIZE, value.byteLength));
            await sendIndexedChunk(currentChunkIndex++, sub);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    let offset = 0;
    let chunkIndex = 0;
    while (offset < file.size) {
      if (isCancelled()) throw new Error("Transfer cancelled by user");

      const chunkBlob = file.slice(offset, offset + CHUNK_SIZE);
      const buffer = await chunkBlob.arrayBuffer();
      await sendIndexedChunk(chunkIndex++, new Uint8Array(buffer));

      offset += CHUNK_SIZE;
    }
  }

  // 3. Send finish control packet
  controlChannel.send(JSON.stringify({ type: "FILE_END", id: fileId }));
}

// Reports whether the live connection is direct (same Wi-Fi) or relayed,
// so the UI can tell the user what is happening without any jargon.
export async function getConnectionRoute(peer) {
  if (!peer || typeof peer.getStats !== "function") return null;
  try {
    const stats = await peer.getStats();
    let pair = null;

    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        pair = stats.get(report.selectedCandidatePairId) || pair;
      }
    });
    if (!pair) {
      stats.forEach((report) => {
        if (
          report.type === "candidate-pair" &&
          report.state === "succeeded" &&
          (report.nominated || report.selected)
        ) {
          pair = report;
        }
      });
    }
    if (!pair) return null;

    const local = pair.localCandidateId ? stats.get(pair.localCandidateId) : null;
    const remote = pair.remoteCandidateId ? stats.get(pair.remoteCandidateId) : null;
    const candidateType = (local && local.candidateType) || (remote && remote.candidateType) || "unknown";
    const protocol = String((local && local.protocol) || (remote && remote.protocol) || "udp").toLowerCase();

    return { candidateType, protocol, relayed: candidateType === "relay" };
  } catch (e) {
    return null;
  }
}
