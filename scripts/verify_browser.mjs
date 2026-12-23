import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SERVER_HOST = "127.0.0.1";
const SERVER_PORT = 18088;
const SERVER_URL = `http://${SERVER_HOST}:${SERVER_PORT}`;
const CDP_PORT = 19222;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const CHROME_PATH = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

const WORK_DIR = path.join(REPO_ROOT, "work");
const SHOTS_DIR = path.join(WORK_DIR, "shots");
const PROFILE_DIR = path.join(WORK_DIR, "chrome-verify-profile");

const WEAPON_IDX = {
  assault_rifle: 0,
  battle_rifle: 1,
  shotgun: 7,
  sniper_rifle: 8,
  plasma_pistol: 10,
  needler: 15,
  rocket_launcher: 17,
  spartan_laser: 18,
  energy_blade: 21,
  gravity_hammer: 22,
};

const EQUIP_IDX = {
  bubbleshield: 0,
};

const KEY_CODES = {
  KeyW: { key: "w", code: 87 },
  KeyA: { key: "a", code: 65 },
  KeyS: { key: "s", code: 83 },
  KeyD: { key: "d", code: 68 },
  KeyG: { key: "g", code: 71 },
  KeyX: { key: "x", code: 88 },
  KeyQ: { key: "q", code: 81 },
  KeyR: { key: "r", code: 82 },
  Space: { key: " ", code: 32 },
  Tab: { key: "Tab", code: 9 },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(proc) {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

async function stopChild(proc, name) {
  if (!isAlive(proc)) return;
  try {
    proc.kill();
  } catch (_) {}
  const deadline = Date.now() + 3000;
  while (isAlive(proc) && Date.now() < deadline) {
    await sleep(100);
  }
  if (isAlive(proc)) {
    try {
      proc.kill("SIGKILL");
    } catch (_) {}
  }
  console.log(`[cleanup] stopped ${name} (pid=${proc.pid})`);
}

function runCommand(cmd, args, cwd = REPO_ROOT) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(-800)}`));
      }
    });
  });
}

async function waitForHttpOk(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr?.message || "unknown error"}`);
}

async function waitForCdpTarget(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${CDP_URL}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for CDP target: ${lastErr?.message || "no page target"}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || "connection failed"}`)));
      ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
        } catch {
          return;
        }
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
            } else {
              entry.resolve(msg.result || {});
            }
          }
        } else if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of handlers) {
              try {
                fn(msg.params || {});
              } catch (_) {}
            }
          }
        }
      });
      ws.addEventListener("close", () => {
        for (const entry of this.pending.values()) {
          entry.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation exception";
      throw new Error(text);
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    try {
      this.ws?.close();
    } catch (_) {}
  }
}

function launchServer() {
  const args = ["scripts/serve.py", "--host", SERVER_HOST, "--port", String(SERVER_PORT)];
  if (process.env.H3_VERIFY_SOLO === "1") args.push("--solo");
  if (process.env.H3_VERIFY_WEB_DIR) args.push("--web-dir", process.env.H3_VERIFY_WEB_DIR);
  const proc = spawn("python", args, {
    windowsHide: true,
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => process.stdout.write(`[serve] ${d}`));
  proc.stderr.on("data", (d) => process.stderr.write(`[serve:err] ${d}`));
  return proc;
}

function launchChrome(useSwiftShader = false) {
  const args = [
    "--headless=new",
    "--mute-audio",
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    "--window-size=1280,720",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--use-gl=angle",
    useSwiftShader ? "--use-angle=swiftshader" : "--use-angle=d3d11",
    ...(useSwiftShader ? ["--enable-unsafe-swiftshader"] : []),
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "about:blank",
  ];
  const proc = spawn(CHROME_PATH, args, {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (d) => {
    const txt = d.toString().trim();
    if (txt && !txt.includes("DevTools listening")) {
      // Keep stderr concise
    }
  });
  return proc;
}

async function keyDown(cdp, code) {
  const info = KEY_CODES[code] || { key: code, code: 0 };
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    code,
    key: info.key,
    windowsVirtualKeyCode: info.code,
  });
}

async function keyUp(cdp, code) {
  const info = KEY_CODES[code] || { key: code, code: 0 };
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    code,
    key: info.key,
    windowsVirtualKeyCode: info.code,
  });
}

async function tapKey(cdp, code, holdMs = 90) {
  await keyDown(cdp, code);
  await sleep(holdMs);
  await keyUp(cdp, code);
}

async function mouseDown(cdp, button = "left", x = 640, y = 360) {
  const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button,
    buttons,
    clickCount: 1,
  });
}

async function mouseUp(cdp, button = "left", x = 640, y = 360) {
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button,
    buttons: 0,
    clickCount: 1,
  });
}

async function installVirtualGamepad(cdp) {
  await cdp.evaluate(`(() => {
    if (window.__VIRTUAL_PAD__) return;
    const pad = {
      id: "VerifyVirtualPad",
      index: 0,
      connected: true,
      mapping: "standard",
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
    };
    window.__VIRTUAL_PAD__ = pad;
    navigator.getGamepads = () => [pad, null, null, null];
  })()`);
}

async function setPadLook(cdp, rx = 0, ry = 0, lx = 0, ly = 0) {
  await cdp.evaluate(`(() => {
    const pad = window.__VIRTUAL_PAD__;
    if (!pad) return;
    pad.axes[0] = ${lx};
    pad.axes[1] = ${ly};
    pad.axes[2] = ${rx};
    pad.axes[3] = ${ry};
  })()`);
}

async function turnCamera(cdp, rx, ry, durationMs) {
  await setPadLook(cdp, rx, ry, 0, 0);
  await sleep(durationMs);
  await setPadLook(cdp, 0, 0, 0, 0);
}

function isPlayerAlive(stats) {
  const hud = stats?.hud;
  if (!hud) return false;
  if (hud.player && hud.player.alive !== undefined) return Boolean(hud.player.alive);
  return hud.alive !== false;
}

function getSpawnSeq(stats) {
  return stats?.hud?.player?.spawn_seq ?? null;
}

async function ensureAlive(cdp, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    if (isPlayerAlive(stats)) {
      return stats;
    }
    await sleep(250);
  }
  return await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
}

async function ensureUnzoomed(cdp) {
  for (let i = 0; i < 4; i++) {
    const stats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    const zl = stats?.hud?.zoom_level ?? -1;
    if (zl < 0) return stats;
    await mouseDown(cdp, "right", 640, 360);
    await sleep(50);
    await mouseUp(cdp, "right", 640, 360);
    await sleep(160);
  }
  return await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
}

function decodePngPixels(pngBuf) {
  if (pngBuf.length < 33 || pngBuf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Invalid PNG buffer");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatChunks = [];
  while (pos + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(pos);
    const type = pngBuf.toString("ascii", pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > pngBuf.length) break;
    if (type === "IHDR") {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
    } else if (type === "IDAT") {
      idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    pos = dataEnd + 4;
  }
  if (!width || !height || bitDepth !== 8) {
    throw new Error(`Unsupported PNG format: ${width}x${height} depth=${bitDepth} color=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const pixels = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };
  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1);
    const filter = raw[rowIn];
    const rowOut = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + 1 + x];
      const left = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const up = y > 0 ? pixels[prevRow + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[prevRow + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paeth(left, up, upLeft)) & 0xff;
      pixels[rowOut + x] = recon;
    }
  }
  return { width, height, bpp, pixels };
}

async function sampleCenterViewportStats(cdp, clip = { x: 240, y: 120, width: 800, height: 420, scale: 0.05 }) {
  const pngRes = await cdp.send("Page.captureScreenshot", {
    format: "png",
    clip,
  });
  const { width, height, bpp, pixels } = decodePngPixels(Buffer.from(pngRes.data, "base64"));
  const lumas = [];
  let sum = 0;
  let darkCount = 0;
  let brightCount = 0;
  for (let i = 0; i < width * height; i++) {
    const o = i * bpp;
    const r = pixels[o];
    const g = bpp >= 3 ? pixels[o + 1] : r;
    const b = bpp >= 3 ? pixels[o + 2] : r;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumas.push(y);
    sum += y;
    if (y < 48) darkCount++;
    if (y >= 105) brightCount++;
  }
  const n = lumas.length || 1;
  const meanLuma = sum / n;
  let varSum = 0;
  for (const y of lumas) {
    const d = y - meanLuma;
    varSum += d * d;
  }
  const stdLuma = Math.sqrt(varSum / n);
  lumas.sort((a, b) => a - b);
  const p90Luma = lumas[Math.min(n - 1, Math.floor(n * 0.9))];
  const darkFrac = darkCount / n;
  const brightFrac = brightCount / n;
  const score = meanLuma + 0.55 * p90Luma + 0.8 * stdLuma - 70 * darkFrac + 35 * brightFrac;
  return { meanLuma, p90Luma, stdLuma, darkFrac, brightFrac, score };
}

function isViewObstructed(view) {
  return view.meanLuma < 68 || view.p90Luma < 118 || view.stdLuma < 20 || view.darkFrac > 0.52;
}

function isViewClearlyOpen(view) {
  return view.meanLuma >= 66 && view.p90Luma >= 122 && view.stdLuma >= 26 && view.darkFrac < 0.42;
}

async function ensureOpenArenaView(cdp, viewState, forceScan = false) {
  let stats = await ensureAlive(cdp);
  stats = await ensureUnzoomed(cdp);
  const curSeq = getSpawnSeq(stats);
  const respawned = viewState && curSeq !== null && viewState.spawnSeq !== null && curSeq !== viewState.spawnSeq;

  let view = await sampleCenterViewportStats(cdp);
  if (!forceScan && !respawned && !isViewObstructed(view)) {
    if (viewState) viewState.spawnSeq = curSeq;
    return { stats, view };
  }

  // Sweep full 360° in ~30° steps (12 * 202ms @ rx=1.0 => 12 * 0.525 rad ≈ 6.30 rad ≈ 361°)
  let bestStep = 0;
  let bestScore = view.score + (stats?.hud?.red_reticle ? 45 : 0);
  const maxSteps = 12;
  const stepRx = 1.0;
  const stepMs = 202;
  for (let step = 1; step <= maxSteps; step++) {
    await turnCamera(cdp, stepRx, 0, stepMs);
    await sleep(70);
    stats = await ensureAlive(cdp);
    view = await sampleCenterViewportStats(cdp);
    const hasRed = Boolean(stats?.hud?.red_reticle);
    const s = view.score + (hasRed ? 45 : 0);
    if (s > bestScore) {
      bestScore = s;
      bestStep = step;
    }
    if (isViewClearlyOpen(view) && (hasRed || view.brightFrac >= 0.30)) {
      console.log(
        `[frame] open arena lock at step ${step} (mean=${view.meanLuma.toFixed(1)}, p90=${view.p90Luma.toFixed(1)}, std=${view.stdLuma.toFixed(1)}, dark=${(view.darkFrac * 100).toFixed(0)}%, red=${hasRed})`
      );
      if (viewState) viewState.spawnSeq = getSpawnSeq(stats);
      return { stats, view };
    }
  }

  // From step 12 (~360° = back at 0°), turn via shortest path to bestStep
  if (bestStep > 0 && bestStep < maxSteps) {
    const goRight = bestStep <= maxSteps / 2;
    const count = goRight ? bestStep : maxSteps - bestStep;
    const dir = goRight ? stepRx : -stepRx;
    for (let i = 0; i < count; i++) {
      await turnCamera(cdp, dir, 0, stepMs);
      await sleep(50);
    }
  }
  stats = await ensureAlive(cdp);
  view = await sampleCenterViewportStats(cdp);
  console.log(
    `[frame] best arena heading step=${bestStep} (mean=${view.meanLuma.toFixed(1)}, p90=${view.p90Luma.toFixed(1)}, std=${view.stdLuma.toFixed(1)}, dark=${(view.darkFrac * 100).toFixed(0)}%)`
  );
  if (viewState) viewState.spawnSeq = getSpawnSeq(stats);
  return { stats, view };
}

async function ensureZoomed(cdp, targetLevel = 0) {
  for (let i = 0; i < 4; i++) {
    const stats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    const zl = stats?.hud?.zoom_level ?? -1;
    if (zl === targetLevel || (targetLevel >= 0 && zl >= 0 && i > 0)) return stats;
    await mouseDown(cdp, "right", 640, 360);
    await sleep(60);
    await mouseUp(cdp, "right", 640, 360);
    await sleep(240);
  }
  return await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
}

async function equipAndVerify(cdp, weaponId, waitMs = 800, viewState = null) {
  const idx = WEAPON_IDX[weaponId];
  if (idx === undefined) throw new Error(`Unknown weapon id: ${weaponId}`);
  await ensureAlive(cdp);
  await ensureUnzoomed(cdp);
  await cdp.evaluate(`window.__HALO3_DEBUG__.equipWeapon(${idx})`);
  await sleep(waitMs);
  let stats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
  if (!isPlayerAlive(stats) || stats?.hud?.weapon?.id !== weaponId) {
    await ensureAlive(cdp);
    await ensureUnzoomed(cdp);
    await cdp.evaluate(`window.__HALO3_DEBUG__.equipWeapon(${idx})`);
    await sleep(waitMs);
    stats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
  }
  if (viewState) {
    const curSeq = getSpawnSeq(stats);
    const view = await sampleCenterViewportStats(cdp);
    if ((curSeq !== null && viewState.spawnSeq !== null && curSeq !== viewState.spawnSeq) || isViewObstructed(view)) {
      await ensureOpenArenaView(cdp, viewState, isViewObstructed(view));
      // Re-verify weapon stayed equipped & settled if respawn happened during sweep
      const after = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
      if (!isPlayerAlive(after) || after?.hud?.weapon?.id !== weaponId) {
        await ensureAlive(cdp);
        await cdp.evaluate(`window.__HALO3_DEBUG__.equipWeapon(${idx})`);
        await sleep(waitMs);
      }
    } else if (curSeq !== null) {
      viewState.spawnSeq = curSeq;
    }
  }
}

async function captureShot(cdp, baseName, screenshots) {
  const pngRes = await cdp.send("Page.captureScreenshot", { format: "png" });
  const pngBuf = Buffer.from(pngRes.data, "base64");
  const finalName = `${baseName}.png`;
  const outPath = path.join(SHOTS_DIR, finalName);
  fs.writeFileSync(outPath, pngBuf);
  screenshots.push({
    file: path.relative(REPO_ROOT, outPath).replace(/\\/g, "/"),
    bytes: pngBuf.byteLength,
  });
  console.log(`[shot] ${finalName} (${(pngBuf.byteLength / 1024).toFixed(1)} KB)`);
}

async function captureGif(cdp, gifName, frameCount, intervalMs, actionFn, gifs) {
  const tmpDir = path.join(SHOTS_DIR, `gif_tmp_${gifName.replace(/\.gif$/i, "")}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  console.log(`[gif] capturing ${gifName} (${frameCount} frames @ ~${intervalMs}ms)...`);
  try {
    for (let i = 0; i < frameCount; i++) {
      const t0 = Date.now();
      if (actionFn) {
        await actionFn(i, frameCount);
      }
      const pngRes = await cdp.send("Page.captureScreenshot", { format: "png" });
      const framePath = path.join(tmpDir, `frame_${String(i).padStart(3, "0")}.png`);
      fs.writeFileSync(framePath, Buffer.from(pngRes.data, "base64"));
      const elapsed = Date.now() - t0;
      const wait = Math.max(0, intervalMs - elapsed);
      if (wait > 0) await sleep(wait);
    }

    const outGifPath = path.join(SHOTS_DIR, gifName);
    const inputPattern = path.join(tmpDir, "frame_%03d.png");
    await runCommand("ffmpeg", [
      "-y",
      "-framerate",
      "12",
      "-i",
      inputPattern,
      "-vf",
      "scale=512:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=96:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
      outGifPath,
    ]);

    const { stdout: probeOut } = await runCommand("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_frames",
      "-show_entries",
      "stream=codec_name,width,height,nb_read_frames",
      "-of",
      "json",
      outGifPath,
    ]);
    const probeJson = JSON.parse(probeOut);
    const stream = probeJson.streams?.[0] || {};
    const bytes = fs.statSync(outGifPath).size;

    gifs.push({
      file: path.relative(REPO_ROOT, outGifPath).replace(/\\/g, "/"),
      bytes,
      width: stream.width ?? 640,
      height: stream.height ?? 360,
      frames: Number(stream.nb_read_frames ?? frameCount),
      codec: stream.codec_name ?? "gif",
    });
    console.log(`[gif] ${gifName} (${(bytes / 1024).toFixed(1)} KB, ${stream.width}x${stream.height}, ${stream.nb_read_frames} frames)`);
  } finally {
    await setPadLook(cdp, 0, 0, 0, 0);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function setupSession(cdp, telemetry) {
  // This is the test-only origin in chrome-verify-profile. Keep application
  // data across reloads within a test but never across unrelated test runs.
  await cdp.send("Storage.clearDataForOrigin", { origin: SERVER_URL, storageTypes: "local_storage" });
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Network.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const requestBytes = new Map();

  cdp.on("Runtime.exceptionThrown", (params) => {
    const d = params.exceptionDetails || {};
    const msg = d.exception?.description || d.text || "Uncaught exception";
    telemetry.pageExceptions.push(msg);
    console.error(`[page-exception] ${msg}`);
  });

  cdp.on("Runtime.consoleAPICalled", (params) => {
    const text = (params.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
    if (params.type === "error") {
      telemetry.consoleErrors.push(text);
      console.error(`[console.error] ${text}`);
    } else if (params.type === "warning") {
      telemetry.consoleWarnings.push(text);
    }
  });

  cdp.on("Log.entryAdded", (params) => {
    const entry = params.entry || {};
    if (entry.level === "error") {
      if (typeof entry.url === "string" && entry.url.endsWith("/favicon.ico")) {
        telemetry.favicon404 = true;
        return;
      }
      const msg = `${entry.source || "browser"}: ${entry.text || ""}`;
      telemetry.consoleErrors.push(msg);
      console.error(`[log.error] ${msg}`);
    }
  });

  cdp.on("Network.responseReceived", (params) => {
    const res = params.response || {};
    if (res.status >= 400) {
      if (typeof res.url === "string" && res.url.endsWith("/favicon.ico") && res.status === 404) {
        telemetry.favicon404 = true;
        return;
      }
      telemetry.failedRequests.push({
        url: res.url,
        status: res.status,
        statusText: res.statusText || "",
      });
      console.error(`[http-${res.status}] ${res.url}`);
    }
    const cl = Number(res.headers?.["content-length"] || res.headers?.["Content-Length"] || 0);
    if (cl > 0) requestBytes.set(params.requestId, cl);
  });

  cdp.on("Network.loadingFinished", (params) => {
    const bytes = params.encodedDataLength > 0 ? params.encodedDataLength : (requestBytes.get(params.requestId) || 0);
    telemetry.totalTransferredBytes += bytes;
    requestBytes.delete(params.requestId);
  });

  cdp.on("Network.loadingFailed", (params) => {
    if (params.canceled) return;
    telemetry.failedRequests.push({
      url: params.requestId,
      status: 0,
      statusText: params.errorText || "loadingFailed",
    });
  });
}

async function checkWebGL2(cdp) {
  return cdp.evaluate(`(() => {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2");
    if (!gl) return { ok: false };
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      ok: true,
      version: gl.getParameter(gl.VERSION),
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    };
  })()`);
}

async function loadPageAndWaitReady(cdp, telemetry, query = "", origin = SERVER_URL) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await cdp.evaluate("window.__H3_NAV_STALE__ = true").catch(() => {});
    await cdp.send("Page.navigate", { url: `${origin}/${query}` });

    const bootDeadline = Date.now() + 25000;
    let bootError = null;
    while (Date.now() < bootDeadline) {
      let state;
      try {
        state = await cdp.evaluate(`(() => {
          if (window.__H3_NAV_STALE__) return { stale: true };
          const lt = document.getElementById("load-text")?.textContent || "";
          const dbg = window.__HALO3_DEBUG__;
          const entering = document.getElementById("lobby-screen")?.dataset.transition==="entering";
          return { stale: false, loadText: lt, hasDebug: Boolean(dbg), entering, stats: dbg ? dbg.getStats() : null };
        })()`);
      } catch (err) {
        if (/navigated or closed|Execution context was destroyed|Cannot find context/i.test(err.message)) {
          await sleep(100);
          continue;
        }
        throw err;
      }
      if (state?.stale) {
        await sleep(100);
        continue;
      }
      if (state.loadText.startsWith("Error:")) {
        bootError = state.loadText;
        break;
      }
      if (state.hasDebug && state.stats && !state.entering) {
        return state.stats;
      }
      await sleep(250);
    }

    if (attempt === 0 && bootError && /wasm|magic|compile|instantiate|fetch/i.test(bootError)) {
      console.warn(`[boot] transient wasm/asset error (${bootError}); waiting 1.5s and retrying...`);
      telemetry.consoleErrors.length = 0;
      telemetry.pageExceptions.length = 0;
      await sleep(1500);
      continue;
    }
    throw new Error(bootError ? `Frontend boot error: ${bootError}` : "Timed out waiting 25s for window.__HALO3_DEBUG__ / asset load");
  }
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  // Clean previous screenshots, GIFs, report, and temp frame dirs
  for (const name of fs.readdirSync(SHOTS_DIR)) {
    const full = path.join(SHOTS_DIR, name);
    if (name.startsWith("gif_tmp_") && fs.statSync(full).isDirectory()) {
      fs.rmSync(full, { recursive: true, force: true });
    } else if (/\.(png|jpg|jpeg|gif|json)$/i.test(name)) {
      fs.unlinkSync(full);
    }
  }

  let serverProc = null;
  let chromeProc = null;
  let cdp = null;

  const cleanup = async () => {
    if (cdp) {
      cdp.close();
      cdp = null;
    }
    await stopChild(chromeProc, "chrome.exe");
    chromeProc = null;
    await stopChild(serverProc, "serve.py");
    serverProc = null;
  };

  process.on("SIGINT", async () => {
    await cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", async () => {
    await cleanup();
    process.exit(143);
  });

  try {
    serverProc = launchServer();
    await waitForHttpOk(`${SERVER_URL}/`, 15000);
    console.log(`[serve] ready at ${SERVER_URL}`);

    let useSwiftShader = false;
    let webglInfo = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      chromeProc = launchChrome(useSwiftShader);
      const target = await waitForCdpTarget(15000);
      cdp = new CdpClient(target.webSocketDebuggerUrl);
      await cdp.connect();
      webglInfo = await checkWebGL2(cdp);
      if (webglInfo && webglInfo.ok) {
        console.log(`[webgl2] active (${useSwiftShader ? "swiftshader" : "d3d11"}): ${webglInfo.renderer}`);
        break;
      }
      console.warn(`[webgl2] context unavailable with ${useSwiftShader ? "swiftshader" : "d3d11"}`);
      cdp.close();
      cdp = null;
      await stopChild(chromeProc, "chrome.exe");
      chromeProc = null;
      if (attempt === 0) {
        useSwiftShader = true;
      } else {
        throw new Error("Headless Chrome failed to create a WebGL2 context (both d3d11 and swiftshader failed)");
      }
    }

    const telemetry = {
      totalTransferredBytes: 0,
      consoleErrors: [],
      consoleWarnings: [],
      pageExceptions: [],
      failedRequests: [],
      favicon404: false,
    };
    await setupSession(cdp, telemetry);

    let stats = await loadPageAndWaitReady(cdp, telemetry);

    if (stats.simReady || !stats.inLobby || stats.render) {
      throw Error("Expected a lobby with no loaded game or renderer");
    }
    const lobbyBytes=stats.payloadBytes;
    const screenshots = [];
    const gifs = [];
    await captureShot(cdp, "01_lobby", screenshots);
    const mode = "full_match";
    // Start 8-player match: mode 4 (Sandbox Showcase), 7 bots.
    await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(4, 7)");
    stats=await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    const hasSim=stats.simReady, simVersion=stats.simVersion;
    if (!hasSim || simVersion < 2) {
      throw new Error('Failed to initialize the simulation at game start');
    }
    await installVirtualGamepad(cdp);
    await sleep(1600);

    // Sample steady-state FPS during active 8-player match after warmup
    const startStats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    const steadyFpsMatch = Number((startStats.render?.fps ?? 0).toFixed(1));
    const t0 = startStats.hud?.tick ?? startStats.hud?.ticks ?? 0;

    const viewState = { spawnSeq: getSpawnSeq(startStats) };

    // Ensure initial camera overlooks Guardian's sunlit center arena (never staring into a close pillar)
    await ensureOpenArenaView(cdp, viewState);

    // 02: Battle Rifle + live Guardian view (800ms settle for full Halo 3 idle combat stance)
    await equipAndVerify(cdp, "battle_rifle", 800, viewState);
    await captureShot(cdp, "02_match_battle_rifle", screenshots);

    // 03: Assault Rifle
    await equipAndVerify(cdp, "assault_rifle", 800, viewState);
    await captureShot(cdp, "03_assault_rifle", screenshots);

    // 04: Gravity Hammer
    await equipAndVerify(cdp, "gravity_hammer", 800, viewState);
    await captureShot(cdp, "04_gravity_hammer", screenshots);

    // 05: Energy Sword
    await equipAndVerify(cdp, "energy_blade", 800, viewState);
    await captureShot(cdp, "05_energy_blade", screenshots);

    // 06: Needler
    await equipAndVerify(cdp, "needler", 800, viewState);
    await captureShot(cdp, "06_needler", screenshots);

    // 07: Rocket Launcher (hipfire, unzoomed)
    await equipAndVerify(cdp, "rocket_launcher", 800, viewState);
    await captureShot(cdp, "07_rocket_launcher", screenshots);

    // 08: Sniper Rifle (hipfire, unzoomed)
    await equipAndVerify(cdp, "sniper_rifle", 800, viewState);
    await captureShot(cdp, "08_sniper_rifle", screenshots);

    // 09: Sniper Rifle Zoom Scope — pitch slightly level/up toward Guardian's towers and sweep until inner reticle frames detailed arena
    await equipAndVerify(cdp, "sniper_rifle", 800, viewState);
    await ensureOpenArenaView(cdp, viewState);
    await turnCamera(cdp, 0, -0.35, 130);
    const innerClip = { x: 440, y: 210, width: 400, height: 300, scale: 0.08 };
    const scopeSteps = 8;
    const scopeStepRx = 1.0;
    const scopeStepMs = 302; // ~45° per step => 8 steps = 360°
    let bestScopeStep = 0;
    let bestScopeScore = -1e9;
    let lockedScope = false;
    let scopeSpawnSeq = getSpawnSeq(await cdp.evaluate("window.__HALO3_DEBUG__.getStats()"));
    for (let scopeTry = 0; scopeTry < scopeSteps; scopeTry++) {
      const sStats = await ensureZoomed(cdp, 0);
      await sleep(120);
      const curSeq = getSpawnSeq(sStats);
      if (curSeq !== null && scopeSpawnSeq !== null && curSeq !== scopeSpawnSeq) {
        scopeSpawnSeq = curSeq;
        bestScopeStep = scopeTry;
        bestScopeScore = -1e9;
      }
      const scopedView = await sampleCenterViewportStats(cdp, innerClip);
      const scopeScore =
        scopedView.meanLuma + 0.55 * scopedView.p90Luma + 1.5 * scopedView.stdLuma - 80 * scopedView.darkFrac;
      console.log(
        `[scope] step ${scopeTry} zoom=${sStats?.hud?.zoom_level}: mean=${scopedView.meanLuma.toFixed(1)}, p90=${scopedView.p90Luma.toFixed(1)}, std=${scopedView.stdLuma.toFixed(1)}, dark=${(scopedView.darkFrac * 100).toFixed(0)}%`
      );
      if (sStats?.hud?.zoom_level >= 0 && scopeScore > bestScopeScore) {
        bestScopeScore = scopeScore;
        bestScopeStep = scopeTry;
      }
      if (
        sStats?.hud?.zoom_level >= 0 &&
        scopedView.meanLuma >= 66 &&
        scopedView.p90Luma >= 112 &&
        scopedView.stdLuma >= 22 &&
        scopedView.darkFrac < 0.38
      ) {
        lockedScope = true;
        break;
      }
      await ensureUnzoomed(cdp);
      await turnCamera(cdp, scopeStepRx, 0, scopeStepMs);
      await sleep(70);
      const recheck = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
      if (!isPlayerAlive(recheck) || recheck?.hud?.weapon?.id !== "sniper_rifle") {
        await equipAndVerify(cdp, "sniper_rifle", 800, viewState);
        await ensureOpenArenaView(cdp, viewState);
        await turnCamera(cdp, 0, -0.35, 130);
        scopeSpawnSeq = getSpawnSeq(await cdp.evaluate("window.__HALO3_DEBUG__.getStats()"));
        bestScopeStep = scopeTry + 1;
        bestScopeScore = -1e9;
      }
    }
    if (!lockedScope && bestScopeStep > 0 && bestScopeStep < scopeSteps) {
      await ensureUnzoomed(cdp);
      const delta = scopeSteps - bestScopeStep;
      const goRight = bestScopeStep <= scopeSteps / 2 && delta > bestScopeStep;
      const count = goRight ? bestScopeStep : delta;
      const dir = goRight ? scopeStepRx : -scopeStepRx;
      for (let i = 0; i < count; i++) {
        await turnCamera(cdp, dir, 0, scopeStepMs);
        await sleep(50);
      }
    }
    await ensureZoomed(cdp, 0);
    await sleep(120);
    await captureShot(cdp, "09_sniper_scope", screenshots);
    await ensureUnzoomed(cdp);
    await turnCamera(cdp, 0, 0.35, 130);

    // 10: Spartan Laser (hipfire, unzoomed)
    await equipAndVerify(cdp, "spartan_laser", 800, viewState);
    await captureShot(cdp, "10_spartan_laser", screenshots);

    // 11: Bubble Shield deployed + live combat (verify alive + same spawn + open view + bubble shield deployed)
    for (let attempt = 0; attempt < 3; attempt++) {
      await ensureAlive(cdp, 7000);
      await equipAndVerify(cdp, "battle_rifle", 800, viewState);
      await ensureOpenArenaView(cdp, viewState, false);
      const preSeq = viewState.spawnSeq;
      await cdp.evaluate(`window.__HALO3_DEBUG__.equipEquipment(${EQUIP_IDX.bubbleshield})`);
      await sleep(220);
      await tapKey(cdp, "KeyX", 100);
      await sleep(180);
      await keyDown(cdp, "KeyS");
      await sleep(180);
      await keyUp(cdp, "KeyS");
      await sleep(120);
      const cur = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
      const curSeq = getSpawnSeq(cur);
      const view = await sampleCenterViewportStats(cdp);
      if (isPlayerAlive(cur) && !cur?.hud?.equipment && (preSeq === null || curSeq === preSeq) && !isViewObstructed(view)) {
        break;
      }
      if (curSeq !== null) viewState.spawnSeq = curSeq;
    }
    await captureShot(cdp, "11_bubbleshield_combat", screenshots);

    // 12: Plasma Pistol (Covenant plasma showcase in open Guardian arena)
    await equipAndVerify(cdp, "plasma_pistol", 800, viewState);
    await ensureOpenArenaView(cdp, viewState, false);
    await captureShot(cdp, "12_plasma_pistol", screenshots);

    // GIF 1: combat_firefight.gif (36 frames @ ~80ms = ~2.9s live firefight: advance toward center bridge, jump, BR + Needler bursts, frag grenade, strafing, yaw sweep)
    await equipAndVerify(cdp, "battle_rifle", 800, viewState);
    await keyDown(cdp, "KeyW");
    await captureGif(
      cdp,
      "combat_firefight.gif",
      36,
      80,
      async (i) => {
        if (i === 0) await setPadLook(cdp, 0.35, -0.04, 0, 0);
        if (i === 2) await mouseDown(cdp, "left", 640, 360);
        if (i === 5) await tapKey(cdp, "Space", 70);
        if (i === 10) await mouseUp(cdp, "left", 640, 360);
        if (i === 12) await tapKey(cdp, "KeyG", 70);
        if (i === 14) {
          await keyUp(cdp, "KeyW");
          await keyDown(cdp, "KeyA");
          await setPadLook(cdp, -0.45, 0.03, 0, 0);
          await cdp.evaluate(`window.__HALO3_DEBUG__.equipWeapon(${WEAPON_IDX.needler})`);
        }
        if (i === 18) await mouseDown(cdp, "left", 640, 360);
        if (i === 25) {
          await keyUp(cdp, "KeyA");
          await keyDown(cdp, "KeyD");
          await setPadLook(cdp, 0.4, 0, 0, 0);
        }
        if (i === 32) await mouseUp(cdp, "left", 640, 360);
      },
      gifs
    );
    await mouseUp(cdp, "left", 640, 360);
    await keyUp(cdp, "KeyW");
    await keyUp(cdp, "KeyA");
    await keyUp(cdp, "KeyD");
    await setPadLook(cdp, 0, 0, 0, 0);
    await sleep(250);

    // GIF 2: combat_sandbox.gif (36 frames @ ~80ms = ~2.9s power-weapon & equipment action: Gravity Hammer + Energy Sword + Rocket Launcher + Bubble Shield while moving)
    await equipAndVerify(cdp, "gravity_hammer", 800, viewState);
    await cdp.evaluate(`window.__HALO3_DEBUG__.equipEquipment(${EQUIP_IDX.bubbleshield})`);
    await sleep(200);
    await keyDown(cdp, "KeyW");
    await captureGif(
      cdp,
      "combat_sandbox.gif",
      36,
      80,
      async (i) => {
        if (i === 0) await setPadLook(cdp, 0.35, -0.03, 0, 0);
        if (i === 3) await mouseDown(cdp, "left", 640, 360); // Gravity Hammer swing
        if (i === 7) await mouseUp(cdp, "left", 640, 360);
        if (i === 10) {
          await keyUp(cdp, "KeyW");
          await keyDown(cdp, "KeyD");
          await setPadLook(cdp, -0.45, 0.02, 0, 0);
          await cdp.evaluate(`window.__HALO3_DEBUG__.equipWeapon(${WEAPON_IDX.energy_blade})`);
        }
        if (i === 14) await mouseDown(cdp, "left", 640, 360); // Energy Sword slash/lunge
        if (i === 18) await mouseUp(cdp, "left", 640, 360);
        if (i === 20) {
          await keyUp(cdp, "KeyD");
          await keyDown(cdp, "KeyS");
          await setPadLook(cdp, 0.45, -0.04, 0, 0);
          await cdp.evaluate(`window.__HALO3_DEBUG__.equipWeapon(${WEAPON_IDX.rocket_launcher})`);
        }
        if (i === 24) await tapKey(cdp, "KeyX", 80); // Deploy Bubble Shield while moving
        if (i === 28) await mouseDown(cdp, "left", 640, 360); // Fire Rocket downrange
        if (i === 32) await mouseUp(cdp, "left", 640, 360);
      },
      gifs
    );
    await mouseUp(cdp, "left", 640, 360);
    await keyUp(cdp, "KeyS");
    await keyUp(cdp, "KeyW");
    await keyUp(cdp, "KeyD");
    await setPadLook(cdp, 0, 0, 0, 0);
    await sleep(200);

    // 13: Mid-firefight hero action still — strictly ALIVE, open arena framed (never staring into a trunk), firing Battle Rifle
    for (let heroTry = 0; heroTry < 3; heroTry++) {
      await ensureAlive(cdp, 7000);
      await equipAndVerify(cdp, "battle_rifle", 800, viewState);
      let { view } = await ensureOpenArenaView(cdp, viewState, false);
      if (isViewObstructed(view)) {
        await keyDown(cdp, heroTry % 2 === 0 ? "KeyS" : "KeyD");
        await sleep(380);
        await keyUp(cdp, heroTry % 2 === 0 ? "KeyS" : "KeyD");
        ({ view } = await ensureOpenArenaView(cdp, viewState, false));
      }
      await mouseDown(cdp, "left", 640, 360);
      await sleep(75);
      const preStats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
      const fireView = await sampleCenterViewportStats(cdp);
      if (isPlayerAlive(preStats) && !isViewObstructed(fireView)) {
        break;
      }
      await mouseUp(cdp, "left", 640, 360);
    }
    await captureShot(cdp, "13_combat_action", screenshots);
    await mouseUp(cdp, "left", 640, 360);

    stats = await cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    const t1 = stats.hud?.tick ?? stats.hud?.ticks ?? 0;
    const ticksAdvanced = Math.max(0, t1 - t0);
    const sb = stats.hud?.scoreboard || [];
    const botCount = sb.filter((r) => !r.is_local).length || (stats.hud?.bot_count ?? 7);
    const playerPos = stats.hud?.player?.pos ?? stats.hud?.player_pos ?? null;
    const finalFps = Number((stats.render?.fps ?? steadyFpsMatch).toFixed(1));

    const report = {
      mode,
      simVersion,
      simReady: hasSim,
      webgl: webglInfo,
      fps: Math.max(finalFps, steadyFpsMatch),
      lobbyBytes,
      steadyFpsMatch,
      finalFps,
      drawCalls: stats.render?.drawCalls ?? 0,
      totalTris: stats.render?.totalTris ?? 0,
      guardianTris: stats.render?.guardianTris ?? 0,
      modelsLoaded: stats.render?.modelsLoaded ?? 0,
      payloadBytes: stats.payloadBytes ?? 0,
      totalTransferredBytes: telemetry.totalTransferredBytes,
      consoleErrors: telemetry.consoleErrors,
      consoleWarnings: telemetry.consoleWarnings,
      pageExceptions: telemetry.pageExceptions,
      failedRequests: telemetry.failedRequests,
      favicon404: telemetry.favicon404,
      audioEventsPlayed: stats.audio?.totalPlayedCount ?? 0,
      botCount,
      ticksAdvanced,
      playerPos,
      screenshots,
      gifs,
    };

    const reportPath = path.join(SHOTS_DIR, "report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log("\n=== VERIFY BROWSER REPORT ===");
    console.log(JSON.stringify(report, null, 2));

    if (telemetry.pageExceptions.length > 0) {
      throw new Error(`Page exceptions detected (${telemetry.pageExceptions.length})`);
    }
    if (telemetry.consoleErrors.length > 0) {
      throw new Error(`Console errors detected (${telemetry.consoleErrors.length})`);
    }
    if (telemetry.failedRequests.length > 0) {
      throw new Error(`Failed HTTP requests detected (${telemetry.failedRequests.length})`);
    }
    if ((report.guardianTris || 0) <= 0 || (report.modelsLoaded || 0) <= 0) {
      throw new Error(`Invalid scene stats: guardianTris=${report.guardianTris}, modelsLoaded=${report.modelsLoaded}`);
    }
    if (screenshots.length !== 13) {
      throw new Error(`Expected 13 PNG screenshots, got ${screenshots.length}`);
    }
    for (const g of gifs) {
      if (g.bytes <= 50 * 1024 || g.bytes >= 2.5 * 1024 * 1024) {
        throw new Error(`GIF ${g.file} size out of bounds: ${g.bytes} bytes`);
      }
    }
  } finally {
    await cleanup();
  }
}

export { launchServer, launchChrome, waitForHttpOk, waitForCdpTarget, CdpClient, checkWebGL2,
  setupSession, loadPageAndWaitReady, stopChild, installVirtualGamepad, mouseDown, mouseUp, keyDown, keyUp, tapKey, sleep, SERVER_URL, WORK_DIR };

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) main().catch((err) => {
  console.error(`[verify_browser FAILED] ${err.stack || err.message}`);
  process.exit(1);
});
