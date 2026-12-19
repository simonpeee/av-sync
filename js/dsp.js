// SyncPulse DSP Engine
// Detects white-screen flash rising edges & audio tone burst onsets
// Sign convention: offsetMs = audioTimeMs - flashTimeMs
//   Positive (+): audio is LATE (arrives after flash) -> decrease AVR audio delay / advance audio
//   Negative (-): audio is EARLY (arrives before flash) -> increase AVR audio delay / lip sync

export const SPEED_OF_SOUND_MPS = 343.0;
export const IN_SYNC_THRESHOLD_MS = 15.0;

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, (p / 100) * (sorted.length - 1)));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function median(values) {
  return percentile(values, 50);
}

export function acousticDelayForDistance(distanceM) {
  return (Math.max(0, Number(distanceM) || 0) / SPEED_OF_SOUND_MPS) * 1000.0;
}

export function formatSignedMs(ms, decimals = 0) {
  if (!Number.isFinite(ms)) return '-- ms';
  const rounded = decimals === 0 ? Math.round(ms) : Number(ms.toFixed(decimals));
  const zeroSafe = Object.is(rounded, -0) ? 0 : rounded;
  const sign = zeroSafe > 0 ? '+' : '';
  return `${sign}${decimals === 0 ? zeroSafe : zeroSafe.toFixed(decimals)} ms`;
}

/**
 * Computes windowed Goertzel in-band tone envelope (or broadband HP-RMS for clicks).
 * Timestamps represent the center of each symmetric Hann window, so a 50% power
 * crossing on a sharp step onset aligns directly with the true sample onset t0.
 */
export function computeAudioEnvelope(samples, sampleRate, toneMode = '1000') {
  const isBroadband = toneMode === 'broadband';
  const targetFreq = isBroadband ? 0 : (Number(toneMode) || 1000);

  const winMs = isBroadband ? 6 : (targetFreq <= 500 ? 16 : 10);
  const hopMs = 2;
  const winSize = Math.max(32, Math.round((winMs / 1000) * sampleRate));
  const hopSize = Math.max(16, Math.round((hopMs / 1000) * sampleRate));

  const n = samples.length;
  if (n < winSize) {
    return { times: [], values: [], power: [], rawMax: 0, sampleRate, toneMode, winMs, hopMs };
  }

  // Precompute Hann window
  const hann = new Float32Array(winSize);
  let hannSum = 0;
  for (let i = 0; i < winSize; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)));
    hann[i] = w;
    hannSum += w;
  }
  const hannNorm = 2.0 / hannSum;

  // Goertzel coefficient
  const omega = (2 * Math.PI * targetFreq) / sampleRate;
  const coeff = 2 * Math.cos(omega);

  const frameCount = Math.floor((n - winSize) / hopSize) + 1;
  const times = new Float32Array(frameCount);
  const values = new Float32Array(frameCount);
  const power = new Float32Array(frameCount);

  let rawMax = 0;

  // Simple DC removal & pre-emphasis for broadband mode
  let prevRaw = 0;
  let prevHp = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * hopSize;
    times[f] = ((start + winSize * 0.5) / sampleRate) * 1000.0;

    if (isBroadband) {
      let sumSq = 0;
      let localPrev = f === 0 ? 0 : samples[start - 1];
      let localHp = 0;
      for (let i = 0; i < winSize; i++) {
        const x = samples[start + i];
        const hp = x - localPrev + 0.90 * localHp;
        localPrev = x;
        localHp = hp;
        const wx = hp * hann[i];
        sumSq += wx * wx;
      }
      const rms = Math.sqrt(sumSq / winSize) * 1.6;
      values[f] = rms;
      power[f] = rms * rms;
      if (rms > rawMax) rawMax = rms;
      prevRaw = localPrev;
      prevHp = localHp;
    } else {
      let s1 = 0;
      let s2 = 0;
      let sumSq = 0;
      for (let i = 0; i < winSize; i++) {
        const wx = samples[start + i] * hann[i];
        sumSq += wx * wx;
        const s0 = wx + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      const magSq = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
      const toneMag = Math.sqrt(magSq) * hannNorm;
      const rms = Math.sqrt(sumSq / winSize) * Math.SQRT2 * 1.633; // Hann RMS compensation
      const purity = Math.min(1.0, toneMag / (rms + 1e-6));
      // Mild purity weighting suppresses broadband slams/speech & keeps pure tones crisp
      const score = toneMag * (0.25 + 0.75 * Math.pow(purity, 1.35));
      values[f] = score;
      power[f] = score * score;
      if (score > rawMax) rawMax = score;
    }
  }

  void prevRaw;
  void prevHp;

  return { times, values, power, rawMax, sampleRate, toneMode, winMs, hopMs };
}

/**
 * Computes a local rolling baseline using low percentile within a sliding window.
 */
function computeRollingBaseline(samples, windowMs = 900) {
  const n = samples.length;
  const baseline = new Float32Array(n);
  if (!n) return baseline;

  const avgDt = n > 1 ? (samples[n - 1].t - samples[0].t) / (n - 1) : 16.67;
  const halfWin = Math.max(5, Math.round((windowMs * 0.5) / Math.max(2, avgDt)));
  // Subsample stride so even long 30s 60fps clips stay instant on iPhone
  const stride = Math.max(1, Math.floor(halfWin / 14));
  const buf = [];

  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - halfWin);
    const hi = Math.min(n - 1, i + halfWin);
    buf.length = 0;
    for (let j = lo; j <= hi; j += stride) {
      buf.push(samples[j].y);
    }
    buf.sort((a, b) => a - b);
    const pIdx = Math.floor(0.22 * (buf.length - 1));
    baseline[i] = buf[pIdx];
  }
  return baseline;
}

/**
 * Detects video white-flash rising edges with sub-frame linear interpolation.
 */
export function detectFlashOnsets(lumaSamples, options = {}) {
  const refractoryMs = options.refractoryMs ?? 420;
  const minAbsoluteDelta = options.minAbsoluteDelta ?? 18;

  if (!lumaSamples || lumaSamples.length < 4) {
    return { onsets: [], delta: new Float32Array(0), baseline: new Float32Array(0), threshold: minAbsoluteDelta };
  }

  const n = lumaSamples.length;
  const baseline = computeRollingBaseline(lumaSamples, 900);
  const delta = new Float32Array(n);
  let maxDelta = 0;

  for (let i = 0; i < n; i++) {
    const d = Math.max(0, lumaSamples[i].y - baseline[i]);
    delta[i] = d;
    if (d > maxDelta) maxDelta = d;
  }

  // Use 99.2nd percentile to ignore single bad frame glitch while capturing 1-2 frame flashes
  const pRef = Math.max(percentile(delta, 99.0), maxDelta * 0.8);
  const threshold = Math.max(minAbsoluteDelta, pRef * 0.42);

  if (pRef < minAbsoluteDelta) {
    return { onsets: [], delta, baseline, threshold };
  }

  const onsets = [];
  let i = 1;
  while (i < n - 1) {
    if (delta[i] >= threshold) {
      // Find peak within this flash cluster (~220 ms)
      const peakStartTime = lumaSamples[i].t;
      let peakIdx = i;
      let j = i;
      while (j < n && lumaSamples[j].t - peakStartTime <= 220) {
        if (delta[j] > delta[peakIdx]) peakIdx = j;
        if (j > peakIdx && delta[j] < threshold * 0.4) break;
        j++;
      }

      // Interpolate 50% rising crossing walking backward from peak
      const peakVal = delta[peakIdx];
      const halfLevel = peakVal * 0.50;
      let crossIdx = peakIdx;
      while (crossIdx > 0 && delta[crossIdx] >= halfLevel && peakIdx - crossIdx < 8) {
        crossIdx--;
      }

      let onsetTime = lumaSamples[peakIdx].t;
      if (crossIdx < peakIdx && delta[crossIdx + 1] > delta[crossIdx]) {
        const frac = (halfLevel - delta[crossIdx]) / (delta[crossIdx + 1] - delta[crossIdx]);
        const clamped = Math.max(0, Math.min(1, frac));
        onsetTime = lumaSamples[crossIdx].t + clamped * (lumaSamples[crossIdx + 1].t - lumaSamples[crossIdx].t);
      }

      // Check refractory distance against previous flash
      const last = onsets[onsets.length - 1];
      if (!last || onsetTime - last.timeMs >= refractoryMs) {
        onsets.push({
          timeMs: onsetTime,
          peakTimeMs: lumaSamples[peakIdx].t,
          peakDelta: peakVal,
          peakY: lumaSamples[peakIdx].y,
          baseY: baseline[peakIdx]
        });
      }

      // Skip past refractory tail
      const skipUntil = lumaSamples[peakIdx].t + Math.min(refractoryMs * 0.65, 280);
      i = peakIdx + 1;
      while (i < n && lumaSamples[i].t < skipUntil) i++;
    } else {
      i++;
    }
  }

  return { onsets, delta, baseline, threshold };
}

/**
 * Detects audio tone burst onsets from computeAudioEnvelope output.
 */
export function detectToneOnsets(envelope, options = {}) {
  const refractoryMs = options.refractoryMs ?? 420;
  const isBroadband = envelope.toneMode === 'broadband';
  const minActiveMs = options.minActiveMs ?? (isBroadband ? 2 : 8);

  const { times, values, power, hopMs } = envelope;
  const n = power.length;
  if (n < 6) {
    return { onsets: [], thresholdPower: 0, noiseFloorPower: 0, peakRefPower: 0 };
  }

  const noiseFloorPower = percentile(power, 25);
  const p995 = percentile(power, 99.5);
  const maxPow = power.reduce((m, v) => (v > m ? v : m), 0);
  const peakRefPower = Math.max(p995, maxPow * 0.72);

  // Require clear SNR above room floor
  const minAbsPower = 1e-6;
  const minSnrRatio = isBroadband ? 8.0 : 10.0;
  if (peakRefPower < Math.max(minAbsPower, noiseFloorPower * minSnrRatio)) {
    return { onsets: [], thresholdPower: 0, noiseFloorPower, peakRefPower };
  }

  // Trigger threshold in power domain
  const thresholdPower = noiseFloorPower + (peakRefPower - noiseFloorPower) * 0.24;
  const minActiveFrames = Math.max(1, Math.round(minActiveMs / hopMs));

  const onsets = [];
  let i = 0;
  while (i < n) {
    if (power[i] >= thresholdPower) {
      // Measure burst region (~160 ms max peak search)
      const startIdx = i;
      const startTime = times[i];
      let peakIdx = i;
      let activeCount = 0;
      let j = i;
      while (j < n && times[j] - startTime <= 240) {
        if (power[j] >= thresholdPower * 0.65) activeCount++;
        if (power[j] > power[peakIdx]) peakIdx = j;
        if (j > peakIdx && power[j] < thresholdPower * 0.35) break;
        j++;
      }

      if (activeCount >= minActiveFrames) {
        // Walk backward from peak to exact 35% power rising crossing (minimizes Hann + ramp bias)
        const localFloor = noiseFloorPower;
        const targetPow = localFloor + (power[peakIdx] - localFloor) * 0.35;
        let k = peakIdx;
        const maxBack = Math.max(0, startIdx - Math.round(35 / hopMs));
        while (k > maxBack && power[k] >= targetPow) {
          k--;
        }

        let onsetTime = times[Math.min(k + 1, n - 1)];
        if (k + 1 < n && power[k + 1] > power[k]) {
          const frac = (targetPow - power[k]) / (power[k + 1] - power[k]);
          const clamped = Math.max(0, Math.min(1, frac));
          onsetTime = times[k] + clamped * (times[k + 1] - times[k]);
        }

        const last = onsets[onsets.length - 1];
        if (!last || onsetTime - last.timeMs >= refractoryMs) {
          onsets.push({
            timeMs: onsetTime,
            peakTimeMs: times[peakIdx],
            peakAmp: values[peakIdx],
            peakPower: power[peakIdx],
            snrDb: 10 * Math.log10((power[peakIdx] + 1e-12) / (noiseFloorPower + 1e-12))
          });
        }
      }

      const skipUntil = times[peakIdx] + Math.min(refractoryMs * 0.72, 300);
      i = peakIdx + 1;
      while (i < n && times[i] < skipUntil) i++;
    } else {
      i++;
    }
  }

  return { onsets, thresholdPower, noiseFloorPower, peakRefPower };
}

/**
 * Greedy 1-to-1 nearest pairing between flash onsets and tone onsets.
 */
export function pairFlashAndTone(flashOnsets, toneOnsets, maxWindowMs = 460) {
  const candidates = [];
  for (let fi = 0; fi < flashOnsets.length; fi++) {
    for (let ti = 0; ti < toneOnsets.length; ti++) {
      const diff = toneOnsets[ti].timeMs - flashOnsets[fi].timeMs;
      if (Math.abs(diff) <= maxWindowMs) {
        candidates.push({ fi, ti, diff, absDiff: Math.abs(diff) });
      }
    }
  }
  candidates.sort((a, b) => a.absDiff - b.absDiff);

  const usedF = new Set();
  const usedT = new Set();
  const pairs = [];

  for (const c of candidates) {
    if (usedF.has(c.fi) || usedT.has(c.ti)) continue;
    usedF.add(c.fi);
    usedT.add(c.ti);
    pairs.push({
      flash: flashOnsets[c.fi],
      tone: toneOnsets[c.ti],
      rawOffsetMs: c.diff,
      included: true
    });
  }

  pairs.sort((a, b) => a.flash.timeMs - b.flash.timeMs);
  pairs.forEach((p, idx) => { p.index = idx + 1; });
  return pairs;
}

/**
 * Computes summary statistics & AVR adjustment guidance for a set of paired pulses.
 */
export function computeSummary(pulses, settings = {}) {
  const acousticMs = acousticDelayForDistance(settings.distanceM || 0);
  const calOffsetMs = Number(settings.calOffsetMs) || 0;

  const active = pulses.filter((p) => p.included);
  const rawOffsets = active.map((p) => p.rawOffsetMs);
  const adjOffsets = rawOffsets.map((raw) => raw - acousticMs + calOffsetMs);

  if (!adjOffsets.length) {
    return {
      count: 0,
      totalCount: pulses.length,
      rawMedianMs: null,
      medianMs: null,
      meanMs: null,
      stdDevMs: null,
      minMs: null,
      maxMs: null,
      acousticMs,
      calOffsetMs,
      confidence: 'low',
      status: 'none',
      statusLabel: 'NO PULSES',
      actionTitle: 'No Active Pulses',
      actionText: 'Enable at least one detected pulse to calculate your sync offset.'
    };
  }

  const rawMedianMs = median(rawOffsets);
  const medianMs = median(adjOffsets);
  const meanMs = adjOffsets.reduce((s, v) => s + v, 0) / adjOffsets.length;
  const variance = adjOffsets.length > 1
    ? adjOffsets.reduce((s, v) => s + (v - meanMs) * (v - meanMs), 0) / (adjOffsets.length - 1)
    : 0;
  const stdDevMs = Math.sqrt(variance);
  const minMs = Math.min(...adjOffsets);
  const maxMs = Math.max(...adjOffsets);

  let confidence = 'low';
  if (adjOffsets.length >= 5 && stdDevMs <= 12) confidence = 'high';
  else if (adjOffsets.length >= 3 && stdDevMs <= 24) confidence = 'medium';

  const absMed = Math.abs(medianMs);
  const roundedAbs = Math.round(absMed);

  let status, statusLabel, actionTitle, actionText;
  if (absMed <= IN_SYNC_THRESHOLD_MS) {
    status = 'sync';
    statusLabel = 'IN SYNC';
    actionTitle = 'Spot On';
    actionText = `Audio and video are within ${roundedAbs} ms — well inside the imperceptible lip-sync window (±${IN_SYNC_THRESHOLD_MS} ms). No receiver change needed.`;
  } else if (medianMs < 0) {
    status = 'early';
    statusLabel = 'AUDIO EARLY';
    actionTitle = 'Delay Audio (Most Common)';
    actionText = `Audio arrives ${roundedAbs} ms before the TV flash. Increase your AVR / soundbar "Audio Delay" or "Lip Sync" setting by ${roundedAbs} ms.`;
  } else {
    status = 'late';
    statusLabel = 'AUDIO LATE';
    actionTitle = 'Advance Audio / Lower Delay';
    actionText = `Audio arrives ${roundedAbs} ms after the TV flash. Decrease your AVR "Audio Delay" by ${roundedAbs} ms (or set it toward 0 ms). If already at 0, disable extra audio processing, check eARC/ARC, or enable Game Mode on the TV.`;
  }

  return {
    count: adjOffsets.length,
    totalCount: pulses.length,
    rawMedianMs,
    medianMs,
    meanMs,
    stdDevMs,
    minMs,
    maxMs,
    acousticMs,
    calOffsetMs,
    confidence,
    status,
    statusLabel,
    actionTitle,
    actionText
  };
}

/**
 * Full end-to-end analysis from extracted luma samples + audio PCM or precomputed envelope.
 */
export function analyzeSignals({
  lumaSamples,
  audioSamples,
  sampleRate,
  audioEnvelope,
  toneMode = '1000',
  speedFactor = 1.0,
  source = 'video',
  label = '',
  fpsEstimate = null,
  settings = {}
}) {
  // Apply Slo-Mo playback speed scaling if clip was served slowed down
  const scaledLuma = speedFactor !== 1.0
    ? lumaSamples.map((s) => ({ t: s.t * speedFactor, y: s.y }))
    : lumaSamples;

  const env = audioEnvelope || computeAudioEnvelope(audioSamples, sampleRate, toneMode);
  const scaledEnv = speedFactor !== 1.0
    ? {
        ...env,
        times: env.times.map((t) => t * speedFactor),
        hopMs: env.hopMs * speedFactor,
        winMs: env.winMs * speedFactor
      }
    : env;

  const flashRes = detectFlashOnsets(scaledLuma);
  const toneRes = detectToneOnsets(scaledEnv);
  const pulses = pairFlashAndTone(flashRes.onsets, toneRes.onsets, 480);

  const durationMs = Math.max(
    scaledLuma.length ? scaledLuma[scaledLuma.length - 1].t : 0,
    scaledEnv.times.length ? scaledEnv.times[scaledEnv.times.length - 1] : 0
  );

  // Estimate effective FPS
  let effFps = fpsEstimate;
  if (!effFps && scaledLuma.length > 2) {
    const dt = (scaledLuma[scaledLuma.length - 1].t - scaledLuma[0].t) / (scaledLuma.length - 1);
    effFps = dt > 0 ? 1000 / dt : null;
  }

  return {
    source,
    label,
    toneMode,
    speedFactor,
    durationMs,
    fpsEstimate: effFps,
    lumaSamples: scaledLuma,
    flashDelta: flashRes.delta,
    flashBaseline: flashRes.baseline,
    flashThreshold: flashRes.threshold,
    flashOnsets: flashRes.onsets,
    audioEnv: scaledEnv,
    toneThresholdPower: toneRes.thresholdPower,
    toneNoiseFloorPower: toneRes.noiseFloorPower,
    toneOnsets: toneRes.onsets,
    pulses,
    summary: computeSummary(pulses, settings)
  };
}

/**
 * Generates a realistic synthetic flash + 1kHz tone recording and runs it through
 * the real DSP pipeline for interactive demos & instant algorithm verification.
 */
export function generateDemoResult(targetOffsetMs = -84, settings = {}) {
  const sampleRate = 48000;
  const durationSec = 7.4;
  const fps = 60;
  const toneFreq = settings.toneMode === 'broadband' ? 1000 : (Number(settings.toneMode) || 1000);
  const toneMode = settings.toneMode === 'broadband' ? '1000' : (settings.toneMode || '1000');

  // Realistic non-frame-aligned pulse times (simulating unsynced TV vs 60fps camera shutter phase)
  const pulseTimesMs = [858, 1861, 2855, 3863, 4857, 5862];
  // Small deterministic realistic jitter per pulse
  const jitters = [-3.2, 1.8, -0.9, 2.4, -1.6, 1.1];

  // Video luma at 60 fps
  const totalFrames = Math.floor(durationSec * fps);
  const lumaSamples = [];
  for (let f = 0; f < totalFrames; f++) {
    const t = (f / fps) * 1000;
    let y = 18 + Math.sin(t / 1300) * 1.4 + Math.sin(f * 2.1) * 0.6; // subtle dark room drift
    for (const pt of pulseTimesMs) {
      const dt = t - pt;
      if (dt >= 0 && dt < 34) {
        y = 228; // crisp 2-frame white flash
      } else if (dt >= -5 && dt < 0) {
        y = 18 + (210 * (dt + 5)) / 5; // fast OLED rise
      } else if (dt >= 34 && dt < 52) {
        y = 18 + 210 * (1 - (dt - 34) / 18); // rapid fall
      }
    }
    lumaSamples.push({ t, y: Math.max(0, Math.min(255, y)) });
  }

  // Audio PCM at 48 kHz
  const totalSamples = Math.floor(durationSec * sampleRate);
  const audioSamples = new Float32Array(totalSamples);
  let seed = 4219;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < totalSamples; i++) {
    // Faint room floor + 60Hz hum
    audioSamples[i] = rand() * 0.006 + Math.sin((2 * Math.PI * 60 * i) / sampleRate) * 0.003;
  }

  const burstDurMs = 52;
  const rampMs = 3;
  pulseTimesMs.forEach((pt, idx) => {
    const onsetMs = pt + targetOffsetMs + jitters[idx % jitters.length];
    const startIdx = Math.max(0, Math.round((onsetMs / 1000) * sampleRate));
    const len = Math.round((burstDurMs / 1000) * sampleRate);
    const ramp = Math.round((rampMs / 1000) * sampleRate);
    for (let k = 0; k < len && startIdx + k < totalSamples; k++) {
      let env = 1.0;
      if (k < ramp) env = 0.5 * (1 - Math.cos((Math.PI * k) / ramp));
      else if (k > len - ramp) env = 0.5 * (1 - Math.cos((Math.PI * (len - k)) / ramp));
      const tSec = k / sampleRate;
      audioSamples[startIdx + k] += Math.sin(2 * Math.PI * toneFreq * tSec) * 0.55 * env;
    }
  });

  return analyzeSignals({
    lumaSamples,
    audioSamples,
    sampleRate,
    toneMode,
    speedFactor: 1,
    source: 'demo',
    label: `Demo Clip (${formatSignedMs(targetOffsetMs)})`,
    fpsEstimate: fps,
    settings
  });
}
