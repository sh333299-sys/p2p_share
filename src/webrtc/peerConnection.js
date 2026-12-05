// src/webrtc/peerConnection.js
// High-Speed Multi-Channel WebRTC File Streaming Engine

// 240 KB payload + 4 byte index = 245 764 bytes, still under the 256 KB
// SCTP maximum message size that Chromium (Android WebView) negotiates while
// nearly doubling the old 128 KB chunks. Bigger chunks mean fewer JS round
// trips and fewer SCTP/DTLS records per byte of file data.
const CHUNK_SIZE = 240 * 1024;
// Backpressure: stop feeding a lane once it queues HIGH bytes, resume when it
// drains below LOW. Keeping the queue modest keeps latency low without ever
// starving the SCTP send buffer.
const BUFFER_HIGH = 1024 * 1024;
const BUFFER_LOW = 512 * 1024;
const NUM_CHANNELS = 4; // default lanes for the single-connection (QR) path
const PREFETCH_CHUNKS = 8; // disk reads kept in flight ahead of the network
const MAX_PENDING_OPFS_WRITES = 24; // cap receiver disk-write backlog

// Every RTCPeerConnection owns one SCTP association and therefore one
// congestion window; all data channels inside a connection share it. Chromium
// caps a single association at roughly 40-50 Mbps regardless of the link, which
// is exactly the "5-6 MB/s on 5 GHz" ceiling. Opening several independent
// connections gives each stripe its own window, multiplying the aggregate.
// Four associations put the target ~20 MB/s within reach (4 x ~40 Mbps); the
// sender round-robins chunks across them so none sit idle.
export const PARALLEL_CONNECTIONS = 4;
export const CHANNELS_PER_CONNECTION = 2;

// Yield to the event loop without a timer. Background tabs throttle setTimeout
// to >=1 s, so using it between chunks/files stalled throughput whenever the
// user switched tabs. MessageChannel tasks are not timer-throttled.
function nextTask() {
  return new Promise((resolve) => {
    if (typeof MessageChannel === "undefined") {
      resolve();
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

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

// SENDER: Creates parallel DataChannels for high-speed multi-lane striping
export function setupDataChannel(peer, label = "p2p-transfer", callbacks = {}, numChannels = NUM_CHANNELS) {
  const channels = [];
  let openCount = 0;
  let hasTriggeredOpen = false;

  for (let i = 0; i < numChannels; i++) {
    // Unordered + reliable: every chunk carries its index and is reassembled
    // by index, so ordering buys nothing. Dropping it removes SCTP
    // head-of-line blocking — the single biggest throughput killer on a lossy
    // Wi-Fi/hotspot link, where one lost packet used to stall all lanes.
    const ch = peer.createDataChannel(`${label}-${i}`, {
      ordered: false
    });
    ch.binaryType = "arraybuffer";

    ch.onopen = () => {
      openCount++;
      ch.bufferedAmountLowThreshold = BUFFER_LOW;
      if (!hasTriggeredOpen) {
        hasTriggeredOpen = true;
        console.log(`Parallel DataChannels opening (${openCount}/${numChannels})`);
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

// RECEIVER: Shared file assembler for one or more peer connections.
//
// Several RTCPeerConnections are used on purpose: every PeerConnection has its
// own SCTP association and congestion window, while all data channels inside a
// single connection share one. All peers therefore feed the same assembler so
// chunks striped across several connections still rebuild a single file.
export function createReceiver(callbacks = {}) {
  const state = {
    activeFile: null,
    pendingChunks: [], // chunks can arrive before FILE_START on an unordered lane
    lastTime: Date.now(),
    lastBytes: 0,
    openCount: 0,
    openFired: false,
    lastProgressSentAt: 0,
    channels: []
  };

  function sendProgress(file, channel) {
    if (!file) return;
    const target =
      channel && channel.readyState === "open"
        ? channel
        : state.channels.find((c) => c && c.readyState === "open");
    if (!target) return;
    try {
      target.send(
        JSON.stringify({
          type: "PROGRESS",
          id: file.id,
          receivedBytes: file.receivedBytes
        })
      );
    } catch (e) {}
  }

  async function processChunkBuffer(buffer, channel) {
    const file = state.activeFile;
    if (!file || buffer.byteLength < 4) return;

    const view = new DataView(buffer);
    const chunkIndex = view.getUint32(0, false);
    // Zero-copy view of the payload (no per-chunk copy).
    const payload = new Uint8Array(buffer, 4);

    if (!file.chunks[chunkIndex]) {
      file.receivedChunksCount++;
      file.receivedBytes += payload.byteLength;

      // Stream directly to physical disk if OPFS writable is available.
      // Cap queued writes so a slow phone flash cannot balloon memory usage.
      if (file.opfsWritable) {
        file.chunks[chunkIndex] = true;
        const pos = chunkIndex * file.chunkSize;
        file.writePromises.push(
          file.opfsWritable.write({ type: "write", position: pos, data: payload }).catch(() => {})
        );
        if (file.writePromises.length >= MAX_PENDING_OPFS_WRITES) {
          await file.writePromises.shift();
        }
      } else {
        file.chunks[chunkIndex] = payload;
      }

      const now = Date.now();
      const deltaSec = (now - state.lastTime) / 1000;
      if (deltaSec >= 0.4) {
        file.lastSpeedMBps = (file.receivedBytes - state.lastBytes) / (1024 * 1024) / deltaSec;
        state.lastTime = now;
        state.lastBytes = file.receivedBytes;
      }
      const speedMBps = file.lastSpeedMBps || 0;

      const percent = Math.min(100, Math.round((file.receivedBytes / file.size) * 100));
      const remainingBytes = Math.max(0, file.size - file.receivedBytes);
      const eta = speedMBps > 0 ? Math.round(remainingBytes / (speedMBps * 1024 * 1024)) : 0;

      // Throttle UI progress updates to ~6 times/sec to keep receiver CPU free
      if (
        !file.lastProgressUpdate ||
        now - file.lastProgressUpdate >= 150 ||
        file.receivedChunksCount >= file.totalChunks
      ) {
        file.lastProgressUpdate = now;
        if (callbacks.onProgress) {
          callbacks.onProgress({
            id: file.id,
            name: file.name,
            receivedBytes: file.receivedBytes,
            totalBytes: file.size,
            percent,
            speedMBps: speedMBps.toFixed(1),
            eta
          });
        }
      }

      // Mirror real delivery progress back to the sender ~4 times/sec. Without
      // this the sender could only count bytes it had queued into SCTP and
      // would show 100% (and "done") while the receiver was still catching up.
      if (
        now - state.lastProgressSentAt >= 250 ||
        file.receivedChunksCount >= file.totalChunks
      ) {
        state.lastProgressSentAt = now;
        sendProgress(file, channel);
      }

      if (file.receivedChunksCount >= file.totalChunks) {
        await finishActiveFile();
      }
    }
  }

  function attach(peer) {
    peer.ondatachannel = (event) => {
      const channel = event.channel;
      channel.binaryType = "arraybuffer";
      state.channels.push(channel);

      channel.onopen = () => {
        state.openCount++;
        if (!state.openFired) {
          state.openFired = true;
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
              state.activeFile = {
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
                  state.activeFile.opfsHandle = await root.getFileHandle(tempName, { create: true });
                  state.activeFile.opfsWritable = await state.activeFile.opfsHandle.createWritable();
                }
              } catch (err) {
                console.warn("OPFS direct-to-disk unavailable, using RAM fallback:", err);
                state.activeFile.opfsWritable = null;
              }

              state.lastTime = Date.now();
              state.lastBytes = 0;
              state.lastProgressSentAt = 0;
              if (callbacks.onFileStart) callbacks.onFileStart(state.activeFile);

              // Handle zero-byte files cleanly
              if (state.activeFile.totalChunks === 0) {
                await finishActiveFile();
                return;
              }

              // Flush any chunks that arrived slightly ahead of FILE_START
              if (state.pendingChunks.length > 0) {
                const buffered = state.pendingChunks;
                state.pendingChunks = [];
                for (const item of buffered) {
                  await processChunkBuffer(item.data, item.channel);
                }
              }
            } else if (msg.type === "FILE_END" && state.activeFile) {
              if (state.activeFile.receivedChunksCount >= state.activeFile.totalChunks) {
                await finishActiveFile();
              } else {
                state.activeFile.endSignaled = true;
              }
            } else if (msg.type === "TRANSFER_DONE") {
              // Sent by the sender after the last file is acknowledged, so the
              // receiving screen can show a real "Complete" state too.
              if (callbacks.onAllDone) callbacks.onAllDone();
            }
          } catch (e) {
            console.error("Error parsing control message:", e);
          }
          return;
        }

        // 2. Handle Binary Data Chunks with 4-byte chunk index prefix
        if (event.data instanceof ArrayBuffer) {
          if (!state.activeFile) {
            state.pendingChunks.push({ data: event.data, channel });
            return;
          }
          await processChunkBuffer(event.data, channel);
        }
      };
    };
  }

  async function finishActiveFile() {
    const file = state.activeFile;
    if (!file || file.finished) return;
    file.finished = true;

    let blob = null;

    if (file.opfsWritable) {
      try {
        await Promise.all(file.writePromises);
        await file.opfsWritable.close();
        const diskFile = await file.opfsHandle.getFile();
        blob = diskFile.slice(0, file.size, file.mimeType);
      } catch (err) {
        console.warn("OPFS close failed, using memory fallback:", err);
      }
    }

    if (!blob) {
      blob = new Blob(
        file.chunks.filter(
          (c) => c instanceof ArrayBuffer || (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(c))
        ),
        { type: file.mimeType }
      );
    }

    const finishedId = file.id;
    const fileResult = {
      id: finishedId,
      name: file.name,
      size: file.size,
      blob: blob,
      url: URL.createObjectURL(blob)
    };
    if (callbacks.onFileComplete) callbacks.onFileComplete(fileResult);
    state.activeFile = null;

    // Acknowledge on every lane. Lanes are unordered for speed, so the next
    // file must not start until this one's tail chunks are safely written.
    for (const ch of state.channels) {
      if (ch && ch.readyState === "open") {
        try {
          ch.send(
            JSON.stringify({
              type: "FILE_DONE",
              id: finishedId,
              receivedBytes: file.receivedBytes,
              chunks: file.receivedChunksCount,
              totalChunks: file.totalChunks
            })
          );
        } catch (e) {}
      }
    }
  }

  return { attach, state, finishActiveFile };
}

// Backwards-compatible helper for the single-connection (QR) path.
export function listenForDataChannel(peer, callbacks = {}) {
  const receiver = createReceiver(callbacks);
  receiver.attach(peer);
  return receiver;
}

// SENDER: Creates offer & waits for ICE candidates
export async function createOffer(peer) {
  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForIceGathering(peer, 1800);
  return peer.localDescription;
}

// RECEIVER: Sets offer, creates answer & waits for ICE candidates
// The answer is sent over signaling (MQTT / QR), so it must stay small.
// The sender adds subnet probes on its side after receiving it.
export async function createAnswer(peer, offerSdp) {
  await peer.setRemoteDescription(offerSdp);
  const answer = await peer.createAnswer();
  await peer.setLocalDescription(answer);
  await waitForIceGathering(peer, 1800);
  return peer.localDescription;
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

// SENDER: Parallel multi-lane file streamer.
//
// The file is split into fixed CHUNK_SIZE slices. Reading with File.stream()
// looked faster but its read sizes are arbitrary (64 KB, 320 KB, 704 KB, ...),
// so the number of chunks actually sent did not match totalChunks in the
// header — large reads even exceeded the SCTP maximum message size. Fixed
// slices keep the index space exact, a small read-ahead hides disk latency,
// and each lane only receives more data when its send buffer drains, so we
// never pile megabytes of JavaScript queue on top of SCTP.
export async function sendFile(channels, file, onProgress, isCancelled = () => false) {
  // Keep every lane, including the ones still opening: parallel connections
  // finish ICE at different times, and sendFile is called as soon as the first
  // one is ready. `openChannels` re-filters on every pick, so late lanes are
  // pulled into the stripe automatically instead of sitting idle.
  const allChannels = (Array.isArray(channels) ? channels : [channels]).filter(Boolean);
  const openChannels = () => allChannels.filter((c) => c.readyState === "open");

  if (openChannels().length === 0) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        allChannels.forEach((c) => c.removeEventListener("open", finish));
        resolve();
      };
      const timer = setTimeout(finish, 8000);
      allChannels.forEach((c) => c.addEventListener("open", finish));
    });
  }

  if (openChannels().length === 0) {
    throw new Error("No open DataChannels available");
  }

  const controlChannel = openChannels()[0];
  const fileId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

  // The sender's own byte counter only measures what was queued into SCTP, and
  // SCTP can buffer several MB ahead of the wire. Displaying that made the
  // sending screen race to 100% while the phone was still receiving. The
  // receiver now mirrors its real delivered-byte count back via PROGRESS; the
  // sender displays that instead. `progressSink` is assigned below, once the
  // update function exists.
  let ackedBytes = 0;
  let gotFirstAck = false;
  let progressSink = null;
  const startedAt = Date.now();

  // Register the FILE_DONE listener before anything is sent. A zero-byte file
  // is acknowledged immediately after FILE_START, which is earlier than the
  // 15 ms metadata delay below, so attaching the listener at the end of the
  // transfer would miss the ack and stall for the full timeout.
  const donePromise = new Promise((resolve) => {
    let done = false;
    const onMessage = (event) => {
      if (typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data);
        if (!msg || msg.id !== fileId) return;

        if (msg.type === "PROGRESS" && typeof msg.receivedBytes === "number") {
          gotFirstAck = true;
          if (msg.receivedBytes > ackedBytes) {
            ackedBytes = Math.min(msg.receivedBytes, file.size);
            if (progressSink) progressSink(ackedBytes);
          }
        } else if (msg.type === "FILE_DONE") {
          gotFirstAck = true;
          if (typeof msg.receivedBytes === "number") {
            ackedBytes = Math.min(msg.receivedBytes, file.size);
            if (msg.receivedBytes < file.size) {
              console.warn(
                `Receiver acknowledged only ${msg.receivedBytes}/${file.size} bytes for ${file.name}`
              );
            }
          } else {
            // Older receiver: it only sends the id, so assume success.
            ackedBytes = file.size;
          }
          if (progressSink) progressSink(ackedBytes);
          finish();
        }
      } catch (e) {}
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      allChannels.forEach((c) => c.removeEventListener("message", onMessage));
      resolve();
    };
    const timer = setTimeout(finish, 60000);
    allChannels.forEach((c) => c.addEventListener("message", onMessage));
  });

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

  // Let the FILE_START control frame hit the wire before the chunk flood. A
  // MessageChannel task is not throttled in background tabs the way setTimeout
  // is; the receiver also buffers chunks that arrive early, so one macrotask of
  // yielding is enough.
  await nextTask();

  let sentBytes = 0;
  let lastTime = Date.now();
  let lastBytes = 0;
  let lastSpeedMBps = 0;

  // Round-robin across every lane, skipping any that are above the high-water
  // mark. Chrome hands send()'d bytes to SCTP almost immediately, so
  // `bufferedAmount` frequently reads ~0 on every lane. Picking the "least
  // buffered" lane therefore kept returning lane 0, and every chunk ran over a
  // single SCTP association — the ~40-50 Mbps / 5 MB/s ceiling. Rotating the
  // cursor guarantees each association is fed even when bufferedAmount is 0.
  let laneCursor = 0;
  const pickLane = () => {
    const open = openChannels();
    if (open.length === 0) throw new Error("DataChannel closed during transfer");
    for (let i = 0; i < open.length; i++) {
      const lane = open[laneCursor % open.length];
      laneCursor = (laneCursor + 1) % open.length;
      if (lane.bufferedAmount <= BUFFER_HIGH) return lane;
    }
    // Every lane is backed up: return the least queued so the caller can drain.
    let best = open[0];
    for (let i = 1; i < open.length; i++) {
      if (open[i].bufferedAmount < best.bufferedAmount) best = open[i];
    }
    return best;
  };

  // Resolve as soon as any lane drains below its low-water mark (or after a
  // short fallback, in case the event is missed).
  const waitForDrain = () =>
    new Promise((resolve) => {
      const open = openChannels();
      if (open.length === 0) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        open.forEach((c) => c.removeEventListener("bufferedamountlow", finish));
        resolve();
      };
      const timer = setTimeout(finish, 25);
      open.forEach((c) => c.addEventListener("bufferedamountlow", finish));
    });

  const updateProgress = (bytes) => {
    const now = Date.now();
    // Never report a negative speed when switching from the queued-bytes
    // fallback to the receiver's (smaller) delivered-byte count.
    if (bytes < lastBytes) {
      lastBytes = bytes;
      lastTime = now;
      lastSpeedMBps = 0;
    }
    const deltaSec = (now - lastTime) / 1000;
    if (deltaSec >= 0.4) {
      lastSpeedMBps = (bytes - lastBytes) / (1024 * 1024) / deltaSec;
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

  progressSink = updateProgress;

  // 2. Fixed-size disk reads with a small look-ahead, sent in order.
  const reads = [];
  let readIndex = 0;
  const startRead = () => {
    if (readIndex >= totalChunks) return;
    const index = readIndex++;
    const start = index * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, file.size);
    reads.push(file.slice(start, end).arrayBuffer().then((buf) => ({ index, buf })));
  };
  for (let i = 0; i < Math.min(PREFETCH_CHUNKS, totalChunks); i++) startRead();

  while (reads.length > 0) {
    if (isCancelled()) throw new Error("Transfer cancelled by user");

    const { index, buf } = await reads.shift();
    startRead();

    let lane = pickLane();
    if (lane.bufferedAmount > BUFFER_HIGH) {
      await waitForDrain();
      lane = pickLane();
    }

    // 4-byte big-endian chunk index followed by the payload.
    const packet = new Uint8Array(4 + buf.byteLength);
    new DataView(packet.buffer).setUint32(0, index, false);
    packet.set(new Uint8Array(buf), 4);
    lane.send(packet.buffer);

    sentBytes += buf.byteLength;
    // Fallback only: if the receiver does not report delivery progress (an
    // older build), show queued bytes rather than staying at 0%.
    if (!gotFirstAck && Date.now() - startedAt > 2000) updateProgress(sentBytes);
  }

  // 3. Send finish control packet, then wait for the receiver to confirm the
  // file is fully written. Lanes are unordered, so starting the next file
  // before this one's tail chunks land would mix their indexes together.
  controlChannel.send(JSON.stringify({ type: "FILE_END", id: fileId }));
  await donePromise;
}

// Reports the path the live connection actually took. This is more than a
// cosmetic badge: when a phone is acting as a hotspot, its WebRTC stack can
// answer on the carrier interface instead of the hotspot interface, so the
// transfer silently runs laptop -> internet -> mobile network at ~45 Mbps
// instead of over the local 5 GHz link. The candidate types and RTT let the UI
// warn about that.
export async function getConnectionDetails(peer) {
  if (!peer || typeof peer.getStats !== "function") return null;
  try {
    const stats = await peer.getStats();
    let pair = null;
    let transport = null;

    stats.forEach((report) => {
      if (report.type === "transport") {
        transport = report;
        if (report.selectedCandidatePairId) {
          pair = stats.get(report.selectedCandidatePairId) || pair;
        }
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
    const localType = (local && local.candidateType) || "unknown";
    const remoteType = (remote && remote.candidateType) || "unknown";
    const protocol = String((local && local.protocol) || (remote && remote.protocol) || "udp").toLowerCase();
    const localAddress = (local && (local.address || local.ip)) || "";
    const remoteAddress = (remote && (remote.address || remote.ip)) || "";
    const relayed = localType === "relay" || remoteType === "relay";

    // Classify by the addresses, not just the candidate type. A peer-reflexive
    // (prflx) candidate is NOT automatically an internet path: the hotspot
    // subnet probe in this file deliberately creates a prflx pair on the local
    // /24, and Chromium reports host candidates as mDNS `*.local` names. The
    // old type-only check flagged those local links (most often on the phone)
    // as "Via internet (slow)" even though every byte stayed on the hotspot.
    const localMdns = /\.local$/i.test(localAddress);
    const remoteMdns = /\.local$/i.test(remoteAddress);
    const localPrivate = isPrivateIpv4(localAddress);
    const remotePrivate = isPrivateIpv4(remoteAddress);
    const sameSubnet =
      localPrivate && remotePrivate && subnetOf(localAddress) === subnetOf(remoteAddress);
    const localV6 = /^(fe80:|f[cd][0-9a-f]{2}:)/i.test(localAddress);
    const remoteV6 = /^(fe80:|f[cd][0-9a-f]{2}:)/i.test(remoteAddress);
    const onLocalLink =
      sameSubnet ||
      (localV6 && remoteV6) ||
      (localMdns && (remoteMdns || remotePrivate)) ||
      (remoteMdns && localPrivate);
    const viaInternet = relayed || !onLocalLink;
    const rtt =
      typeof pair.currentRoundTripTime === "number" ? Math.round(pair.currentRoundTripTime * 1000) : null;

    return {
      relayed,
      viaInternet,
      localType,
      remoteType,
      localAddress,
      remoteAddress,
      protocol,
      rttMs: rtt,
      bytesSent: transport ? transport.bytesSent : pair.bytesSent,
      bytesReceived: transport ? transport.bytesReceived : pair.bytesReceived
    };
  } catch (e) {
    return null;
  }
}
