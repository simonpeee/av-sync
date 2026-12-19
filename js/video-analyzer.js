// Video File / Native iPhone Camera Analyzer
// Extracts hardware-timestamped PCM audio via decodeAudioData and video ROI luma
// via requestVideoFrameCallback (with seek-stepping fallback).

import { analyzeSignals, computeAudioEnvelope } from './dsp.js';

function getAudioContextClass() {
  return window.AudioContext || window.webkitAudioContext;
}

/**
 * Computes mean luma (0..255) for an ImageData patch, weighting bright pixels slightly
 * only via clean average across ROI (resists single hot pixels while staying crisp).
 */
export function computePatchLuma(imageData) {
  const data = imageData.data;
  const len = data.length;
  let sum = 0;
  let count = 0;
  // Stride by 1 pixel (patch is already downsampled small, e.g. 48x48)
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
    offsetX = (viewWidth - drawW) / 2;
    offsetY = (viewHeight - drawH) / 2;
  } else {
    if (vidAspect > viewAspect) {
      drawW = viewWidth;
      drawH = viewWidth / vidAspect;
    } else {
      drawH = viewHeight;
      drawW = viewHeight * vidAspect;
    }
    offsetX = (viewWidth - drawW) / 2;
    offsetY = (viewHeight - drawH) / 2;
  }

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

  // Clamp cleanly within video bounds
  if (sx < 0) { sw += sx; sx = 0; }
  if (sy < 0) { sh += sy; sy = 0; }
  sw = Math.max(4, Math.min(sw, videoWidth - sx));
  sh = Math.max(4, Math.min(sh, videoHeight - sy));

  return { sx, sy, sw, sh };
}

/**
 * Mixes decoded AudioBuffer down to mono Float32Array (optionally trimmed to maxSec).
 */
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

/**
 * Decodes audio track from a video File.
 */
async function decodeVideoAudio(file, maxSec) {
  const AudioCtx = getAudioContextClass();
  if (!AudioCtx) throw new Error('Web Audio API is not available in this browser.');
  const arrayBuffer = await file.arrayBuffer();
  const ctx = new AudioCtx();
  try {
    // Safari supports promise-based decodeAudioData in modern iOS; callback fallback for safety
    const decoded = await new Promise((resolve, reject) => {
      const p = ctx.decodeAudioData(arrayBuffer.slice(0), resolve, reject);
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
    const mono = mixToMono(decoded, maxSec);
    return { mono, sampleRate: decoded.sampleRate, duration: decoded.duration };
  } catch (err) {
    throw new Error('Could not decode the audio track from this video. Make sure the clip has audio (MOV/MP4 from iPhone Camera works best).');
  } finally {
    if (ctx.close) ctx.close().catch(() => {});
  }
}

function waitForEvent(target, eventName, timeoutMs = 4000) {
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

  return new Promise((resolve, reject) => {
    let finished = false;
    let rvfcHandle = null;

    const cleanup = () => {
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

        const pct = Math.min(1, mt / Math.max(0.1, scanDurationSec));
        onProgress(pct, `Scanning video frames… ${mt.toFixed(1)}s / ${scanDurationSec.toFixed(1)}s`);
      }

      if (mt >= scanDurationSec - 0.02 || video.ended) {
        finish();
        return;
      }
      rvfcHandle = video.requestVideoFrameCallback(onFrame);
    };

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
  video.pause();
  video.muted = true;

  for (let t = 0; t <= scanDurationSec; t += stepSec) {
    if (signal && signal.aborted) {
      throw new DOMException('Analysis cancelled', 'AbortError');
    }
    video.currentTime = Math.min(t, Math.max(0, video.duration - 0.001));
    await waitForEvent(video, 'seeked', 1500);
    ctx.drawImage(video, roiRect.sx, roiRect.sy, roiRect.sw, roiRect.sh, 0, 0, patchSize, patchSize);
    const y = computePatchLuma(ctx.getImageData(0, 0, patchSize, patchSize));
    lumaSamples.push({ t: video.currentTime * 1000.0, y });
    const pct = Math.min(1, t / Math.max(0.1, scanDurationSec));
    onProgress(pct, `Scanning frames (seek mode)… ${t.toFixed(1)}s / ${scanDurationSec.toFixed(1)}s`);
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
  signal,
  onProgress = () => {},
  onFlashPreview = null
}) {
  const maxSec = Number(settings.scanLimitSec) > 0 ? Number(settings.scanLimitSec) : 0;

  // Step 1: Decode audio track
  onProgress(0.06, 'Decoding audio track…');
  const { mono, sampleRate, duration } = await decodeVideoAudio(file, maxSec);
  if (signal && signal.aborted) {
    throw new DOMException('Analysis cancelled', 'AbortError');
  }

  // Step 2: Compute Goertzel / broadband audio envelope
  onProgress(0.22, 'Analyzing audio tone bursts…');
  const audioEnvelope = computeAudioEnvelope(mono, sampleRate, settings.toneMode || '1000');

  // Step 3: Extract video ROI luma frames
  const totalDur = videoEl.duration || duration || 1;
  const scanDurationSec = maxSec > 0 ? Math.min(totalDur, maxSec) : totalDur;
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

  const reportVideo = (frac, msg) => onProgress(0.28 + frac * 0.68, msg);

  let lumaSamples;
  const hasRVFC = typeof videoEl.requestVideoFrameCallback === 'function';
  if (hasRVFC) {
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
      // Fallback gracefully to seek scan if Safari blocks autoplay inside async chain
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

  // Deduplicate if seek mode returned repeated timestamps
  const deduped = [];
  for (const s of lumaSamples) {
    if (!deduped.length || s.t > deduped[deduped.length - 1].t + 0.5) {
      deduped.push(s);
    }
  }

  onProgress(0.98, 'Pairing flashes & tones…');

  const speedFactor = Number(settings.clipSpeed) || 1;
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
