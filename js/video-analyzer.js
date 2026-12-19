// Video File / Native iPhone Camera Analyzer
// Supports two audio/video extraction paths:
//   Tier 1: Fast zero-copy AudioContext.decodeAudioData + rVFC frame scan (exact container timestamps)
//   Tier 2: Single-pass MediaElementAudioSource + rVFC capture (fallback when decodeAudioData fails on
//           QuickTime .mov / large 4K clips / iOS Safari container quirks)

import { analyzeSignals, computeAudioEnvelope } from './dsp.js';

const LARGE_FILE_SKIP_DECODE_BYTES = 120 * 1024 * 1024; // 120 MB

function getAudioContextClass() {
  return window.AudioContext || window.webkitAudioContext;
}

export function inferVideoMime(file) {
  if (file.type && file.type.startsWith('video/')) return file.type;
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.mov')) return 'video/quicktime';
  if (name.endsWith('.mp4') || name.endsWith('.m4v')) return 'video/mp4';
  if (name.endsWith('.webm')) return 'video/webm';
  if (name.endsWith('.3gp')) return 'video/3gpp';
  return 'video/mp4';
}

export function describeVideoError(videoEl, file) {
  const err = videoEl?.error;
  const name = file?.name || 'selected video';
  const type = file?.type || inferVideoMime(file || {});
  const mb = file ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : '';

  let reason = 'Unknown media error.';
  if (err) {
    switch (err.code) {
      case 1: reason = 'Video loading was aborted.'; break;
      case 2: reason = 'A read error occurred while loading the video.'; break;
      case 3: reason = 'The browser failed to decode the video frames (corrupted or unsupported codec).'; break;
      case 4: reason = 'This video format/codec is not supported by this browser.'; break;
      default: reason = err.message || reason;
    }
  }

  const ext = (file?.name || '').toLowerCase();
  const isMov = ext.endsWith('.mov') || type.includes('quicktime');
  const tip = isMov
    ? ' Tip: If recorded on iPhone in HEVC/Dolby Vision, either open this page in iPhone Safari or set Camera → Formats → "Most Compatible" (H.264 MP4).'
    : ' Tip: Record a standard H.264 MP4/MOV clip with audio.';

  return `Could not open "${name}" (${type}${mb ? ', ' + mb : ''}). ${reason}${tip}`;
}

/**
 * Computes mean luma (0..255) for an ImageData patch.
 */
export function computePatchLuma(imageData) {
  const data = imageData.data;
  const len = data.length;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < len; i += 4) {
    sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    count++;
  }
  return count ? sum / count : 0;
}

/**
 * Maps a normalized viewport ROI box {cx, cy, size} into actual video frame pixels,
 * handling both object-fit: 'contain' (file preview) and 'cover' (live viewfinder).
 */
export function mapRoiToVideoRect(videoWidth, videoHeight, viewWidth, viewHeight, roi, fit = 'contain') {
  if (!videoWidth || !videoHeight || !viewWidth || !viewHeight) {
    return { sx: 0, sy: 0, sw: videoWidth || 1, sh: videoHeight || 1 };
  }
  const vidAspect = videoWidth / videoHeight;
  const viewAspect = viewWidth / viewHeight;

  let drawW, drawH, offsetX, offsetY;
  if (fit === 'cover') {
    if (vidAspect > viewAspect) {
      drawH = viewHeight;
      drawW = viewHeight * vidAspect;
    } else {
      drawW = viewWidth;
      drawH = viewWidth / vidAspect;
    }
  } else {
    if (vidAspect > viewAspect) {
      drawW = viewWidth;
      drawH = viewWidth / vidAspect;
    } else {
      drawH = viewHeight;
      drawW = viewHeight * vidAspect;
    }
  }
  offsetX = (viewWidth - drawW) / 2;
  offsetY = (viewHeight - drawH) / 2;

  const rx = (roi.cx - roi.size / 2) * viewWidth;
  const ry = (roi.cy - roi.size / 2) * viewHeight;
  const rw = roi.size * viewWidth;
  const rh = roi.size * viewHeight;

  const scaleX = videoWidth / drawW;
  const scaleY = videoHeight / drawH;

  let sx = Math.round((rx - offsetX) * scaleX);
  let sy = Math.round((ry - offsetY) * scaleY);
  let sw = Math.round(rw * scaleX);
  let sh = Math.round(rh * scaleY);

  if (sx < 0) { sw += sx; sx = 0; }
  if (sy < 0) { sh += sy; sy = 0; }
  sw = Math.max(4, Math.min(sw, videoWidth - sx));
  sh = Math.max(4, Math.min(sh, videoHeight - sy));

  return { sx, sy, sw, sh };
}

function mixToMono(audioBuffer, maxSec = 0) {
  const sr = audioBuffer.sampleRate;
  const limitSamples = maxSec > 0 ? Math.min(audioBuffer.length, Math.ceil(maxSec * sr)) : audioBuffer.length;
  const channels = audioBuffer.numberOfChannels;
  const out = new Float32Array(limitSamples);
  if (channels === 1) {
    out.set(audioBuffer.getChannelData(0).subarray(0, limitSamples));
    return out;
  }
  const inv = 1 / channels;
  for (let c = 0; c < channels; c++) {
    const ch = audioBuffer.getChannelData(c);
    for (let i = 0; i < limitSamples; i++) {
      out[i] += ch[i] * inv;
    }
  }
  return out;
}

async function decodeVideoAudio(file, maxSec) {
  const AudioCtx = getAudioContextClass();
  if (!AudioCtx) throw new Error('Web Audio API is not available in this browser.');
  // Avoid duplicating huge ArrayBuffers in RAM (no .slice(0))
  const arrayBuffer = await file.arrayBuffer();
  const ctx = new AudioCtx();
  try {
    const decoded = await new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
    const mono = mixToMono(decoded, maxSec);
    return { mono, sampleRate: decoded.sampleRate, duration: decoded.duration };
  } finally {
    if (ctx.close) ctx.close().catch(() => {});
  }
}

function waitForEvent(target, eventName, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onDone = () => {
      if (timer) clearTimeout(timer);
      target.removeEventListener(eventName, onDone);
      target.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = () => {
      if (timer) clearTimeout(timer);
      target.removeEventListener(eventName, onDone);
      target.removeEventListener('error', onErr);
      reject(new Error('Video playback error while scanning frames.'));
    };
    target.addEventListener(eventName, onDone, { once: true });
    target.addEventListener('error', onErr, { once: true });
    timer = setTimeout(onDone, timeoutMs);
  });
}

function getFiniteDuration(video, fallbackSec = 0) {
  if (video && Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  if (Number.isFinite(fallbackSec) && fallbackSec > 0) return fallbackSec;
  return 0;
}

/**
 * Ensures we have a reusable AudioContext + MediaElementAudioSourceNode per <video> element
 * (createMediaElementSource can only be called once per HTMLMediaElement).
 */
function ensureElementAudioGraph(videoEl, existingCtx = null) {
  if (videoEl.__syncpulseGraph && videoEl.__syncpulseGraph.ctx && videoEl.__syncpulseGraph.ctx.state !== 'closed') {
    return videoEl.__syncpulseGraph;
  }
  const AudioCtx = getAudioContextClass();
  const ctx = existingCtx || new AudioCtx();
  const source = ctx.createMediaElementSource(videoEl);
  const graph = { ctx, source };
  videoEl.__syncpulseGraph = graph;
  return graph;
}

/**
 * Tier 2: Single-pass capture of BOTH video ROI luma and raw PCM audio directly from
 * the playing <video> element. Works on iOS Safari .mov, large 4K clips, and QuickTime files
 * even when decodeAudioData() fails.
 */
async function scanVideoAndAudioSinglePass({
  video,
  ctx,
  patchSize,
  roiRect,
  scanDurationSec,
  audioCtxHint,
  signal,
  onProgress,
  onFlashPreview
}) {
  const { ctx: audioCtx, source } = ensureElementAudioGraph(video, audioCtxHint);
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
  const sampleRate = audioCtx.sampleRate;

  // Capture raw audio silently (routed to zero gain so speakers stay muted)
  const proc = audioCtx.createScriptProcessor(1024, 2, 1);
  const zeroGain = audioCtx.createGain();
  zeroGain.gain.value = 0;

  const audioChunks = [];
  let collecting = false;

  proc.onaudioprocess = (ev) => {
    if (!collecting) return;
    const inBuf = ev.inputBuffer;
    const len = inBuf.length;
    const mono = new Float32Array(len);
    const chCount = inBuf.numberOfChannels;
    if (chCount === 1) {
      mono.set(inBuf.getChannelData(0));
    } else {
      const inv = 1 / chCount;
      for (let c = 0; c < chCount; c++) {
        const ch = inBuf.getChannelData(c);
        for (let i = 0; i < len; i++) mono[i] += ch[i] * inv;
      }
    }
    audioChunks.push({
      samples: mono,
      mediaTimeSec: video.currentTime
    });
  };

  source.connect(proc);
  proc.connect(zeroGain);
  zeroGain.connect(audioCtx.destination);

  video.muted = false; // required on Safari for MediaElementAudioSource to output audio into Web Audio
  video.playsInline = true;
  video.playbackRate = 1.0;

  if (Math.abs(video.currentTime) > 0.02) {
    video.currentTime = 0;
    await waitForEvent(video, 'seeked', 2500);
  }

  const lumaSamples = [];
  let lastMediaTime = -1;
  let rollingMin = 255;
  const maxDur = scanDurationSec > 0 ? scanDurationSec : 30;
  const hasRVFC = typeof video.requestVideoFrameCallback === 'function';

  await new Promise((resolve, reject) => {
    let finished = false;
    let rvfcHandle = null;
    let rafHandle = null;
    let safetyTimer = null;

    const cleanup = () => {
      collecting = false;
      if (safetyTimer) clearTimeout(safetyTimer);
      if (rvfcHandle !== null && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(rvfcHandle); } catch {}
      }
      if (rafHandle !== null) cancelAnimationFrame(rafHandle);
      video.pause();
      video.muted = true; // restore muted state after capture
      video.removeEventListener('ended', onEnded);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { source.disconnect(proc); } catch {}
      try { proc.disconnect(); } catch {}
      try { zeroGain.disconnect(); } catch {}
      proc.onaudioprocess = null;
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };

    const onEnded = () => finish();
    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new DOMException('Analysis cancelled', 'AbortError'));
    };

    video.addEventListener('ended', onEnded, { once: true });
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const recordSample = (mt) => {
      if (mt > lastMediaTime + 0.001) {
        lastMediaTime = mt;
        ctx.drawImage(video, roiRect.sx, roiRect.sy, roiRect.sw, roiRect.sh, 0, 0, patchSize, patchSize);
        const y = computePatchLuma(ctx.getImageData(0, 0, patchSize, patchSize));
        lumaSamples.push({ t: mt * 1000.0, y });

        if (y < rollingMin) rollingMin = y;
        else rollingMin = rollingMin * 0.992 + y * 0.008;
        if (onFlashPreview) onFlashPreview(y - rollingMin > 35);

        const pct = Math.min(1, mt / Math.max(0.1, maxDur));
        onProgress(pct, `Scanning video + audio… ${mt.toFixed(1)}s / ${maxDur.toFixed(1)}s`);
      }

      if ((scanDurationSec > 0 && mt >= scanDurationSec - 0.02) || video.ended) {
        finish();
        return true;
      }
      return false;
    };

    const onRVFC = (_now, metadata) => {
      if (finished) return;
      if (recordSample(metadata.mediaTime)) return;
      rvfcHandle = video.requestVideoFrameCallback(onRVFC);
    };

    const onRAF = () => {
      if (finished) return;
      if (recordSample(video.currentTime)) return;
      rafHandle = requestAnimationFrame(onRAF);
    };

    collecting = true;
    safetyTimer = setTimeout(finish, (maxDur + 8) * 1000);

    if (hasRVFC) rvfcHandle = video.requestVideoFrameCallback(onRVFC);
    else rafHandle = requestAnimationFrame(onRAF);

    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (!finished) {
          finished = true;
          cleanup();
          reject(err);
        }
      });
    }
  });

  // Concatenate captured PCM audio and align start offset using median anchor
  let totalSamples = 0;
  for (const c of audioChunks) totalSamples += c.samples.length;
  const mono = new Float32Array(totalSamples);
  let pos = 0;
  const anchors = [];
  for (const c of audioChunks) {
    mono.set(c.samples, pos);
    pos += c.samples.length;
    anchors.push(c.mediaTimeSec * 1000 - (pos / sampleRate) * 1000);
  }
  anchors.sort((a, b) => a - b);
  const audioStartMs = anchors.length ? anchors[Math.floor(anchors.length / 2)] : 0;

  return { lumaSamples, mono, sampleRate, audioStartMs };
}

/**
 * Fast frame scan using requestVideoFrameCallback (hardware mediaTime per frame).
 */
async function scanFramesWithRVFC({ video, ctx, patchSize, roiRect, scanDurationSec, signal, onProgress, onFlashPreview }) {
  const lumaSamples = [];
  let lastMediaTime = -1;
  let rollingMin = 255;

  video.muted = true;
  video.playsInline = true;
  video.playbackRate = 1.0;

  if (Math.abs(video.currentTime) > 0.02) {
    video.currentTime = 0;
    await waitForEvent(video, 'seeked', 2500);
  }

  const maxDur = scanDurationSec > 0 ? scanDurationSec : 30;

  return new Promise((resolve, reject) => {
    let finished = false;
    let rvfcHandle = null;
    let safetyTimer = null;

    const cleanup = () => {
      if (safetyTimer) clearTimeout(safetyTimer);
      if (rvfcHandle !== null && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(rvfcHandle); } catch {}
      }
      video.pause();
      video.removeEventListener('ended', onEnded);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(lumaSamples);
    };

    const onEnded = () => finish();
    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new DOMException('Analysis cancelled', 'AbortError'));
    };

    video.addEventListener('ended', onEnded, { once: true });
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const onFrame = (_now, metadata) => {
      if (finished) return;
      const mt = metadata.mediaTime;
      if (mt > lastMediaTime) {
        lastMediaTime = mt;
        ctx.drawImage(video, roiRect.sx, roiRect.sy, roiRect.sw, roiRect.sh, 0, 0, patchSize, patchSize);
        const y = computePatchLuma(ctx.getImageData(0, 0, patchSize, patchSize));
        lumaSamples.push({ t: mt * 1000.0, y });

        if (y < rollingMin) rollingMin = y;
        else rollingMin = rollingMin * 0.992 + y * 0.008;
        if (onFlashPreview) onFlashPreview(y - rollingMin > 35);

        const pct = Math.min(1, mt / Math.max(0.1, maxDur));
        onProgress(pct, `Scanning video frames… ${mt.toFixed(1)}s / ${maxDur.toFixed(1)}s`);
      }

      if ((scanDurationSec > 0 && mt >= scanDurationSec - 0.02) || video.ended) {
        finish();
        return;
      }
      rvfcHandle = video.requestVideoFrameCallback(onFrame);
    };

    safetyTimer = setTimeout(finish, (maxDur + 8) * 1000);
    rvfcHandle = video.requestVideoFrameCallback(onFrame);
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (!finished) {
          finished = true;
          cleanup();
          reject(err);
        }
      });
    }
  });
}

/**
 * Fallback frame scanner using seek stepping (60 steps/sec).
 */
async function scanFramesWithSeek({ video, ctx, patchSize, roiRect, scanDurationSec, signal, onProgress }) {
  const stepSec = 1 / 60;
  const lumaSamples = [];
  const finiteDur = getFiniteDuration(video, scanDurationSec);
  const targetDur = scanDurationSec > 0 ? scanDurationSec : (finiteDur || 15);
  video.pause();
  video.muted = true;

  for (let t = 0; t <= targetDur; t += stepSec) {
    if (signal && signal.aborted) {
      throw new DOMException('Analysis cancelled', 'AbortError');
    }
    const clampedT = finiteDur ? Math.min(t, Math.max(0, finiteDur - 0.001)) : t;
    video.currentTime = clampedT;
    await waitForEvent(video, 'seeked', 1500);
    ctx.drawImage(video, roiRect.sx, roiRect.sy, roiRect.sw, roiRect.sh, 0, 0, patchSize, patchSize);
    const y = computePatchLuma(ctx.getImageData(0, 0, patchSize, patchSize));
    lumaSamples.push({ t: video.currentTime * 1000.0, y });
    const pct = Math.min(1, t / Math.max(0.1, targetDur));
    onProgress(pct, `Scanning frames (seek mode)… ${t.toFixed(1)}s / ${targetDur.toFixed(1)}s`);
  }

  return lumaSamples;
}

/**
 * Main entry point: analyzes a video File using the preview <video> element and ROI.
 */
export async function analyzeVideoFile({
  file,
  videoEl,
  viewportEl,
  roi,
  settings,
  audioCtxHint = null,
  signal,
  onProgress = () => {},
  onFlashPreview = null
}) {
  // Ensure video metadata is loaded before computing ROI & duration
  if (videoEl.readyState < 1) {
    onProgress(0.03, 'Loading video metadata…');
    await waitForEvent(videoEl, 'loadedmetadata', 6000);
  }
  if (videoEl.error) {
    throw new Error(describeVideoError(videoEl, file));
  }

  const maxSec = Number(settings.scanLimitSec) > 0 ? Number(settings.scanLimitSec) : 0;
  const rect = viewportEl.getBoundingClientRect();
  const roiRect = mapRoiToVideoRect(
    videoEl.videoWidth,
    videoEl.videoHeight,
    rect.width,
    rect.height,
    roi,
    'contain'
  );

  const patchSize = 48;
  const canvas = document.createElement('canvas');
  canvas.width = patchSize;
  canvas.height = patchSize;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const speedFactor = Number(settings.clipSpeed) || 1;
  let audioEnvelope = null;
  let lumaSamples = null;

  // Tier 1: Direct decodeAudioData (skipped if file is very large or already bound to MediaElementSource)
  const alreadyBoundToGraph = !!videoEl.__syncpulseGraph;
  const skipDirectDecode = alreadyBoundToGraph || file.size > LARGE_FILE_SKIP_DECODE_BYTES;

  if (!skipDirectDecode) {
    try {
      onProgress(0.08, 'Decoding audio track…');
      const { mono, sampleRate, duration } = await decodeVideoAudio(file, maxSec);
      if (signal && signal.aborted) {
        throw new DOMException('Analysis cancelled', 'AbortError');
      }
      onProgress(0.22, 'Analyzing audio tone bursts…');
      audioEnvelope = computeAudioEnvelope(mono, sampleRate, settings.toneMode || '1000');

      const totalDur = getFiniteDuration(videoEl, duration);
      const scanDurationSec = maxSec > 0 ? (totalDur > 0 ? Math.min(totalDur, maxSec) : maxSec) : totalDur;
      const reportVideo = (frac, msg) => onProgress(0.28 + frac * 0.68, msg);

      if (typeof videoEl.requestVideoFrameCallback === 'function') {
        try {
          lumaSamples = await scanFramesWithRVFC({
            video: videoEl,
            ctx,
            patchSize,
            roiRect,
            scanDurationSec,
            signal,
            onProgress: reportVideo,
            onFlashPreview
          });
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          lumaSamples = await scanFramesWithSeek({
            video: videoEl,
            ctx,
            patchSize,
            roiRect,
            scanDurationSec,
            signal,
            onProgress: reportVideo
          });
        }
      } else {
        lumaSamples = await scanFramesWithSeek({
          video: videoEl,
          ctx,
          patchSize,
          roiRect,
          scanDurationSec,
          signal,
          onProgress: reportVideo
        });
      }
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      // Fall through cleanly to Tier 2 single-pass capture!
      audioEnvelope = null;
      lumaSamples = null;
    }
  }

  // Tier 2: Single-pass MediaElementAudioSource + rVFC capture
  if (!audioEnvelope || !lumaSamples) {
    const totalDur = getFiniteDuration(videoEl, 0);
    const scanDurationSec = maxSec > 0 ? (totalDur > 0 ? Math.min(totalDur, maxSec) : maxSec) : totalDur;
    onProgress(0.10, 'Using direct playback capture…');
    try {
      const cap = await scanVideoAndAudioSinglePass({
        video: videoEl,
        ctx,
        patchSize,
        roiRect,
        scanDurationSec,
        audioCtxHint,
        signal,
        onProgress: (frac, msg) => onProgress(0.12 + frac * 0.80, msg),
        onFlashPreview
      });
      if (cap.mono.length < 100) {
        throw new Error('No audio samples were captured from this video. Make sure the clip has an audio track and is not muted.');
      }
      onProgress(0.94, 'Analyzing audio tone bursts…');
      const rawEnv = computeAudioEnvelope(cap.mono, cap.sampleRate, settings.toneMode || '1000');
      const shiftedTimes = new Float32Array(rawEnv.times.length);
      for (let i = 0; i < rawEnv.times.length; i++) {
        shiftedTimes[i] = rawEnv.times[i] + cap.audioStartMs;
      }
      audioEnvelope = { ...rawEnv, times: shiftedTimes };
      lumaSamples = cap.lumaSamples;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new Error(err?.message || describeVideoError(videoEl, file));
    }
  }

  // Deduplicate repeated timestamps from seek fallback
  const deduped = [];
  for (const s of lumaSamples) {
    if (!deduped.length || s.t > deduped[deduped.length - 1].t + 0.5) {
      deduped.push(s);
    }
  }

  if (deduped.length < 4) {
    throw new Error(describeVideoError(videoEl, file));
  }

  onProgress(0.98, 'Pairing flashes & tones…');

  const result = analyzeSignals({
    lumaSamples: deduped,
    audioEnvelope,
    toneMode: settings.toneMode || '1000',
    speedFactor,
    source: 'video',
    label: file.name || 'Recorded Video',
    settings
  });

  onProgress(1, 'Done');
  return result;
}
