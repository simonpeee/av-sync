// HiDPI Canvas Signal Charts for SyncPulse
import { formatSignedMs, IN_SYNC_THRESHOLD_MS } from './dsp.js';

function prepCanvas(canvas, cssHeight) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(200, Math.round(rect.width || canvas.parentElement?.clientWidth || 320));
  const h = cssHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.height = `${h}px`;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/**
 * Draws the live 3-second scrolling strip during camera preview/measurement.
 */
export function drawLiveStrip(canvas, recentLuma, recentAudio, nowPerf) {
  const { ctx, w, h } = prepCanvas(canvas, 64);
  const windowMs = 3000;

  ctx.clearRect(0, 0, w, h);

  // Subtle horizontal grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h - 10);
  ctx.lineTo(w, h - 10);
  ctx.moveTo(0, h * 0.5);
  ctx.lineTo(w, h * 0.5);
  ctx.stroke();

  const drawSeries = (arr, color, fill) => {
    if (!arr || arr.length < 2) return;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < arr.length; i++) {
      const age = nowPerf - arr[i].t;
      if (age < 0 || age > windowMs) continue;
      const x = w - (age / windowMs) * w;
      const y = h - 8 - Math.max(0, Math.min(1, arr[i].v)) * (h - 16);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    if (!started) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    if (fill) {
      ctx.lineTo(w, h - 8);
      ctx.lineTo(0, h - 8);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }
  };

  drawSeries(recentAudio, '#2dd4bf', 'rgba(45, 212, 191, 0.08)');
  drawSeries(recentLuma, '#38bdf8', null);
}

/**
 * Draws the full-recording timeline showing both flash luma delta & audio envelope.
 */
export function drawTimeline(canvas, result, selectedPulseIdx = 0) {
  const { ctx, w, h } = prepCanvas(canvas, 145);
  ctx.clearRect(0, 0, w, h);

  if (!result || !result.durationMs) return;

  const padL = 8;
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const dur = Math.max(100, result.durationMs);
  const toX = (ms) => padL + (ms / dur) * plotW;

  // Grid + time axis labels
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#64748b';
  const tickStepSec = dur > 16000 ? 4 : (dur > 8000 ? 2 : 1);
  for (let s = 0; s * 1000 <= dur; s += tickStepSec) {
    const x = toX(s * 1000);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.textAlign = s === 0 ? 'left' : 'center';
    ctx.fillText(`${s}s`, x, h - 6);
  }

  // Highlight selected pulse band
  const sel = result.pulses[selectedPulseIdx];
  if (sel) {
    const x1 = Math.max(padL, toX(Math.min(sel.flash.timeMs, sel.tone.timeMs) - 120));
    const x2 = Math.min(padL + plotW, toX(Math.max(sel.flash.timeMs, sel.tone.timeMs) + 140));
    ctx.fillStyle = 'rgba(56, 189, 248, 0.10)';
    ctx.fillRect(x1, padT, Math.max(8, x2 - x1), plotH);
  }

  // Audio envelope curve (normalized)
  const env = result.audioEnv;
  if (env && env.times.length > 1) {
    let maxA = 1e-6;
    for (let i = 0; i < env.values.length; i++) if (env.values[i] > maxA) maxA = env.values[i];
    const stride = Math.max(1, Math.floor(env.times.length / Math.max(180, plotW)));
    ctx.beginPath();
    for (let i = 0; i < env.times.length; i += stride) {
      let peak = 0;
      for (let k = i; k < Math.min(env.values.length, i + stride); k++) {
        if (env.values[k] > peak) peak = env.values[k];
      }
      const x = toX(env.times[i]);
      const y = padT + plotH - (peak / maxA) * (plotH * 0.88);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#2dd4bf';
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  // Flash luma delta curve (normalized)
  if (result.lumaSamples.length > 1 && result.flashDelta.length > 1) {
    let maxF = 1;
    for (let i = 0; i < result.flashDelta.length; i++) if (result.flashDelta[i] > maxF) maxF = result.flashDelta[i];
    ctx.beginPath();
    for (let i = 0; i < result.lumaSamples.length; i++) {
      const x = toX(result.lumaSamples[i].t);
      const y = padT + plotH - (result.flashDelta[i] / maxF) * (plotH * 0.92);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.75;
    ctx.stroke();
  }

  // Paired pulse labels
  result.pulses.forEach((p, idx) => {
    const xf = toX(p.flash.timeMs);
    ctx.strokeStyle = idx === selectedPulseIdx ? '#fbbf24' : 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = idx === selectedPulseIdx ? 1.5 : 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(xf, padT);
    ctx.lineTo(xf, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = !p.included ? '#64748b' : (idx === selectedPulseIdx ? '#fef08a' : '#cbd5e1');
    ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`#${p.index}`, xf, padT - 3);
  });
}

/**
 * Draws a zoomed alignment overlay centered on the selected pulse's flash onset (0 ms).
 */
export function drawPulseInspector(canvas, result, pulseIdx = 0) {
  const { ctx, w, h } = prepCanvas(canvas, 190);
  ctx.clearRect(0, 0, w, h);

  const pulse = result?.pulses?.[pulseIdx];
  if (!pulse) {
    ctx.fillStyle = '#64748b';
    ctx.font = '13px -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('No paired pulse to inspect', w / 2, h / 2);
    return;
  }

  const rawDiff = pulse.rawOffsetMs;
  const spanHalf = Math.max(180, Math.min(480, Math.abs(rawDiff) + 120));
  const minT = -spanHalf;
  const maxT = spanHalf;

  const padL = 12;
  const padR = 12;
  const padT = 30;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const toX = (relMs) => padL + ((relMs - minT) / (maxT - minT)) * plotW;

  // Vertical grid ticks
  const step = spanHalf > 280 ? 100 : 50;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#64748b';
  for (let ms = -Math.floor(spanHalf / step) * step; ms <= spanHalf; ms += step) {
    const x = toX(ms);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillText(ms === 0 ? '0ms' : `${ms > 0 ? '+' : ''}${ms}`, x, h - 7);
  }

  // Soft shaded band for +/- 15ms "In Sync" zone around 0
  ctx.fillStyle = 'rgba(52, 211, 153, 0.08)';
  const syncX1 = toX(-IN_SYNC_THRESHOLD_MS);
  const syncX2 = toX(IN_SYNC_THRESHOLD_MS);
  ctx.fillRect(syncX1, padT, Math.max(2, syncX2 - syncX1), plotH);

  const flashT0 = pulse.flash.timeMs;

  // Compute local maxima for clean full-height visual comparison
  let localMaxF = 10;
  const fPts = [];
  for (let i = 0; i < result.lumaSamples.length; i++) {
    const rel = result.lumaSamples[i].t - flashT0;
    if (rel >= minT - 30 && rel <= maxT + 30) {
      const val = result.flashDelta[i];
      if (val > localMaxF) localMaxF = val;
      fPts.push({ rel, val });
    }
  }

  let localMaxA = 1e-6;
  const aPts = [];
  const env = result.audioEnv;
  if (env && env.times.length) {
    for (let i = 0; i < env.times.length; i++) {
      const rel = env.times[i] - flashT0;
      if (rel >= minT - 30 && rel <= maxT + 30) {
        const val = env.values[i];
        if (val > localMaxA) localMaxA = val;
        aPts.push({ rel, val });
      }
    }
  }

  // Draw audio burst fill + line
  if (aPts.length > 1) {
    ctx.beginPath();
    aPts.forEach((p, idx) => {
      const x = toX(p.rel);
      const y = padT + plotH - Math.min(1, p.val / localMaxA) * (plotH * 0.85);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#2dd4bf';
    ctx.lineWidth = 2.2;
    ctx.stroke();

    ctx.lineTo(toX(aPts[aPts.length - 1].rel), padT + plotH);
    ctx.lineTo(toX(aPts[0].rel), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(45, 212, 191, 0.14)';
    ctx.fill();
  }

  // Draw flash curve + fill
  if (fPts.length > 1) {
    ctx.beginPath();
    fPts.forEach((p, idx) => {
      const x = toX(p.rel);
      const y = padT + plotH - Math.min(1, p.val / localMaxF) * (plotH * 0.90);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.4;
    ctx.stroke();

    ctx.lineTo(toX(fPts[fPts.length - 1].rel), padT + plotH);
    ctx.lineTo(toX(fPts[0].rel), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
    ctx.fill();
  }

  // Flash onset marker at x = 0
  const xFlash = toX(0);
  const xTone = toX(rawDiff);
  const deltaColor = Math.abs(rawDiff) <= IN_SYNC_THRESHOLD_MS
    ? '#34d399'
    : (rawDiff < 0 ? '#fbbf24' : '#fb7185');

  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 1.6;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(xFlash, padT);
  ctx.lineTo(xFlash, padT + plotH);
  ctx.stroke();

  // Tone onset marker
  ctx.strokeStyle = deltaColor;
  ctx.beginPath();
  ctx.moveTo(xTone, padT);
  ctx.lineTo(xTone, padT + plotH);
  ctx.stroke();
  ctx.setLineDash([]);

  // Top arrow spanning flash onset -> tone onset
  const arrowY = 17;
  ctx.strokeStyle = deltaColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(xFlash, arrowY);
  ctx.lineTo(xTone, arrowY);
  ctx.stroke();

  // Dots at ends
  ctx.fillStyle = '#38bdf8';
  ctx.beginPath();
  ctx.arc(xFlash, arrowY, 3.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = deltaColor;
  ctx.beginPath();
  ctx.arc(xTone, arrowY, 3.5, 0, Math.PI * 2);
  ctx.fill();

  // Delta label pill centered above midpoint (clamped inside canvas)
  const hasAdj = result.summary && (result.summary.acousticMs > 0 || result.summary.calOffsetMs !== 0);
  const label = `Δ ${formatSignedMs(rawDiff, 1)}${hasAdj ? ' raw' : ''}`;
  ctx.font = 'bold 11.5px ui-monospace, SFMono-Regular, Menlo, monospace';
  const tw = ctx.measureText(label).width + 12;
  const midX = Math.max(padL + tw / 2, Math.min(w - padR - tw / 2, (xFlash + xTone) / 2));
  ctx.fillStyle = 'rgba(10, 14, 22, 0.92)';
  ctx.strokeStyle = deltaColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(midX - tw / 2, arrowY - 11, tw, 20, 6);
  } else {
    ctx.rect(midX - tw / 2, arrowY - 11, tw, 20);
  }
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = deltaColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, midX, arrowY - 0.5);
  ctx.textBaseline = 'alphabetic';
}
