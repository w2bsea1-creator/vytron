import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const packageDir = path.join(process.cwd(), "node_modules", "ffmpeg-static");
const binary = path.join(packageDir, "ffmpeg");

if (fs.existsSync(binary)) process.exit(0);

// Local development may intentionally use a system ffmpeg or FFMPEG_PATH.
// Vercel must have the binary in the function trace, so rebuild it there.
if (!process.env.VERCEL) {
  console.warn("ffmpeg-static binary is missing; set FFMPEG_PATH or run npm rebuild ffmpeg-static.");
  process.exit(0);
}

console.log("ffmpeg-static binary is missing; rebuilding it for the Vercel function trace");
const installer = path.join(packageDir, "install.js");
const result = spawnSync(process.execPath, [installer], { stdio: "inherit", env: process.env });
if (result.error) throw result.error;
if (result.status !== 0 || !fs.existsSync(binary)) {
  console.error("ffmpeg-static could not be provisioned; the download functions need this binary.");
  process.exit(1);
}
