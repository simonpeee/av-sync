// Built-in Home Theater A/V Sync Test Clip Player (TV Mode) & Video Exporter
// Hardware-schedules crisp tone bursts via AudioContext.currentTime alongside
// synchronized full-screen black->white flashes.

function getAudioCtxClass() {
  return window.AudioContext || window.webkitAudioContext;
}

function drawTestFrame(ctx, w, h, isFlash, pulseNum, progress01, freqHz, intervalMs) {
  // Full-screen flash gives strongest, cleanest camera luma delta
  ctx.fillStyle = isFlash ? '#ffffff' : '#000000';
  ctx.fillRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const box = Math.min(w, h) * 0.42;

  if (!isFlash) {
    // Subtle dark target frame so user can aim phone camera easily in a dark room
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
    ctx.lineWidth = Math.max(2, Math.round(Math.min(w, h) * 0.005));
    ctx.strokeRect(cx - box / 2, cy - box / 2, box, box);

    // Subtle countdown progress bar at bottom center
    const barW = Math.min(w * 0.55, 420);
    const barH = 6;
    const barY = cy + box / 2 + 28;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fillRect(cx - barW / 2, barY, barW, barH);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.72)';
    ctx.fillRect(cx - barW / 2, barY, barW * Math.max(0, Math.min(1, progress01)), barH);

    // Subtle pulse text
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.font = `600 ${Math.round(Math.min(w, h) * 0.042)}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`SYNC #${pulseNum}`, cx, cy);

    ctx.fillStyle = 'rgba(148, 163, 184, 0.5)';
    ctx.font = `500 ${Math.round(Math.min(w, h) * 0.022)}px ui-monospace, SFMono-Regular, monospace`;
    ctx.fillText(`${freqHz} Hz · ${(intervalMs / 1000).toFixed(1)}s interval`, cx, barY + 26);
  } else {
    // High-contrast reticle inside white flash for visual clarity
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.14)';
    ctx.lineWidth = Math.max(2, Math.round(Math.min(w, h) * 0.006));
    ctx.strokeRect(cx - box / 2, cy - box / 2, box, box);
    ctx.fillStyle = '#000000';
    ctx.font = `800 ${Math.round(Math.min(w, h) * 0.08)}px ui-monospace, SFMono-Regular, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`#${pulseNum}`, cx, cy);
  }
}

function scheduleToneBurst(audioCtx, dest, startTimeSec, freqHz, durationSec = 0.055) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freqHz, startTimeSec);

  const ramp = 0.003;
  gain.gain.setValueAtTime(0.0001, startTimeSec);
  gain.gain.linearRampToValueAtTime(0.75, startTimeSec + ramp);
  gain.gain.setValueAtTime(0.75, startTimeSec + durationSec - ramp);
  gain.gain.linearRampToValueAtTime(0.0001, startTimeSec + durationSec);

  osc.connect(gain);
  gain.connect(dest);

  osc.start(startTimeSec);
  osc.stop(startTimeSec + durationSec + 0.01);
}

export class TestClipPlayer {
  constructor({ overlayEl, canvasEl, counterEl, specEl }) {
    this.overlayEl = overlayEl;
    this.canvasEl = canvasEl;
    this.counterEl = counterEl;
    this.specEl = specEl;

    this.audioCtx = null;
    this.running = false;
    this.rafId = null;
    this.freqHz = 1000;
    this.intervalMs = 1000;
    this.flashDurMs = 45;
    this.lastPulseScheduled = -1;
    this.startCtxTime = 0;
  }

  async start({ freqHz = 1000, intervalMs = 1000 } = {}) {
    if (this.running) return;
    this.freqHz = Number(freqHz) || 1000;
    this.intervalMs = Number(intervalMs) || 1000;
    this.specEl.textContent = `${this.freqHz >= 1000 ? this.freqHz / 1000 + ' kHz' : this.freqHz + ' Hz'} · ${(this.intervalMs / 1000).toFixed(1)} s`;

    this.overlayEl.classList.remove('hidden');
    if (this.overlayEl.requestFullscreen) {
      this.overlayEl.requestFullscreen().catch(() => {});
    }

    const AudioCtx = getAudioCtxClass();
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    this.running = true;
    this.startCtxTime = this.audioCtx.currentTime + 0.45;
    this.lastPulseScheduled = -1;

    this._resize();
    this._boundResize = () => this._resize();
    window.addEventListener('resize', this._boundResize);

    this._tick();
  }

  playBeepNow() {
    if (!this.audioCtx) return;
    if (this.audioCtx.state === 'suspended') this.audioCtx.resume().catch(() => {});
    scheduleToneBurst(this.audioCtx, this.audioCtx.destination, this.audioCtx.currentTime + 0.02, this.freqHz, 0.09);
  }

  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvasEl.width = Math.round(window.innerWidth * dpr);
    this.canvasEl.height = Math.round(window.innerHeight * dpr);
    this.ctx = this.canvasEl.getContext('2d');
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.vw = window.innerWidth;
    this.vh = window.innerHeight;
  }

  _tick() {
    if (!this.running || !this.audioCtx) return;
    const nowCtx = this.audioCtx.currentTime;
    const elapsedSec = nowCtx - this.startCtxTime;
    const intervalSec = this.intervalMs / 1000;

    // Schedule upcoming tone bursts ahead of time for sample-accurate timing
    const lookaheadIdx = Math.max(0, Math.floor((elapsedSec + 0.25) / intervalSec));
    if (lookaheadIdx > this.lastPulseScheduled) {
      const pulseTime = this.startCtxTime + lookaheadIdx * intervalSec;
      if (pulseTime >= nowCtx - 0.02) {
        scheduleToneBurst(this.audioCtx, this.audioCtx.destination, Math.max(nowCtx, pulseTime), this.freqHz, 0.055);
      }
      this.lastPulseScheduled = lookaheadIdx;
    }

    let isFlash = false;
    let pulseNum = 0;
    let progress = 0;

    if (elapsedSec >= 0) {
      pulseNum = Math.floor(elapsedSec / intervalSec) + 1;
      const inCycleMs = (elapsedSec % intervalSec) * 1000;
      isFlash = inCycleMs < this.flashDurMs;
      progress = inCycleMs / this.intervalMs;
    } else {
      progress = Math.max(0, 1 + elapsedSec / 0.45);
    }

    drawTestFrame(this.ctx, this.vw, this.vh, isFlash, pulseNum, progress, this.freqHz, this.intervalMs);
    this.counterEl.textContent = `Pulse ${pulseNum}`;

    this.rafId = requestAnimationFrame(() => this._tick());
  }

  stop() {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this._boundResize) {
      window.removeEventListener('resize', this._boundResize);
      this._boundResize = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    this.overlayEl.classList.add('hidden');
  }
}

export function getSupportedExportMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    { mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' },
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' }
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mime)) return c;
  }
  return { mime: '', ext: 'webm' };
}

/**
 * Generates & downloads a synchronized flash + tone test clip video via Canvas + WebAudio + MediaRecorder.
 */
export async function exportTestVideoClip({ freqHz = 1000, intervalMs = 1000, durationSec = 12, onProgress = () => {} }) {
  const mimeInfo = getSupportedExportMime();
  if (!mimeInfo) {
    throw new Error('Video export (MediaRecorder) is not supported on this browser. Use Full-Screen TV Mode instead.');
  }

  const AudioCtx = getAudioCtxClass();
  const audioCtx = new AudioCtx();
  if (audioCtx.state === 'suspended') await audioCtx.resume();

  const w = 1280;
  const h = 720;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  const canvasStream = canvas.captureStream(60);
  const audioDest = audioCtx.createMediaStreamDestination();
  const combined = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...audioDest.stream.getAudioTracks()
  ]);

  const opts = mimeInfo.mime ? { mimeType: mimeInfo.mime, videoBitsPerSecond: 3_000_000 } : {};
  const recorder = new MediaRecorder(combined, opts);
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const donePromise = new Promise((resolve) => {
    recorder.onstop = () => resolve();
  });

  // Render initial black frame before start
  drawTestFrame(ctx, w, h, false, 0, 0, freqHz, intervalMs);
  recorder.start(250);

  const startCtx = audioCtx.currentTime + 0.3;
  const intervalSec = intervalMs / 1000;
  const flashDurMs = 45;
  const endCtx = startCtx + durationSec;

  // Pre-schedule every tone burst precisely on the audio clock
  const totalPulses = Math.floor(durationSec / intervalSec);
  for (let p = 0; p < totalPulses; p++) {
    const tSec = startCtx + p * intervalSec + 0.35;
    if (tSec < endCtx - 0.1) {
      scheduleToneBurst(audioCtx, audioDest, tSec, freqHz, 0.055);
    }
  }

  await new Promise((resolve) => {
    const loop = () => {
      const now = audioCtx.currentTime;
      const elapsed = now - startCtx;
      if (now >= endCtx) {
        resolve();
        return;
      }
      let isFlash = false;
      let pulseNum = 0;
      let prog = 0;
      if (elapsed >= 0.35) {
        const adj = elapsed - 0.35;
        pulseNum = Math.floor(adj / intervalSec) + 1;
        const inCycleMs = (adj % intervalSec) * 1000;
        isFlash = inCycleMs < flashDurMs;
        prog = inCycleMs / intervalMs;
      }
      drawTestFrame(ctx, w, h, isFlash, pulseNum, prog, freqHz, intervalMs);
      onProgress(Math.max(0, Math.min(1, elapsed / durationSec)), `Rendering clip… ${Math.max(0, elapsed).toFixed(1)}s / ${durationSec}s`);
      requestAnimationFrame(loop);
    };
    loop();
  });

  recorder.stop();
  await donePromise;
  canvasStream.getTracks().forEach((t) => t.stop());
  audioDest.stream.getTracks().forEach((t) => t.stop());
  audioCtx.close().catch(() => {});

  const blob = new Blob(chunks, { type: mimeInfo.mime || `video/${mimeInfo.ext}` });
  const ext = mimeInfo.ext;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `syncpulse-${freqHz}hz-${durationSec}s.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);

  return { ext, sizeBytes: blob.size };
}
