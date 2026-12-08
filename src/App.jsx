// src/App.jsx
/* global __APP_VERSION__, __BUILD_NUMBER__ */
import React, { useState, useRef, useEffect } from "react";
import QRDisplay from "./components/QRDisplay";
import QRScanner from "./components/QRScanner";
import FilePicker from "./components/FilePicker";
import LanShare from "./components/LanShare";
import TransferProgress from "./components/TransferProgress";
import {
  createPeerConnection,
  setupDataChannel,
  createReceiver,
  createOffer,
  createAnswer,
  acceptAnswer,
  sendFile,
  hasRealLocalIp,
  unlockLocalIpPermission,
  TURN_AVAILABLE,
  getConnectionDetails,
  PARALLEL_CONNECTIONS,
  CHANNELS_PER_CONNECTION
} from "./webrtc/peerConnection";
import { compressData, decompressData } from "./utils/compression";
import { connectSignalBus, signalTopics, listen, publish, publishAll } from "./utils/signaling";
import {
  isLocalRelayAvailable,
  sendFileViaRelay,
  startRelayReceiver
} from "./utils/localRelay";
import {
  canUseLanMode,
  pickFilesForLan,
  startLanServer,
  stopLanServer,
  getLanServerStatus
} from "./native/lanServer";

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
  const [linkInfo, setLinkInfo] = useState(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [useScanner, setUseScanner] = useState(false);

  // Fast mode: a native HTTP server on the phone, downloaded by the other
  // device's browser over plain TCP (bypasses the WebRTC throughput ceiling).
  const [lanInfo, setLanInfo] = useState(null);
  const [lanStatus, setLanStatus] = useState(null);
  const [lanFiles, setLanFiles] = useState([]);

  const [currentTransfer, setCurrentTransfer] = useState(null);
  const [completedFiles, setCompletedFiles] = useState([]);
  const [isFinished, setIsFinished] = useState(false);

  // In-app update state
  const [updateInfo, setUpdateInfo] = useState(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateNote, setUpdateNote] = useState("");

  const peerRef = useRef(null);
  const peersRef = useRef([]);
  const channelRef = useRef(null);
  const pollTimerRef = useRef(null);
  const signalClientsRef = useRef(null);
  const signalTimerRef = useRef(null);
  const signalTimeoutRef = useRef(null);
  const linkWatchdogRef = useRef(null);
  const cancelTransferRef = useRef(false);
  const wakeLockRef = useRef(null);
  const isConnectedRef = useRef(false);
  const activeRoomCodeRef = useRef(null);
  const roleRef = useRef(null);
  const filesRef = useRef([]);
  const relayActiveRef = useRef(false);
  const stopRelayRef = useRef(null);
  const switchingToLanRef = useRef(false);
  const lanTimerRef = useRef(null);
  const lanLastRef = useRef({ bytes: 0, time: 0 });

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
    if (signalTimerRef.current) {
      clearInterval(signalTimerRef.current);
      signalTimerRef.current = null;
    }
    if (signalTimeoutRef.current) {
      clearTimeout(signalTimeoutRef.current);
      signalTimeoutRef.current = null;
    }
    if (signalClientsRef.current) {
      for (const client of signalClientsRef.current) {
        try {
          client.disconnect();
        } catch (e) {}
      }
      signalClientsRef.current = null;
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

  // Closes every striped RTCPeerConnection, not just the first one.
  const closePeers = () => {
    const peers =
      peersRef.current && peersRef.current.length
        ? peersRef.current
        : peerRef.current
        ? [peerRef.current]
        : [];
    peers.forEach((p) => {
      try {
        p.close();
      } catch (e) {}
    });
    peersRef.current = [];
    peerRef.current = null;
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
      if (lanTimerRef.current) {
        clearInterval(lanTimerRef.current);
        lanTimerRef.current = null;
      }
      stopLanServer();
      releaseWakeLock();
      clearPolling();
      closeChannels();
      closePeers();
    };
  }, []);

  const resetAll = () => {
    if (lanTimerRef.current) {
      clearInterval(lanTimerRef.current);
      lanTimerRef.current = null;
    }
    stopLanServer();
    setLanInfo(null);
    setLanStatus(null);
    setLanFiles([]);
    releaseWakeLock();
    clearPolling();
    closeChannels();
    closePeers();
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
    setLinkInfo(null);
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
    closePeers();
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
    const peers =
      peersRef.current && peersRef.current.length
        ? peersRef.current
        : peerRef.current
        ? [peerRef.current]
        : [];

    // Inspect every stripe, not just the first one. Different connections can
    // settle on different paths, so sampling one made the badge disagree
    // between devices (laptop "Direct", phone "Via internet") for the same
    // transfer.
    const results = await Promise.all(peers.map((p) => getConnectionDetails(p)));
    const details = results
      .map((d, i) => (d ? { ...d, stripe: i + 1 } : null))
      .filter(Boolean);
    if (details.length === 0) return;

    const directDetails = details.filter((d) => !d.viaInternet && !d.relayed);
    const internetDetails = details.filter((d) => d.viaInternet && !d.relayed);
    const relayDetails = details.filter((d) => d.relayed);

    // Represent the badge with a local stripe when there is one, so a single
    // NAT-hairpin stripe cannot label an otherwise-local transfer as internet.
    const info = directDetails[0] || internetDetails[0] || relayDetails[0] || details[0];

    // How many stripes and lanes are really carrying data. If this shows
    // fewer than 3 connections, the extra SCTP windows are not in play yet.
    const connectedPeers = peers.filter(
      (p) => p.connectionState === "connected" || p.iceConnectionState === "connected"
    ).length;
    const laneCount = (
      channelRef.current && Array.isArray(channelRef.current) ? channelRef.current : []
    ).filter((c) => c && c.readyState === "open").length;

    const mixed = directDetails.length > 0 && internetDetails.length + relayDetails.length > 0;
    let route = "direct";
    if (relayDetails.length > 0 && directDetails.length === 0) route = "relay";
    else if (internetDetails.length > 0 && directDetails.length === 0) route = "internet";
    else if (mixed) route = "mixed";

    const enriched = {
      ...info,
      stripeCount: peers.length,
      connectedPeers,
      laneCount,
      directCount: directDetails.length,
      internetCount: internetDetails.length,
      relayCount: relayDetails.length,
      mixed,
      details
    };
    console.log("Connection paths:", enriched);
    setLinkInfo(enriched);
    setLinkRoute(route);
  };

  // ICE finishes at different times per stripe; refresh the badge soon after
  // the first channel opens and again once the slower stripes have settled.
  const scheduleRouteRefresh = () => {
    describeRoute();
    setTimeout(describeRoute, 2500);
    setTimeout(describeRoute, 6000);
  };

  const handlePeerStateChange = async (state, sourcePeer) => {
    if (relayActiveRef.current) return;
    if (state === "checking" || state === "connecting") {
      setLinkFailed(false);
      if (!isConnectedRef.current) setStatusMessage("Connecting to the other device…");
    } else if (state === "connected" || state === "completed") {
      setLinkFailed(false);
      describeRoute();
    } else if (state === "failed") {
      // With striped connections, one stripe failing is fine as long as
      // another is connected or still negotiating.
      if (isConnectedRef.current) return;
      const peers =
        peersRef.current && peersRef.current.length
          ? peersRef.current
          : peerRef.current
          ? [peerRef.current]
          : [];
      const stillAlive = peers.some(
        (p) =>
          p !== sourcePeer &&
          (p.connectionState === "connected" ||
            p.connectionState === "connecting" ||
            p.iceConnectionState === "connected" ||
            p.iceConnectionState === "checking")
      );
      if (stillAlive) {
        console.log("One connection stripe failed; others are still negotiating.");
        return;
      }

      const switched = await tryLocalRelayFallback();
      if (switched) return;

      setLinkFailed(true);
      if (roleRef.current === "receive") {
        setStatusMessage(
          TURN_AVAILABLE
            ? "Couldn't reach the sender. Keep both devices on the same Wi-Fi/Hotspot, or stay online for the relay, then tap Retry."
            : "Couldn't reach the sender. Keep both devices on the same Wi-Fi/Hotspot, then tap Retry or use the QR code."
        );
      } else {
        setStatusMessage(
          TURN_AVAILABLE
            ? "Couldn't reach the receiver. Keep both devices on the same Wi-Fi/Hotspot, or stay online for the relay, then tap Retry."
            : "Couldn't reach the receiver. Keep both devices on the same Wi-Fi/Hotspot, then tap Retry."
        );
      }
    } else if (state === "disconnected" && isConnectedRef.current) {
      const peers =
        peersRef.current && peersRef.current.length
          ? peersRef.current
          : peerRef.current
          ? [peerRef.current]
          : [];
      const anyAlive = peers.some(
        (p) =>
          p !== sourcePeer &&
          (p.connectionState === "connected" || p.iceConnectionState === "connected")
      );
      if (!anyAlive) setStatusMessage("Peer disconnected.");
    }
  };

  const handleRetryConnection = async () => {
    // A desktop browser can hide this device's Wi-Fi address behind an mDNS
    // name until camera permission is granted. Only the sender needs its real
    // address (to know which subnet to probe on the phone's hotspot), and the
    // installed app always exposes it — so never prompt inside the app.
    const shouldUnlock =
      !IS_NATIVE_APP &&
      roleRef.current === "send" &&
      !(peerRef.current && hasRealLocalIp(peerRef.current.localDescription));

    clearPolling();
    closeChannels();
    closePeers();
    isConnectedRef.current = false;
    setIsConnected(false);
    setIsJoining(false);
    setLinkFailed(false);
    setLinkRoute(null);
    setLinkInfo(null);

    if (shouldUnlock) {
      setStatusMessage("Unlocking local Wi-Fi address…");
      await unlockLocalIpPermission();
    }

    if (roleRef.current === "send") {
      await proceedToGenerateOffer();
    } else if (roleRef.current === "receive") {
      const code = (activeRoomCodeRef.current || inputCode || "").trim();
      if (code.length === 4) {
        await connectWithCode(code);
      } else {
        setStep("enter_code");
        setStatusMessage("Enter the sender's 4-digit code to try again.");
      }
    }
  };

  // ==================== SENDER FLOW ====================
  const startSenderFlow = () => {
    roleRef.current = "send";
    setRole("send");
    // The native app gets a choice between the fast TCP server and WebRTC;
    // the web build can only do WebRTC (a browser cannot listen on a port).
    setStep(canUseLanMode() ? "choose_mode" : "pick_files");
  };

  // Fast mode: pick files with the native picker (which returns content://
  // URIs), then serve them over TCP. This is the path that escapes the
  // WebRTC/SCTP throughput ceiling and Android's mobile-data hotspot routing.
  const startFastMode = async () => {
    setStatusMessage("Select the files to share...");
    setLinkFailed(false);
    setLinkRoute(null);
    setLinkInfo(null);

    let picked;
    try {
      picked = await pickFilesForLan();
    } catch (err) {
      const message = String((err && err.message) || err || "");
      if (/cancel/i.test(message)) {
        setStatusMessage("");
        return;
      }
      console.error("File picker failed:", err);
      setStatusMessage(`Could not open the file picker: ${message}`);
      return;
    }
    if (!picked || picked.length === 0) {
      setStatusMessage("");
      return;
    }

    if (lanTimerRef.current) {
      clearInterval(lanTimerRef.current);
      lanTimerRef.current = null;
    }

    setFiles(picked);
    setLanFiles(picked);
    filesRef.current = picked;
    setStatusMessage("Starting fast Wi-Fi server...");

    try {
      const info = await startLanServer(picked);
      if (!info || !info.url) {
        setStatusMessage(
          "No Wi-Fi address found. Join a Wi-Fi network or turn on the hotspot, then try again."
        );
        return;
      }
      setLanInfo(info);
      setLanStatus({ ...info, speedMBps: 0 });
      setStep("lan_share");
      setStatusMessage("Fast mode ready — open the link on the other device.");

      lanLastRef.current = { bytes: 0, time: Date.now() };
      lanTimerRef.current = setInterval(async () => {
        const status = await getLanServerStatus();
        if (!status) return;
        const now = Date.now();
        const last = lanLastRef.current;
        const seconds = (now - last.time) / 1000;
        let speed = 0;
        if (seconds >= 0.8) {
          speed = (status.sentBytes - last.bytes) / (1024 * 1024) / seconds;
          lanLastRef.current = { bytes: status.sentBytes, time: now };
        }
        setLanStatus((prev) => ({
          ...status,
          speedMBps: speed > 0 ? speed : ((prev && prev.speedMBps) || 0)
        }));
      }, 1000);
    } catch (err) {
      console.error("Fast mode failed:", err);
      setStatusMessage(`Fast mode could not start: ${(err && err.message) || err}`);
    }
  };

  // Abort a WebRTC transfer and move straight to the native fast path. The
  // receiver was almost certainly on the same Wi-Fi when this is called, so
  // re-picking the files and sharing the HTTP link is 10–20x faster than the
  // carrier-routed WebRTC connection.
  const switchToFastMode = async () => {
    switchingToLanRef.current = true;
    cancelTransferRef.current = true;
    clearPolling();
    closeChannels();
    closePeers();
    isConnectedRef.current = false;
    setIsConnected(false);
    setLinkFailed(false);
    setLinkRoute(null);
    setLinkInfo(null);
    setIsFinished(false);
    setCurrentTransfer(null);
    setCompletedFiles([]);
    setRole("send");
    roleRef.current = "send";
    setStep("choose_mode");
    setStatusMessage("Switch to Fast Wi-Fi");
    try {
      await startFastMode();
    } finally {
      switchingToLanRef.current = false;
    }
  };

  const proceedToGenerateOffer = async () => {
    if (files.length === 0) return;
    filesRef.current = files;
    roleRef.current = "send";
    clearPolling();
    setStep("show_code");
    setStatusMessage("Generating 4-digit code...");
    setLinkFailed(false);
    setLinkRoute(null);
    setLinkInfo(null);

    try {
      const stripes = [];
      const allChannels = [];
      let openStripes = 0;
      let expectedStripes = PARALLEL_CONNECTIONS;
      let uiConnected = false;
      let sendStarted = false;
      let graceTimer = null;

      const beginSend = () => {
        if (sendStarted) return;
        sendStarted = true;
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        if (isConnectedRef.current) startSendingFiles(allChannels);
      };

      const makeStripe = (index) => {
        let peer;
        // Passing the peer through lets state changes distinguish "this stripe
        // failed" from "every stripe failed".
        peer = createPeerConnection((state) => handlePeerStateChange(state, peer));

        const channels = setupDataChannel(
          peer,
          `p2p-transfer-${index}`,
          {
            onOpen: () => {
              openStripes += 1;
              if (!uiConnected) {
                uiConnected = true;
                clearPolling();
                isConnectedRef.current = true;
                setIsConnected(true);
                setStatusMessage("Connected! Sending files...");
                requestWakeLock();
                scheduleRouteRefresh();
              }
              // Start as soon as every stripe is up; otherwise give slower
              // stripes a short grace period and let sendFile pull them in
              // when they open mid-transfer.
              if (openStripes >= expectedStripes) {
                beginSend();
              } else if (!graceTimer) {
                graceTimer = setTimeout(beginSend, 2500);
              }
            },
            onClose: () => {
              const anyOpen = allChannels.some((c) => c.readyState === "open");
              if (!anyOpen && isConnectedRef.current) {
                isConnectedRef.current = false;
                setIsConnected(false);
                setStatusMessage("Connection closed.");
              }
            },
            onError: (err) => {
              console.error("Sender channel error:", err);
              setStatusMessage("Transfer error occurred.");
            }
          },
          CHANNELS_PER_CONNECTION
        );

        stripes.push({ peer, channels });
        allChannels.push(...channels);
      };

      for (let i = 0; i < PARALLEL_CONNECTIONS; i++) makeStripe(i);

      peersRef.current = stripes.map((s) => s.peer);
      peerRef.current = stripes[0] ? stripes[0].peer : null;
      channelRef.current = allChannels;

      // One offer/answer pair per stripe. In parallel each ICE gather takes
      // ~1.8 s, so the whole batch still finishes in about one gather.
      const settled = await Promise.allSettled(stripes.map((s) => createOffer(s.peer)));
      const active = [];
      settled.forEach((result, i) => {
        if (result.status === "fulfilled") {
          active.push({ peer: stripes[i].peer, offer: result.value });
        } else {
          console.warn("Stripe offer failed:", result.reason);
          try {
            stripes[i].peer.close();
          } catch (e) {}
        }
      });
      if (active.length === 0) throw new Error("Could not create any data connection");

      expectedStripes = active.length;
      peersRef.current = active.map((a) => a.peer);
      peerRef.current = active[0].peer;

      const offers = active.map((a) => a.offer);
      const compressedAll = await compressData({ offers });
      // The QR code has to stay scannable, so it carries a single connection.
      // The MQTT path sends every stripe.
      const compressedQr = await compressData(offers[0]);
      setOfferCode(compressedQr);

      // Generate 4-digit code immediately so UI is instant
      const code = Math.floor(1000 + Math.random() * 9000).toString();
      // Session id lets us ignore stale offers/answers left in the public topic
      // by an earlier pairing that happened to use the same 4-digit code.
      const session = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      activeRoomCodeRef.current = code;
      setRoomCode(code);
      setStatusMessage(`Pairing Code: ${code} — Waiting for receiver...`);

      // Keep the dev/preview server working when it is present (handy for
      // offline testing); ignore failures on a static host.
      fetch("/api/room/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, offer: compressedAll })
      }).catch(() => {});

      startAnswerListener(code, compressedAll, session);
    } catch (err) {
      console.error("Offer generation failed:", err);
      setLinkFailed(true);
      setStatusMessage("Couldn't start pairing. Tap Retry to try again.");
    }
  };

  const startAnswerListener = async (code, encodedOffer, session) => {
    clearPolling();
    let answerHandled = false;

    const processAnswer = async (encodedAnswer) => {
      const peers =
        peersRef.current && peersRef.current.length
          ? peersRef.current
          : peerRef.current
          ? [peerRef.current]
          : [];
      if (answerHandled || peers.length === 0 || !encodedAnswer) return;
      answerHandled = true;
      clearPolling();
      try {
        const decoded = await decompressData(encodedAnswer);
        // A striped sender gets { answers: [...] }; a single-connection QR
        // pairing (or an older build) gets one bare answer.
        const answers =
          decoded && Array.isArray(decoded.answers) ? decoded.answers : [decoded];
        setStatusMessage("Receiver found! Establishing direct link...");

        await Promise.all(
          answers.map((answer, i) =>
            peers[i]
              ? acceptAnswer(peers[i], answer).catch((err) =>
                  console.warn(`Stripe ${i} answer rejected:`, err)
                )
              : Promise.resolve()
          )
        );
        // Extra stripes that got no answer are useless; close them so they
        // cannot trip the failure watchdog later.
        peers.forEach((p, i) => {
          if (i >= answers.length) {
            try {
              p.close();
            } catch (e) {}
          }
        });

        linkWatchdogRef.current = setTimeout(() => {
          if (!isConnectedRef.current) {
            setStatusMessage(
              "Still connecting… Keep both devices on the same Wi-Fi/Hotspot, then tap Retry if it doesn't start."
            );
            setLinkFailed(true);
          }
        }, 12000);
      } catch (err) {
        console.error("acceptAnswer failed:", err);
        answerHandled = false;
        setStatusMessage("Handshake error. Tap Retry to try again.");
        setLinkFailed(true);
      }
    };

    const topics = signalTopics(code);
    const offerPayload = { type: "OFFER", offer: encodedOffer, session };

    const handleRawAnswer = async (raw) => {
      try {
        const payload = JSON.parse(raw);
        if (!payload || payload.type !== "ANSWER" || !payload.answer) return;
        if (payload.session && payload.session !== session) return;
        await processAnswer(payload.answer);
      } catch (e) {}
    };

    // Subscribe and publish on every broker that connects, so both devices
    // share at least one broker even if their fastest connection differs.
    const bindClient = (client) => {
      listen(client, topics.answer, handleRawAnswer);
      publish(client, topics.offer, offerPayload);
    };

    try {
      const clients = await connectSignalBus((client) => bindClient(client));
      if (activeRoomCodeRef.current !== code) {
        clients.forEach((c) => {
          try {
            c.disconnect();
          } catch (e) {}
        });
        return;
      }
      signalClientsRef.current = clients;

      // Re-publish until the receiver appears: MQTT has no per-IP message
      // quota, and this makes pairing work even if the receiver joins late or
      // connects through a different broker.
      signalTimerRef.current = setInterval(() => {
        if (answerHandled) return;
        publishAll(signalClientsRef.current || [], topics.offer, offerPayload);
      }, 3000);

      signalTimeoutRef.current = setTimeout(() => {
        if (!isConnectedRef.current && !answerHandled) {
          clearPolling();
          setLinkFailed(true);
          setStatusMessage(
            "No receiver connected. Check the code was entered correctly, or use the QR code."
          );
        }
      }, 10 * 60 * 1000);
    } catch (err) {
      console.error("Signaling connect failed:", err);
      setLinkFailed(true);
      setStatusMessage("Pairing server unavailable. Use the QR code below, or tap Retry.");
    }
  };

  const handleAnswerScanned = async (scannedCode) => {
    try {
      clearPolling();
      setStatusMessage("Connecting to receiver...");
      const decoded = await decompressData(scannedCode);
      const answers = decoded && Array.isArray(decoded.answers) ? decoded.answers : [decoded];
      const peers =
        peersRef.current && peersRef.current.length
          ? peersRef.current
          : peerRef.current
          ? [peerRef.current]
          : [];

      if (peers.length === 0) throw new Error("No connection to answer");
      await Promise.all(
        answers.map((answer, i) => (peers[i] ? acceptAnswer(peers[i], answer) : Promise.resolve()))
      );
      // The QR offer contains one stripe, so retire the unused ones.
      peers.forEach((p, i) => {
        if (i >= answers.length) {
          try {
            p.close();
          } catch (e) {}
        }
      });
    } catch (err) {
      console.error("Failed to process receiver answer:", err);
      setStatusMessage("Invalid QR Code. Please scan the receiver's code again.");
    }
  };

  const startSendingFiles = async (channels) => {
    setStep("transferring");
    cancelTransferRef.current = false;
    let failed = false;

    for (let i = 0; i < files.length; i++) {
      if (switchingToLanRef.current) return;
      if (cancelTransferRef.current) {
        failed = true;
        break;
      }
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
        if (switchingToLanRef.current) return;
        console.error("Error sending file:", file.name, e);
        failed = true;
        setStatusMessage("Transfer interrupted.");
        break;
      }
    }

    if (switchingToLanRef.current) return;
    if (failed) {
      setIsFinished(false);
      return;
    }

    // Tell the receiver there are no more files, so its screen can show Done
    // at the same moment as the sender's instead of staying "In Progress".
    const open = channels.find((c) => c && c.readyState === "open");
    if (open) {
      try {
        open.send(JSON.stringify({ type: "TRANSFER_DONE" }));
      } catch (e) {}
    }

    setCurrentTransfer(null);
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

  const handleConnectWithCode = (e) => {
    e.preventDefault();
    connectWithCode(inputCode.trim());
  };

  const connectWithCode = async (code) => {
    if (code.length !== 4 || isJoining) return;

    clearPolling();
    closeChannels();
    closePeers();
    isConnectedRef.current = false;
    setIsConnected(false);
    setLinkRoute(null);
    setLinkInfo(null);
    setLinkFailed(false);

    activeRoomCodeRef.current = code;
    roleRef.current = "receive";
    setIsJoining(true);

    let offerHandled = false;
    let encodedAnswer = null;
    let offerSession = null;

    const finishJoin = () => setIsJoining(false);

    const handleOffer = async (raw) => {
      if (offerHandled || activeRoomCodeRef.current !== code) return;
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch (e) {
        return;
      }
      if (!payload || payload.type !== "OFFER" || !payload.offer) return;
      offerHandled = true;
      offerSession = payload.session || null;

      if (signalTimeoutRef.current) {
        clearTimeout(signalTimeoutRef.current);
        signalTimeoutRef.current = null;
      }

      try {
        const offer = await decompressData(payload.offer);
        if (activeRoomCodeRef.current !== code) return;

        setStatusMessage("Generating connection answer...");
        await setupReceiverPeer(offer, async (encoded) => {
          encodedAnswer = encoded;
          setStatusMessage("Answer sent! Establishing direct link...");
          linkWatchdogRef.current = setTimeout(() => {
            if (!isConnectedRef.current) {
              setStatusMessage(
                "Still connecting… Keep both devices on the same Wi-Fi/Hotspot, then tap Retry or use the QR code."
              );
              setLinkFailed(true);
            }
          }, 12000);
        });

        const topics = signalTopics(code);
        const answerPayload = () => ({
          type: "ANSWER",
          answer: encodedAnswer,
          session: offerSession
        });
        const sendAnswer = () => {
          if (!encodedAnswer || isConnectedRef.current) return;
          publishAll(signalClientsRef.current || [], topics.answer, answerPayload());
        };
        sendAnswer();
        signalTimerRef.current = setInterval(sendAnswer, 2000);

        signalTimeoutRef.current = setTimeout(() => {
          if (!isConnectedRef.current) {
            clearPolling();
            setLinkFailed(true);
            setStatusMessage(
              "Couldn't connect. Keep both devices on the same Wi-Fi/Hotspot, then tap Retry or use the QR code."
            );
          }
        }, 90000);
        finishJoin();
      } catch (err) {
        console.error("Answer generation failed:", err);
        setLinkFailed(true);
        setStatusMessage("Couldn't prepare the connection. Tap Retry, or use the QR code below.");
        finishJoin();
      }
    };

    try {
      setStatusMessage(`Looking up room ${code}...`);
      const topics = signalTopics(code);
      const clients = await connectSignalBus((client) => listen(client, topics.offer, handleOffer));
      if (activeRoomCodeRef.current !== code) {
        clients.forEach((c) => {
          try {
            c.disconnect();
          } catch (e) {}
        });
        return;
      }
      signalClientsRef.current = clients;

      signalTimeoutRef.current = setTimeout(() => {
        if (!offerHandled && activeRoomCodeRef.current === code) {
          clearPolling();
          setLinkFailed(true);
          setStatusMessage(
            `Code ${code} was not found. Check the sender's screen, or use the QR code below.`
          );
          finishJoin();
        }
      }, 20000);
    } catch (err) {
      console.error("Signaling connect failed:", err);
      setLinkFailed(true);
      setStatusMessage("Pairing server unavailable. Tap Retry, or use the QR code below.");
      finishJoin();
    }
  };

  // Builds one RTCPeerConnection per offer stripe. All stripes feed the same
  // receiver assembler, so a file split across them is rebuilt correctly.
  const setupReceiverPeer = async (offerPayload, onAnswerReady) => {
    closeChannels();
    closePeers();

    const offers = Array.isArray(offerPayload && offerPayload.offers)
      ? offerPayload.offers
      : Array.isArray(offerPayload)
      ? offerPayload
      : [offerPayload];

    const receiver = createReceiver({
      onOpen: () => {
        clearPolling();
        channelRef.current = receiver.state.channels;
        isConnectedRef.current = true;
        setIsConnected(true);
        setStep("transferring");
        setStatusMessage("Connected! Receiving files...");
        requestWakeLock();
        scheduleRouteRefresh();
      },
      onClose: () => {
        const anyOpen = receiver.state.channels.some((c) => c.readyState === "open");
        if (!anyOpen && isConnectedRef.current) {
          isConnectedRef.current = false;
          setIsConnected(false);
          setStatusMessage("Connection closed.");
        }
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
      },
      onAllDone: () => {
        setCurrentTransfer(null);
        setIsFinished(true);
        setStatusMessage("All files received!");
      }
    });

    const peers = offers.map((offerSdp) => {
      let peer;
      peer = createPeerConnection((state) => handlePeerStateChange(state, peer));
      receiver.attach(peer);
      return peer;
    });

    const settled = await Promise.allSettled(
      peers.map((peer, i) => createAnswer(peer, offers[i]))
    );

    const active = [];
    settled.forEach((result, i) => {
      if (result.status === "fulfilled") {
        active.push({ peer: peers[i], answer: result.value });
      } else {
        console.warn(`Stripe ${i} answer failed:`, result.reason);
        try {
          peers[i].close();
        } catch (e) {}
      }
    });
    if (active.length === 0) throw new Error("Could not answer any data connection");

    peersRef.current = active.map((a) => a.peer);
    peerRef.current = active[0].peer;

    const answers = active.map((a) => a.answer);
    const compressed = await compressData({ answers });
    setAnswerCode(compressed);

    if (onAnswerReady) {
      await onAnswerReady(compressed);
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
                <p>Share a fast Wi-Fi link (no app needed on the other device) or pair with a 4-digit code.</p>
                <button type="button" className="btn btn-primary full-width">
                  Send
                </button>
              </div>

              <div className="action-card" onClick={startReceiverFlow}>
                <div className="card-avatar receive-avatar">📥</div>
                <h3>Receive Files</h3>
                <p>Open the sender's link in any browser, or enter a 4-digit code.</p>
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
                <span
                  className={`link-pill ${linkRoute}`}
                  title={
                    linkInfo
                      ? (linkInfo.details && linkInfo.details.length
                          ? linkInfo.details
                              .map(
                                (d) =>
                                  `#${d.stripe} ${d.localType}/${d.remoteType} ${d.localAddress} ↔ ${d.remoteAddress} (${d.protocol}) ${
                                    d.relayed
                                      ? "relayed"
                                      : d.viaInternet
                                      ? "internet"
                                      : "direct"
                                  }${d.rttMs != null ? `, ${d.rttMs} ms` : ""}`
                              )
                              .join("\n")
                          : `${linkInfo.localType}/${linkInfo.remoteType} ${linkInfo.localAddress} ↔ ${linkInfo.remoteAddress} (${linkInfo.protocol})`) +
                        (linkInfo.laneCount != null ? `\n${linkInfo.laneCount} lanes open` : "")
                      : undefined
                  }
                >
                  {linkRoute === "relay"
                    ? "Relayed"
                    : linkRoute === "internet"
                    ? "Via internet (slow)"
                    : linkRoute === "mixed"
                    ? "Mixed path"
                    : "Direct"}
                  {linkInfo && linkInfo.mixed
                    ? ` • ${linkInfo.directCount} local`
                    : ""}
                  {linkInfo && linkInfo.rttMs != null ? ` • ${linkInfo.rttMs} ms` : ""}
                  {linkInfo && linkInfo.stripeCount > 1
                    ? ` • ${linkInfo.connectedPeers}/${linkInfo.stripeCount} links`
                    : ""}
                </span>
              )}
            </div>
            {linkFailed && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleRetryConnection}
              >
                🔄 Retry
              </button>
            )}
          </div>
        )}

        {/* A 4-digit connection on the same Wi-Fi can still route through the
            carrier (Android binds WebRTC to mobile data when the phone is a
            hotspot). Tell the sender to take the native TCP path instead. */}
        {role === "send" && step === "transferring" && IS_NATIVE_APP && linkRoute === "internet" && (
          <div className="lan-usb-tip" style={{ marginTop: 0, marginBottom: 16 }}>
            <strong>Both devices on the same Wi-Fi?</strong> This 4-digit transfer is going through
            the internet, so it is slow. Switch to <b>Fast Wi-Fi</b> — the other device just opens
            the link in its browser.
            <button
              type="button"
              className="btn btn-primary btn-sm full-width"
              style={{ marginTop: 10 }}
              onClick={switchToFastMode}
            >
              ⚡ Switch to Fast Wi-Fi
            </button>
          </div>
        )}

        {/* ================= SENDER VIEWS ================= */}
        {/* Choose transfer mode (native app only) */}
        {role === "send" && step === "choose_mode" && (
          <div className="card">
            <h2 className="card-title">How do you want to send?</h2>
            <p className="card-subtitle">
              <b>Fast Wi-Fi</b> is the fast path: the phone serves the files over direct TCP and the
              other device just opens a link in its browser — no app or code needed. <b>Internet</b>
              mode uses WebRTC and is only for devices on different networks; on the same Wi-Fi it
              goes through your mobile data and is 10–20× slower.
            </p>
            <div className="action-cards" style={{ marginTop: "18px" }}>
              <div className="action-card" onClick={startFastMode}>
                <div className="card-avatar send-avatar">⚡</div>
                <h3>
                  Fast Wi-Fi <span className="mode-badge">Recommended</span>
                </h3>
                <p>
                  Up to 20+ MB/s on 5 GHz (USB tethering is fastest). The other device just opens a
                  link in its browser.
                </p>
                <button type="button" className="btn btn-primary full-width">
                  Choose Files
                </button>
              </div>
              <div className="action-card" onClick={() => setStep("pick_files")}>
                <div className="card-avatar receive-avatar">🌐</div>
                <h3>Internet / WebRTC</h3>
                <p>Only for different networks. On the same Wi-Fi this is 10–20× slower and limited by your phone's upload.</p>
                <button type="button" className="btn btn-secondary full-width">
                  Continue
                </button>
              </div>
            </div>
          </div>
        )}

        {role === "send" && step === "lan_share" && (
          <LanShare
            info={lanInfo}
            status={lanStatus}
            files={lanFiles}
            version={CURRENT_VERSION}
            onStop={resetAll}
          />
        )}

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
            <p className="card-subtitle">
              Look at the sender's screen and enter the 4-digit code. If the sender gave you a
              link or QR code instead, open that — it is much faster.
            </p>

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
