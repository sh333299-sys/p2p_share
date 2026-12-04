import fs from "fs";

// 1. Patch AndroidManifest.xml safely
const manifestPath = "android/app/src/main/AndroidManifest.xml";
let manifest = fs.readFileSync(manifestPath, "utf8");
const perms = [
  "android.permission.CAMERA",
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.ACCESS_WIFI_STATE",
  "android.permission.CHANGE_WIFI_STATE",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE"
];

let additions = "";
for (const p of perms) {
  if (!manifest.includes(p)) {
    additions += `    <uses-permission android:name="${p}" />\n`;
  }
}
if (!manifest.includes("android.hardware.camera")) {
  additions += `    <uses-feature android:name="android.hardware.camera" android:required="false" />\n`;
  additions += `    <uses-feature android:name="android.hardware.camera.autofocus" android:required="false" />\n`;
}
if (additions) {
  manifest = manifest.replace("<application", additions + "    <application");
}
if (!manifest.includes("android:usesCleartextTraffic")) {
  manifest = manifest.replace("<application", '<application android:usesCleartextTraffic="true"');
}
fs.writeFileSync(manifestPath, manifest);

// 2. Patch versionCode and versionName in build.gradle
const gradlePath = "android/app/build.gradle";
let gradle = fs.readFileSync(gradlePath, "utf8");
const runNum = Number(process.env.RUN_NUMBER || 1);
const vCode = 100 + runNum;
const vName = `1.0.${runNum}`;
gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${vCode}`);
gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${vName}"`);

// 3. Configure persistent release keystore if provided in GitHub Secrets
if (process.env.SIGNING_KEY_BASE64) {
  fs.writeFileSync("android/app/release.keystore", Buffer.from(process.env.SIGNING_KEY_BASE64, "base64"));
  const ksPass = process.env.KEYSTORE_PASSWORD || "p2pshare123";
  const kAlias = process.env.KEY_ALIAS || "p2pshare";
  const kPass = process.env.KEY_PASSWORD || ksPass;
  const signingBlock = [
    "    signingConfigs {",
    "        release {",
    '            storeFile file("release.keystore")',
    `            storePassword "${ksPass}"`,
    `            keyAlias "${kAlias}"`,
    `            keyPassword "${kPass}"`,
    "        }",
    "    }"
  ].join("\n");
  gradle = gradle.replace("buildTypes {", `${signingBlock}\n\n    buildTypes {`);
  gradle = gradle.replace(
    /buildTypes\s*\{\s*release\s*\{/,
    "buildTypes {\n        release {\n            signingConfig signingConfigs.release"
  );
}
fs.writeFileSync(gradlePath, gradle);
console.log(`Configured Android build: versionCode=${vCode}, versionName=${vName}`);
