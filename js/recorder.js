// In-browser call recorder + AI notes.
// "pc"  : call on this computer (WhatsApp Desktop / Web, Phone Link, Meet…) — records
//         your mic on the LEFT channel and the computer's sound (the client) on the RIGHT.
// "mic" : phone on speaker next to this device, or a quick voice-note summary after a call.
import { sb } from "./data.js";

const MIME = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find(
  (m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)
) || "";

export const canRecordPcAudio = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && !/Android|iPhone|iPad/i.test(navigator.userAgent);
export const canRecordMic = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);

/**
 * Starts recording. Returns { stop(): Promise<{blob, seconds, mime}>, cancel(), level(): 0..1, onEnded }
 */
export async function startRecording(mode) {
  if (!canRecordMic) throw new Error("This browser cannot record audio. Use Chrome or Edge.");
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const streams = [];
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: mode !== "pc", noiseSuppression: true, autoGainControl: true },
  });
  streams.push(mic);

  let out;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;

  if (mode === "pc") {
    let screen;
    try {
      screen = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: "include",
        selfBrowserSurface: "exclude",
      });
    } catch (e) {
      mic.getTracks().forEach((t) => t.stop());
      throw new Error("Screen sharing was cancelled. Choose “Entire screen” and turn on “Share system audio”.");
    }
    streams.push(screen);
    if (!screen.getAudioTracks().length) {
      streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      throw new Error("No computer sound was shared. Choose “Entire screen” and switch ON “Share system audio”, then try again.");
    }
    // stereo: L = me (mic), R = client (computer sound)
    const merger = ctx.createChannelMerger(2);
    ctx.createMediaStreamSource(mic).connect(merger, 0, 0);
    ctx.createMediaStreamSource(new MediaStream(screen.getAudioTracks())).connect(merger, 0, 1);
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    merger.connect(dest);
    merger.connect(analyser);
    out = dest.stream;
  } else {
    const src = ctx.createMediaStreamSource(mic);
    src.connect(analyser);
    out = mic;
  }

  const rec = new MediaRecorder(out, MIME ? { mimeType: MIME, audioBitsPerSecond: 48000 } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.start(1000);
  const t0 = Date.now();
  const buf = new Uint8Array(analyser.frequencyBinCount);

  const api = {
    mode,
    startedAt: t0,
    onEnded: null,
    level() {
      analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      return Math.min(1, peak / 90);
    },
    stop() {
      return new Promise((resolve) => {
        rec.onstop = () => {
          cleanup();
          resolve({ blob: new Blob(chunks, { type: rec.mimeType || MIME || "audio/webm" }), seconds: (Date.now() - t0) / 1000, mime: rec.mimeType || MIME });
        };
        if (rec.state !== "inactive") rec.stop(); else rec.onstop();
      });
    },
    cancel() { try { rec.stop(); } catch (_) {} cleanup(); },
  };
  function cleanup() {
    streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    ctx.close().catch(() => {});
  }
  // user pressed "Stop sharing" in the browser bar → finish the recording
  streams.slice(1).forEach((s) => s.getTracks().forEach((t) => t.addEventListener("ended", () => api.onEnded && api.onEnded())));
  return api;
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------
export async function uploadRecording(uid, blob, mime, fileExt) {
  const ext = (fileExt && /^[a-z0-9]{1,5}$/.test(fileExt) ? fileExt : "") || (/mp4/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : /mpeg|mp3/.test(mime) ? "mp3" : "webm");
  const path = `${uid}/${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
  const { error } = await sb.storage.from("recordings").upload(path, blob, { contentType: mime || blob.type, upsert: false });
  if (error) throw new Error("Upload failed: " + error.message);
  return path;
}
export async function downloadRecording(path) {
  const { data, error } = await sb.storage.from("recordings").download(path);
  if (error) throw new Error("Could not load the recording: " + error.message);
  return data;
}
export async function deleteRecording(path) {
  try { await sb.storage.from("recordings").remove([path]); } catch (_) { /* not critical */ }
}


// AI (prompt, Gemini, result format) lives in ai-core.js, shared with the cloud.
export { analyzeCall, formatResult, INLINE_LIMIT } from "./ai-core.js";

// ---------------------------------------------------------------------------
// Audio files picked from the computer
// ---------------------------------------------------------------------------
const EXT_MIME = { wav: "audio/wav", mp3: "audio/mp3", m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", opus: "audio/ogg", oga: "audio/ogg", flac: "audio/flac", webm: "audio/webm", aiff: "audio/aiff", aif: "audio/aiff", "3gp": "audio/3gpp", amr: "audio/amr" };
export const UPLOAD_ACCEPT = Object.keys(EXT_MIME).map((e) => "." + e).join(",") + ",audio/*";

/** Returns { blob (with a proper audio mime), seconds, when } for a file chosen by the user. */
export async function readAudioFile(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const mime = EXT_MIME[ext] || (file.type.startsWith("audio/") ? file.type : "");
  if (!mime) throw new Error("Please choose an audio file (wav, mp3, m4a, aac, ogg, amr…).");
  if (file.size > 95 * 1024 * 1024) throw new Error("This file is larger than 95 MB.");
  const blob = file.type === mime ? file : new Blob([file], { type: mime });
  const seconds = await new Promise((resolve) => {
    const a = document.createElement("audio");
    const url = URL.createObjectURL(blob);
    const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
    a.preload = "metadata";
    a.onloadedmetadata = () => done(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 8000);
    a.src = url;
  });
  return { blob, seconds, when: new Date(file.lastModified || Date.now()), mime };
}

