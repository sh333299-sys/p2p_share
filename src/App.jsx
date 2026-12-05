// src/App.jsx
/* global __APP_VERSION__, __BUILD_NUMBER__ */
import React, { useState, useRef, useEffect } from "react";
import QRDisplay from "./components/QRDisplay";
import QRScanner from "./components/QRScanner";
import FilePicker from "./components/FilePicker";
import TransferProgress from "./components/TransferProgress";
import {
  createPeerConnection,
  setupDataChannel,
  listenForDataChannel,
  createOffer,
  createAnswer,
  acceptAnswer,
  sendFile,
  hasRealLocalIp,
  unlockLocalIpPermission,
  TURN_AVAILABLE,
  getConnectionRoute
} from "./webrtc/peerConnection";
import { compressData, decompressData } from "./utils/compression";
import {
  isLocalRelayAvailable,
  sendFileViaRelay,
  startRelayReceiver
} from "./utils/localRelay";

const CURRENT_VERSION = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "1.0.0";
const CURRENT_BUILD = typeof __BUILD_NUMBER__ !== "undefined" ? __BUILD_NUMBER__ : 0;
const IS_NATIVE_APP =
  typeof window !== "undefined" &&
  Boolean(
    (window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform()) ||
      CURRENT_BUILD > 0
  );
const REPO_RELEASES_API = "https://api.github.com/repos/sh333299-sys/p2p_share/releases/latest";
const REPO_RELEASES_PAGE = "https://github.com/sh333299-sys/p2p_share/releases/latest";

export default function App() {
  const [role, setRole] = useState(null); // 'send' | 'receive' | null
  const [step, setStep] = useState(null); // sender: 'pick_files' | 'show_code' | 'transferring'
                                          // receiver: 'enter_code' | 'show_answer' | 'transferring'

  const [files, setFiles] = useState([]);
  const [roomCode, setRoomCode] = useState(null);
  const [inputCode, setInputCode] = useState("");
  const [isJoining, setIsJoining] = useState(false);
  const [offerCode, setOfferCode] = useState(null);
  const [answerCode, setAnswerCode] = useState(null);
  const [isConnected, setIsConnected] = useState(false);
  const [linkFailed, setLinkFailed] = useState(false);
  const [linkRoute, setLinkRoute] = useState(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [useScanner, setUseScanner] = useState(false);

  const [currentTransfer, setCurrentTransfer] = useState(null);
  const [completedFiles, setCompletedFiles] = useState([]);
  const [isFinished, setIsFinished] = useState(false);

  // In-app update state
  const [updateInfo, setUpdateInfo] = useState(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateNote, setUpdateNote] = useState("");

  const peerRef = useRef(null);
  const channelRef = useRef(null);
  const pollTimerRef = useRef(null);
  const eventSourceRef = useRef(null);
  const linkWatchdogRef = useRef(null);
  const cancelTransferRef = useRef(false);
  const wakeLockRef = useRef(null);
  const isConnectedRef = useRef(false);
  const activeRoomCodeRef = useRef(null);
  const roleRef = useRef(null);
  const filesRef = useRef([]);
  const relayActiveRef = useRef(false);
  const stopRelayRef = useRef(null);

  const requestWakeLock = async () => {
    try {
      if ("wakeLock" in navigator && !wakeLockRef.current) {
        wakeLockRef.current = await navigator.wakeLock.request("screen");
      }
    } catch (e) {
      console.log("WakeLock unavailable:", e);
    }
  };

  const releaseWakeLock = () => {
    if (wakeLockRef.current) {
      wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }
  };

  const clearPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (eventSourceRef.current) {
      try {
        eventSourceRef.current.close();
      } catch (e) {}
      eventSourceRef.current = null;
    }
    if (linkWatchdogRef.current) {
      clearTimeout(linkWatchdogRef.current);
      linkWatchdogRef.current = null;
    }
    if (stopRelayRef.current) {
      stopRelayRef.current();
      stopRelayRef.current = null;
    }
  };

  const closeChannels = () => {
    if (channelRef.current) {
      if (Array.isArray(channelRef.current)) {
        channelRef.current.forEach((c) => {
          try {
            c.close();
          } catch (e) {}
        });
      } else {
        try {
          channelRef.current.close();
        } catch (e) {}
      }
      channelRef.current = null;
    }
  };

  // Silent background check for APK updates (only inside the Android app)
  const checkForUpdates = async (manual = false) => {
    if (!IS_NATIVE_APP) {
      if (manual) setUpdateNote("Web version automatically stays up to date.");
      return;
    }
    if (manual) {
      setCheckingUpdate(true);
      setUpdateNote("");
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(REPO_RELEASES_API, { signal: controller.signal });
      clearTimeout(timer);

      if (!res.ok) {
        if (manual) setUpdateNote("Could not check for updates right now.");
        return;
      }

      const rel = await res.json();
      const match = rel.tag_name && rel.tag_name.match(/(\d+)$/);
      const latestBuild = match ? Number(match[1]) : 0;
      const apkAsset = rel.assets && rel.assets.find((a) => a.name && a.name.endsWith(".apk"));
      const downloadUrl = apkAsset ? apkAsset.browser_download_url : rel.html_url;

      if (latestBuild > CURRENT_BUILD && downloadUrl) {
        setUpdateInfo({
          version: `1.0.${latestBuild}`,
          buildNumber: latestBuild,
          downloadUrl,
          releaseUrl: rel.html_url
        });
        if (manual) setUpdateNote(`Update v1.0.${latestBuild} is available!`);
      } else if (manual) {
        setUpdateNote(`You are up to date (v${CURRENT_VERSION}).`);
      }
    } catch (e) {
      if (manual) {
        setUpdateNote("Offline — connect to internet only when checking for updates.");
      }
    } finally {
      if (manual) setCheckingUpdate(false);
    }
  };

  useEffect(() => {
    checkForUpdates(false);
    return () => {
      releaseWakeLock();
      clearPolling();
      closeChannels();
      if (peerRef.current) {
        try {
          peerRef.current.close();
        } catch (e) {}
      }
    };
  }, []);

  const resetAll = () => {
    releaseWakeLock();
    clearPolling();
    closeChannels();
    if (peerRef.current) {
      try {
        peerRef.current.close();
      } catch (e) {}
    }
    peerRef.current = null;
    cancelTransferRef.current = false;
    isConnectedRef.current = false;
    activeRoomCodeRef.current = null;
    roleRef.current = null;
    filesRef.current = [];
    relayActiveRef.current = false;

    setRole(null);
    setStep(null);
    setFiles([]);
    setRoomCode(null);
    setInputCode("");
    setIsJoining(false);
    setOfferCode(null);
    setAnswerCode(null);
    setIsConnected(false);
    setLinkFailed(false);
    setLinkRoute(null);
    setStatusMessage("");
    setUseScanner(false);
    setCurrentTransfer(null);
    setCompletedFiles([]);
    setIsFinished(false);
  };

  const tryLocalRelayFallback = async () => {
    // The local TCP relay is served by the dev/preview server only; inside the
    // installed app or a static deploy there is no such endpoint, so skip it
    // instead of showing a fallback that can never work.
    if (IS_NATIVE_APP) return false;

    const code = activeRoomCodeRef.current;
    if (!code || relayActiveRef.current || isConnectedRef.current) return false;

    const available = await isLocalRelayAvailable(code);
    if (!available) return false;

    relayActiveRef.current = true;
    isConnectedRef.current = true;
    setLinkFailed(false);
    setIsConnected(true);
    clearPolling();
    closeChannels();
    requestWakeLock();

    if (roleRef.current === "send") {
      setStep("transferring");
      setStatusMessage("Direct UDP blocked — switched to Local Wi-Fi TCP! Sending files...");
      cancelTransferRef.current = false;
      const sendList = filesRef.current;

      for (let i = 0; i < sendList.length; i++) {
        if (cancelTransferRef.current) break;
        const file = sendList[i];
        try {
          await sendFileViaRelay(
            code,
            file,
            (progress) => setCurrentTransfer(progress),
            () => cancelTransferRef.current
          );
          setCompletedFiles((prev) => [
            ...prev,
            { name: file.name, size: file.size, id: `${Date.now()}-${i}` }
          ]);
        } catch (err) {
          console.error("Relay send error:", err);
          setStatusMessage("Transfer interrupted.");
          break;
        }
      }
      setIsFinished(true);
      setStatusMessage("All files sent successfully!");
    } else if (roleRef.current === "receive") {
      setStep("transferring");
      setStatusMessage("Direct UDP blocked — switched to Local Wi-Fi TCP! Receiving files...");
      stopRelayRef.current = startRelayReceiver(
        code,
        {
          onFileStart: (fileMeta) => {
            setCurrentTransfer({
              name: fileMeta.name,
              totalBytes: fileMeta.size,
              percent: 0,
              speedMBps: "0.0",
              eta: 0
            });
          },
          onProgress: (progress) => setCurrentTransfer(progress),
          onFileComplete: (completed) => {
            setCompletedFiles((prev) => [...prev, completed]);
            setCurrentTransfer(null);
            const a = document.createElement("a");
            a.href = completed.url;
            a.download = completed.name;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
          }
        },
        () => cancelTransferRef.current
      );
    }
    return true;
  };

  const describeRoute = async () => {
    const route = await getConnectionRoute(peerRef.current);
    if (!route) return;
    setLinkRoute(route.relayed ? "relay" : "direct");
  };

  const handlePeerStateChange = async (state) => {
    if (relayActiveRef.current) return;
    if (state === "checking" || state === "connecting") {
      setLinkFailed(false);
      setStatusMessage("Connecting to the other device…");
    } else if (state === "connected" || state === "completed") {
      setLinkFailed(false);
      describeRoute();
    } else if (state === "failed") {
      const switched = await tryLocalRelayFallback();
      if (switched) return;

      const localIpOk = peerRef.current && hasRealLocalIp(peerRef.current.localDescription);
      setLinkFailed(!localIpOk);
      setStatusMessage(
        localIpOk
          ? TURN_AVAILABLE
            ? "Couldn't reach the other device. Connect both devices to the same Wi-Fi, or make sure both are online so the relay can connect them."
            : "Couldn't reach the other device. Connect both devices to the same Wi-Fi network and try again."
          : "This browser is hiding its Wi-Fi address. Tap 'Unlock Local Wi-Fi' below, then try again."
      );
    } else if (state === "disconnected" && isConnectedRef.current) {
      setStatusMessage("Peer disconnected.");
    }
  };

  const handleUnlockAndRetry = async () => {
    setStatusMessage("Requesting permission to unlock local Wi-Fi IP...");
    const granted = await unlockLocalIpPermission();
    clearPolling();
    closeChannels();
    if (peerRef.current) {
      try {
        peerRef.current.close();
      } catch (e) {}
      peerRef.current = null;
    }
    setLinkFailed(false);

    if (!granted) {
      setStatusMessage(
        "Permission denied. Please allow Camera access in browser/app settings, or set Windows Wi-Fi to Private."
      );
      return;
    }

    if (role === "send") {
      proceedToGenerateOffer();
    } else if (role === "receive") {
      setStep("enter_code");
      setStatusMessage("Local Wi-Fi IP unlocked! Enter the sender's new 4-digit code to connect.");
    }
  };

  // ==================== SENDER FLOW ====================
  const startSenderFlow = () => {
    roleRef.current = "send";
    setRole("send");
    setStep("pick_files");
  };

  const proceedToGenerateOffer = async () => {
    if (files.length === 0) return;
    filesRef.current = files;
    roleRef.current = "send";
    setStep("show_code");
    setStatusMessage("Generating 4-digit code...");

    try {
      const peer = createPeerConnection(handlePeerStateChange);
      peerRef.current = peer;

      const channels = setupDataChannel(peer, "p2p-transfer", {
        onOpen: (openChannels) => {
          clearPolling();
          isConnectedRef.current = true;
          setIsConnected(true);
          setStatusMessage("Connected! Sending files...");
          requestWakeLock();
          describeRoute();
          startSendingFiles(openChannels);
        },
        onClose: () => {
          isConnectedRef.current = false;
          setIsConnected(false);
          setStatusMessage("Connection closed.");
        },
        onError: (err) => {
          console.error("Sender channel error:", err);
          setStatusMessage("Transfer error occurred.");
        }
      });
      channelRef.current = channels;

      const offer = await createOffer(peer);
      const compressed = await compressData(offer);
      setOfferCode(compressed);

      // Generate 4-digit code immediately so UI is instant
      const code = Math.floor(1000 + Math.random() * 9000).toString();
      activeRoomCodeRef.current = code;
      setRoomCode(code);
      setStatusMessage(`Pairing Code: ${code} — Waiting for receiver...`);

      // Broadcast offer to local signaling server (if running npm run dev/preview)
      fetch("/api/room/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, offer })
      }).catch(() => {});

      // Broadcast offer to public pub-sub fallback (works across APK & Vercel)
      fetch(`https://ntfy.sh/p2p_share_${code}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "OFFER", offer })
      }).catch(() => {});

      startPollingForAnswer(code);
    } catch (err) {
      console.error("Offer generation failed:", err);
      setStatusMessage("Failed to initialize connection.");
    }
  };

  const startPollingForAnswer = (code) => {
    clearPolling();
    let answerHandled = false;

    const processAnswer = async (answer) => {
      if (answerHandled || !peerRef.current || !answer) return;
      answerHandled = true;
      clearPolling();
      try {
        setStatusMessage("Receiver found! Establishing direct Wi-Fi link...");
        await acceptAnswer(peerRef.current, answer);

        linkWatchdogRef.current = setTimeout(() => {
          if (!isConnectedRef.current) {
            setStatusMessage(
              "Still connecting... Make sure both devices are on the same Wi-Fi or Mobile Hotspot."
            );
          }
        }, 10000);
      } catch (err) {
        console.error("acceptAnswer failed:", err);
        answerHandled = false;
        setStatusMessage("Handshake error. Please cancel and try again.");
      }
    };

    // 1. Live SSE stream via ntfy.sh (instant when online)
    try {
      if (typeof EventSource !== "undefined") {
        const es = new EventSource(`https://ntfy.sh/p2p_share_${code}/json?since=all`);
        eventSourceRef.current = es;
        es.onmessage = (e) => {
          try {
            const data = JSON.parse(e.data);
            if (!data.message) return;
            const payload = JSON.parse(data.message);
            if (payload.type === "ANSWER" && payload.answer) {
              processAnswer(payload.answer);
            }
          } catch (err) {}
        };
      }
    } catch (e) {}

    // 2. Active polling fallback (local server + ntfy.sh poll) so dropped SSE never stalls
    pollTimerRef.current = setInterval(async () => {
      if (answerHandled) return;

      // Check local Vite server
      try {
        const res = await fetch(`/api/room/${code}`);
        if (res.ok) {
          const room = await res.json();
          if (room.answer) {
            await processAnswer(room.answer);
            return;
          }
        }
      } catch (e) {}

      // Check ntfy.sh poll
      try {
        const pubRes = await fetch(`https://ntfy.sh/p2p_share_${code}/json?poll=1&since=all`);
        if (pubRes.ok) {
          const rawText = await pubRes.text();
          const lines = rawText.trim().split("\n");
          for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i]) continue;
            try {
              const item = JSON.parse(lines[i]);
              if (!item.message) continue;
              const payload = JSON.parse(item.message);
              if (payload.type === "ANSWER" && payload.answer) {
                await processAnswer(payload.answer);
                return;
              }
            } catch (e) {}
          }
        }
      } catch (e) {}
    }, 1000);
  };

  const handleAnswerScanned = async (scannedCode) => {
    try {
      clearPolling();
      setStatusMessage("Connecting to receiver...");
      const answer = await decompressData(scannedCode);
      await acceptAnswer(peerRef.current, answer);
    } catch (err) {
      console.error("Failed to process receiver answer:", err);
      setStatusMessage("Invalid QR Code. Please scan the receiver's code again.");
    }
  };

  const startSendingFiles = async (channels) => {
    setStep("transferring");
    cancelTransferRef.current = false;

    for (let i = 0; i < files.length; i++) {
      if (cancelTransferRef.current) break;
      const file = files[i];

      try {
        await sendFile(
          channels,
          file,
          (progress) => {
            setCurrentTransfer(progress);
          },
          () => cancelTransferRef.current
        );

        setCompletedFiles((prev) => [
          ...prev,
          { name: file.name, size: file.size, id: `${Date.now()}-${i}` }
        ]);
      } catch (e) {
        console.error("Error sending file:", file.name, e);
        setStatusMessage("Transfer interrupted.");
        break;
      }
    }

    setIsFinished(true);
    setStatusMessage("All files sent successfully!");
  };

  // ==================== RECEIVER FLOW ====================
  const startReceiverFlow = () => {
    roleRef.current = "receive";
    setRole("receive");
    setStep("enter_code");
    setStatusMessage("Enter the 4-digit code shown on the sender's screen");
  };

  const handleConnectWithCode = async (e) => {
    e.preventDefault();
    const code = inputCode.trim();
    if (code.length !== 4 || isJoining) return;

    activeRoomCodeRef.current = code;
    roleRef.current = "receive";
    setIsJoining(true);
    try {
      setStatusMessage(`Looking up room ${code}...`);
      let offer = null;

      // 1. Try local server first (works offline on laptop Vite server)
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 1800);
        const res = await fetch(`/api/room/${code}`, { signal: controller.signal });
        clearTimeout(t);
        if (res.ok) {
          const room = await res.json();
          if (room.offer) offer = room.offer;
        }
      } catch (e) {}

      // 2. Fallback to public signaling (works in APK, Vercel, and across networks)
      if (!offer) {
        try {
          const controller = new AbortController();
          const t = setTimeout(() => controller.abort(), 5000);
          const pubRes = await fetch(`https://ntfy.sh/p2p_share_${code}/json?poll=1&since=all`, {
            signal: controller.signal
          });
          clearTimeout(t);
          if (pubRes.ok) {
            const rawText = await pubRes.text();
            const lines = rawText.trim().split("\n");
            for (let i = lines.length - 1; i >= 0; i--) {
              if (!lines[i]) continue;
              try {
                const item = JSON.parse(lines[i]);
                if (!item.message) continue;
                const payload = JSON.parse(item.message);
                if (payload.type === "OFFER" && payload.offer) {
                  offer = payload.offer;
                  break;
                }
              } catch (e) {}
            }
          }
        } catch (e) {}
      }

      if (!offer) {
        throw new Error("Room code not found or offline");
      }

      setStatusMessage("Generating connection answer...");
      await setupReceiverPeer(offer, async (answer) => {
        const results = await Promise.allSettled([
          fetch(`/api/room/${code}/answer`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ answer })
          }),
          fetch(`https://ntfy.sh/p2p_share_${code}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "ANSWER", answer })
          })
        ]);

        const anyOk = results.some((r) => r.status === "fulfilled" && r.value && r.value.ok);
        if (!anyOk) {
          throw new Error("Could not deliver answer to sender");
        }

        setStatusMessage("Answer sent! Establishing direct Wi-Fi link...");
        linkWatchdogRef.current = setTimeout(() => {
          if (!isConnectedRef.current) {
            setStatusMessage(
              "Still connecting... Make sure both devices are on the same Wi-Fi/Hotspot (or use QR Code below)."
            );
          }
        }, 10000);
      });
    } catch (err) {
      console.error("Join room failed:", err);
      setStatusMessage(
        "Could not connect with 4-digit code. Check the code, or scan QR Code below when offline."
      );
    } finally {
      setIsJoining(false);
    }
  };

  const setupReceiverPeer = async (offerSdp, onAnswerReady) => {
    const peer = createPeerConnection(handlePeerStateChange);
    peerRef.current = peer;

    listenForDataChannel(peer, {
      onOpen: (channel) => {
        clearPolling();
        channelRef.current = channel;
        isConnectedRef.current = true;
        setIsConnected(true);
        setStep("transferring");
        setStatusMessage("Connected! Receiving files...");
        requestWakeLock();
        describeRoute();
      },
      onClose: () => {
        isConnectedRef.current = false;
        setIsConnected(false);
        setStatusMessage("Connection closed.");
      },
      onFileStart: (fileMeta) => {
        setCurrentTransfer({
          name: fileMeta.name,
          totalBytes: fileMeta.size,
          percent: 0,
          speedMBps: "0.0",
          eta: 0
        });
      },
      onProgress: (progress) => {
        setCurrentTransfer(progress);
      },
      onFileComplete: (completed) => {
        setCompletedFiles((prev) => [...prev, completed]);
        setCurrentTransfer(null);

        // Auto-download file
        const a = document.createElement("a");
        a.href = completed.url;
        a.download = completed.name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    });

    const answer = await createAnswer(peer, offerSdp);
    const compressed = await compressData(answer);
    setAnswerCode(compressed);

    if (onAnswerReady) {
      await onAnswerReady(answer);
    }
  };

  const handleOfferScanned = async (scannedCode) => {
    try {
      setStatusMessage("Preparing connection answer...");
      const offer = await decompressData(scannedCode);
      await setupReceiverPeer(offer);
      setStep("show_answer");
      setStatusMessage("Show this QR code to the sender to finish pairing");
    } catch (err) {
      console.error("Failed to process sender offer:", err);
      setStatusMessage("Invalid QR Code. Please scan the sender's code again.");
    }
  };

  return (
    <div className="app-container">
      {/* Header */}
      <header className="navbar">
        <div className="brand" onClick={resetAll} role="button">
          <span className="logo-icon">⚡</span>
          <div>
            <h1 className="logo-text">P2P Share</h1>
            <p className="logo-tagline">High-speed offline file sharing</p>
          </div>
        </div>

        {role && (
          <button type="button" className="btn btn-ghost" onClick={resetAll}>
            ✕ Cancel
          </button>
        )}
      </header>

      {/* In-App Update Banner */}
      {updateInfo && (
        <div className="update-banner">
          <div className="update-banner-text">
            <strong>✨ Update Available (v{updateInfo.version})</strong>
            <span>New improvements and fixes are ready to install.</span>
          </div>
          <a
            href={updateInfo.downloadUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary btn-sm"
          >
            ⬇ Update Now
          </a>
        </div>
      )}

      {/* Main Content Area */}
      <main className="content">
        {/* Step 0: Pick Role */}
        {!role && (
          <div className="role-selector">
            <div className="welcome-banner">
              <h2>Direct Device-to-Device Sharing</h2>
              <p>
                Transfer files between phones, tablets, and laptops over local Wi-Fi or Hotspot
                without internet.
              </p>
            </div>

            <div className="action-cards">
              <div className="action-card" onClick={startSenderFlow}>
                <div className="card-avatar send-avatar">📤</div>
                <h3>Send Files</h3>
                <p>Select files and generate an instant 4-digit code to connect</p>
                <button type="button" className="btn btn-primary full-width">
                  Send
                </button>
              </div>

              <div className="action-card" onClick={startReceiverFlow}>
                <div className="card-avatar receive-avatar">📥</div>
                <h3>Receive Files</h3>
                <p>Enter the 4-digit code from the sender to start receiving</p>
                <button type="button" className="btn btn-secondary full-width">
                  Receive
                </button>
              </div>
            </div>

            <div className="app-footer">
              {IS_NATIVE_APP ? (
                <>
                  <span className="text-muted">App Version v{CURRENT_VERSION}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => checkForUpdates(true)}
                    disabled={checkingUpdate}
                  >
                    {checkingUpdate ? "Checking..." : "🔄 Check for Update"}
                  </button>
                  {updateNote && <p className="update-note">{updateNote}</p>}
                </>
              ) : (
                <>
                  <span className="text-muted">Web App • Always Up to Date</span>
                  <a
                    href={REPO_RELEASES_PAGE}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-ghost btn-sm"
                  >
                    📱 Download Android APK
                  </a>
                </>
              )}
            </div>
          </div>
        )}

        {/* Status notice */}
        {statusMessage && role && (
          <div className="status-banner" style={{ flexWrap: "wrap", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flex: 1 }}>
              <span className="status-indicator"></span>
              <span>{statusMessage}</span>
              {linkRoute && (
                <span className={`link-pill ${linkRoute}`}>
                  {linkRoute === "relay" ? "Relayed" : "Direct"}
                </span>
              )}
            </div>
            {linkFailed && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleUnlockAndRetry}
              >
                🔓 Unlock Local Wi-Fi & Retry
              </button>
            )}
          </div>
        )}

        {/* ================= SENDER VIEWS ================= */}
        {role === "send" && step === "pick_files" && (
          <FilePicker
            files={files}
            onFilesChange={setFiles}
            isConnected={true}
            onStartTransfer={proceedToGenerateOffer}
          />
        )}

        {role === "send" && step === "show_code" && (
          <div className="card text-center">
            <h2 className="card-title">Pair with Receiver</h2>
            <p className="card-subtitle">On the receiving device, enter this 4-digit code:</p>

            {roomCode ? (
              <div className="classroom-code-box">
                <span className="code-digit">{roomCode[0]}</span>
                <span className="code-digit">{roomCode[1]}</span>
                <span className="code-digit">{roomCode[2]}</span>
                <span className="code-digit">{roomCode[3]}</span>
              </div>
            ) : (
              <div className="spinner" style={{ margin: "20px auto" }}></div>
            )}

            <div className="qr-divider">
              <p className="text-muted" style={{ fontSize: "13px", marginBottom: "12px" }}>
                — OR scan this QR Code with receiver —
              </p>
              <QRDisplay data={offerCode} embedded={true} />
            </div>

            <div style={{ marginTop: "16px", borderTop: "1px solid #374151", paddingTop: "12px" }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm full-width"
                onClick={() => setUseScanner(!useScanner)}
              >
                {useScanner ? "✕ Close Camera" : "📷 Scan Receiver's Answer with Camera"}
              </button>

              {useScanner && (
                <div style={{ marginTop: "16px" }}>
                  <QRScanner
                    title="Scan Receiver's Answer"
                    subtitle="Point camera at receiver screen"
                    onScanSuccess={handleAnswerScanned}
                    embedded={true}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= RECEIVER VIEWS ================= */}
        {role === "receive" && step === "enter_code" && (
          <div className="card text-center">
            <h2 className="card-title">Enter 4-Digit Code</h2>
            <p className="card-subtitle">Look at the sender's screen and enter the 4-digit code:</p>

            <form onSubmit={handleConnectWithCode} className="code-entry-form">
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={4}
                className="input-field code-input"
                placeholder="• • • •"
                value={inputCode}
                onChange={(e) => setInputCode(e.target.value.replace(/\D/g, ""))}
                autoFocus
              />

              <button
                type="submit"
                className="btn btn-primary btn-lg full-width"
                style={{ marginTop: "16px" }}
                disabled={inputCode.length !== 4 || isJoining}
              >
                {isJoining ? "Connecting..." : "Connect & Receive 🚀"}
              </button>
            </form>

            <div style={{ marginTop: "24px", borderTop: "1px solid #374151", paddingTop: "16px" }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setUseScanner(!useScanner)}
              >
                {useScanner ? "Hide QR Scanner" : "Or scan QR code with camera"}
              </button>

              {useScanner && (
                <div style={{ marginTop: "16px" }}>
                  <QRScanner
                    title="Scan Sender's QR Code"
                    subtitle="Point camera at sender screen"
                    onScanSuccess={handleOfferScanned}
                    embedded={true}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {role === "receive" && step === "show_answer" && (
          <QRDisplay
            data={answerCode}
            title="Show this code to Sender"
            subtitle="The sender device will scan this code to complete the link."
          />
        )}

        {/* ================= TRANSFER PROGRESS ================= */}
        {step === "transferring" && (
          <TransferProgress
            mode={role === "send" ? "sender" : "receiver"}
            currentTransfer={currentTransfer}
            completedFiles={completedFiles}
            isFinished={isFinished}
            onCancel={() => {
              cancelTransferRef.current = true;
              resetAll();
            }}
          />
        )}
      </main>
    </div>
  );
}
