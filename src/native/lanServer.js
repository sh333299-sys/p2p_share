// src/native/lanServer.js
// Thin wrapper around the native LanServer plugin and the native file picker.
// Fast mode only exists in the Android app; the web build keeps using WebRTC.
/* global __APP_VERSION__ */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { FilePicker as NativeFilePicker } from "@capawesome/capacitor-file-picker";

export const LanServer = registerPlugin("LanServer");

const APP_VERSION = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "1.0.0";

export function canUseLanMode() {
  try {
    return Boolean(Capacitor && typeof Capacitor.isNativePlatform === "function" && Capacitor.isNativePlatform());
  } catch (e) {
    return false;
  }
}

// The picker hands back a content:// URI on Android. The native server streams
// straight from that URI, so a large file is never copied into app storage.
export async function pickFilesForLan() {
  const result = await NativeFilePicker.pickFiles({ limit: 0, readData: false });
  const files = Array.isArray(result && result.files) ? result.files : [];
  return files
    .filter((file) => file && (file.path || file.webPath))
    .map((file, index) => ({
      id: `f${Date.now().toString(36)}${index}`,
      name: file.name || `file-${index + 1}`,
      size: Number(file.size) || 0,
      mimeType: file.mimeType || "application/octet-stream",
      uri: file.path || file.webPath
    }));
}

export async function startLanServer(files, port = 8080) {
  return LanServer.start({
    port,
    // Shown on the receiver page so it is obvious which build is installed.
    version: APP_VERSION,
    files: files.map(({ id, name, size, mimeType, uri }) => ({ id, name, size, mimeType, uri }))
  });
}

export async function stopLanServer() {
  try {
    await LanServer.stop();
  } catch (e) {
    // Already stopped.
  }
}

export async function getLanServerStatus() {
  try {
    return await LanServer.getStatus();
  } catch (e) {
    return null;
  }
}

// One tap to the system hotspot + USB tethering screen (5 GHz band toggle).
export async function openNetworkSettings(which = "tether") {
  try {
    await LanServer.openSettings({ which });
    return true;
  } catch (e) {
    return false;
  }
}
