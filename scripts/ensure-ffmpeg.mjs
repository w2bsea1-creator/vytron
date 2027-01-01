import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

const packageDir = path.join(process.cwd(), "node_modules", "ffmpeg-static");
const binary = path.join(packageDir, "ffmpeg");
const installer = path.join(packageDir, "install.js");

function usableBinary() {
  try {
    const stat = fs.statSync(binary);
    // A failed installer can leave an empty file, and build caches preserve it.
    if (!stat.isFile() || stat.size < 1_000_000 || (stat.mode & 0o111) === 0) return false;
    const result = spawnSync(binary, ["-version"], { encoding: "utf8", timeout: 15_000 });
    return result.status === 0 && /ffmpeg version/.test(result.stdout);
  } catch {
    return false;
  }
}

if (usableBinary()) process.exit(0);

// Lifecycle scripts may be skipped or their download may fail. The installer
// package ships the platform binary in its npm tarball, so no network fetch is
// needed to repair a missing or broken ffmpeg-static binary.
try {
  const registryBinary = require("@ffmpeg-installer/ffmpeg").path;
  fs.copyFileSync(registryBinary, binary);
  fs.chmodSync(binary, 0o755);
  if (usableBinary()) {
    console.log("Using the npm-packaged ffmpeg fallback.");
    process.exit(0);
  }
} catch {
  // The ffmpeg-static installer below remains the final recovery path.
}

// Local development can use a system ffmpeg or FFMPEG_PATH instead. A Vercel
// deployment must not ship a missing or broken binary in its function trace.
if (!process.env.VERCEL) {
  console.warn("ffmpeg-static binary is missing or unusable; set FFMPEG_PATH or run npm rebuild ffmpeg-static.");
  process.exit(0);
}

console.log("ffmpeg-static binary is missing or unusable; rebuilding it for the Vercel function trace");
fs.rmSync(binary, { force: true });
const result = spawnSync(process.execPath, [installer], { stdio: "inherit", env: process.env });
if (result.error) throw result.error;
if (result.status !== 0 || !usableBinary()) {
  console.error("ffmpeg-static could not be provisioned; the download functions need a working binary.");
  process.exit(1);
}
