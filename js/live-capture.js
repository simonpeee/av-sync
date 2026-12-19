// Live Camera + Mic Capture Engine
// Uses getUserMedia (disabling echoCancellation/noiseSuppression/AGC so pure tones stay crisp),
// AudioWorklet (Blob URL) with ScriptProcessor fallback, and requestVideoFrameCallback.

import { analyzeSignals, computeAudioEnvelope, detectFlashOnsets, detectToneOnsets, pairFlashAndTone } from './dsp.js';
import { computePatchLuma, mapRoiToVideoRect } from './video-analyzer.js';

const WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const ch = input[0];
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      this.port.postMessage({ samples: copy, currentTime: currentTime }, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
`;

export class LiveCaptureEngine {
  constructor({ videoEl, viewportEl, onTelemetry, onAutoStop }) {
    this.videoEl = videoEl;
    this.viewportEl = viewportEl;
    this.onTelemetry = onTelemetry || (() => {});
    this.onAutoStop = onAutoStop || (() => {});

    this.stream = null;
    this.audioCtx = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.workletUrl = null;
    this.sinkGain = null;

    this.active = false;
    this.recording = false;
    this.settings = {};
    this.roi = { cx: 0.5, cy: 0.5, size: 0.44 };

    // Scratch canvas for ROI luma sampling
    this.patchSize = 36;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.patchSize;
    this.canvas.height = this.patchSize;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

    // Live frame loop
    this.rvfcHandle = null;
    this.rafHandle = null;
    this.lastFramePerf = 0;
    this.smoothedFps = 0;

    // Live display baseline & LED indicators
    this.rollingMinLuma = 255;
    this.recentLuma = [];      // rolling last 3s for strip
    this.recentAudio = [];     // rolling last 3s for strip
    this.lastTonePeak = 0;
    this.lastFlashLed = false;
    this.lastToneLed = false;

    // Recorded buffers
    this.recStartPerf = 0;
    this.recLuma = [];
    this.recAudioChunks = [];  // { samples: Float32Array, endPerfMs: number }
    this.sampleRate = 48000;

    // Periodic live pulse counter during recording
    this.countTimer = null;
    this.livePulseCount = 0;
    this.liveMedianMs = null;

    // Smoothed clock mapping between audioCtx.currentTime and performance.now()
    this.perfAtCtxZero = null;
  }

  isRunning() {
    return this.active;
  }

  isRecording() {
    return this.recording;
  }

  updateConfig(roi, settings) {
    if (roi) this.roi = roi;
    if (settings) this.settings = settings;
  }

  async start(roi, settings) {
    this.updateConfig(roi, settings);
    if (this.active) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Camera & microphone API requires HTTPS on iPhone Safari. Use "iPhone Camera / File" mode instead.');
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is not supported in this browser.');
    }

    // Create/resume AudioContext synchronously inside user gesture chain
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }
    this.sampleRate = this.audioCtx.sampleRate;

    const constraints = {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60, min: 30 }
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1
      }
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      if (this.audioCtx) {
        this.audioCtx.close().catch(() => {});
        this.audioCtx = null;
      }
      if (err && err.name === 'NotAllowedError') {
        throw new Error('Camera and microphone permission was denied. Allow access in Safari Settings and try again.');
      }
      throw new Error('Could not open camera/microphone: ' + (err?.message || 'Unknown error'));
    }

    this.videoEl.srcObject = this.stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    await this.videoEl.play();

    // Hook up Web Audio PCM capture
    this.sourceNode = this.audioCtx.createMediaStreamSource(this.stream);
    this.sinkGain = this.audioCtx.createGain();
    this.sinkGain.gain.value = 0; // silent sink so graph stays pulled without feedback
    this.sinkGain.connect(this.audioCtx.destination);

    this.perfAtCtxZero = performance.now() - this.audioCtx.currentTime * 1000;

    if (this.audioCtx.audioWorklet) {
      try {
        const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
        this.workletUrl = URL.createObjectURL(blob);
        await this.audioCtx.audioWorklet.addModule(this.workletUrl);
        this.workletNode = new AudioWorkletNode(this.audioCtx, 'pcm-capture-processor');
        this.workletNode.port.onmessage = (e) => {
          this._handleAudioChunk(e.data.samples, e.data.currentTime);
        };
        this.sourceNode.connect(this.workletNode);
        this.workletNode.connect(this.sinkGain);
      } catch {
        this._attachScriptProcessor();
      }
    } else {
      this._attachScriptProcessor();
    }

    this.active = true;
    this.recentLuma = [];
    this.recentAudio = [];
    this.rollingMinLuma = 255;
    this.lastFramePerf = 0;
    this.smoothedFps = 0;
    this._scheduleVideoFrame();
  }

  _attachScriptProcessor() {
    const proc = this.audioCtx.createScriptProcessor(1024, 1, 1);
    proc.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      this._handleAudioChunk(copy, ev.playbackTime || this.audioCtx.currentTime);
    };
    this.sourceNode.connect(proc);
    proc.connect(this.sinkGain);
    this.scriptNode = proc;
  }

  _getAlignedPerfMs(ctxTime) {
    let estimate = performance.now();
    if (this.audioCtx && typeof this.audioCtx.getOutputTimestamp === 'function') {
      const ts = this.audioCtx.getOutputTimestamp();
      if (ts && ts.performanceTime > 0 && ts.contextTime >= 0) {
        const mapped = ts.performanceTime + (ctxTime - ts.contextTime) * 1000;
        if (Math.abs(mapped - estimate) < 500) {
          const z = ts.performanceTime - ts.contextTime * 1000;
          this.perfAtCtxZero = this.perfAtCtxZero === null ? z : (this.perfAtCtxZero * 0.92 + z * 0.08);
          return this.perfAtCtxZero + ctxTime * 1000;
        }
      }
    }
    const zNow = estimate - ctxTime * 1000;
    this.perfAtCtxZero = this.perfAtCtxZero === null ? zNow : (this.perfAtCtxZero * 0.95 + zNow * 0.05);
    return this.perfAtCtxZero + ctxTime * 1000;
  }

  _handleAudioChunk(samples, ctxTime) {
    if (!this.active) return;
    const chunkPerfEnd = this._getAlignedPerfMs(ctxTime) + (samples.length / this.sampleRate) * 1000;
    const nowPerf = performance.now();

    // Quick in-band amplitude indicator for live strip & LED
    let sumSq = 0;
    const targetFreq = this.settings.toneMode === 'broadband' ? 0 : (Number(this.settings.toneMode) || 1000);
    let level = 0;

    if (targetFreq === 0) {
      for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
      level = Math.sqrt(sumSq / samples.length);
    } else {
      const omega = (2 * Math.PI * targetFreq) / this.sampleRate;
      const coeff = 2 * Math.cos(omega);
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < samples.length; i++) {
        const s0 = samples[i] + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      const magSq = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
      level = Math.sqrt(magSq) / (samples.length * 0.5);
    }

    const normLevel = Math.min(1, level * 5.0);
    this.lastTonePeak = this.lastTonePeak * 0.65 + normLevel * 0.35;
    this.lastToneLed = normLevel > 0.22;

    this.recentAudio.push({ t: nowPerf, v: normLevel });
    const cutoff = nowPerf - 3000;
    while (this.recentAudio.length && this.recentAudio[0].t < cutoff) this.recentAudio.shift();

    if (this.recording) {
      this.recAudioChunks.push({ samples, endPerfMs: chunkPerfEnd });
    }
  }

  _scheduleVideoFrame() {
    if (!this.active) return;
    if (typeof this.videoEl.requestVideoFrameCallback === 'function') {
      this.rvfcHandle = this.videoEl.requestVideoFrameCallback((now, metadata) => {
        this._handleVideoFrame(now, metadata);
        this._scheduleVideoFrame();
      });
    } else {
      this.rafHandle = requestAnimationFrame((now) => {
        this._handleVideoFrame(now, null);
        this._scheduleVideoFrame();
      });
    }
  }

  _handleVideoFrame(now, metadata) {
    if (!this.active || this.videoEl.readyState < 2) return;

    // Choose best monotonic timestamp on performance.now() epoch
    let framePerf = now;
    if (metadata) {
      if (typeof metadata.captureTime === 'number' && Math.abs(metadata.captureTime - performance.now()) < 500) {
        framePerf = metadata.captureTime;
      } else if (typeof metadata.receiveTime === 'number' && Math.abs(metadata.receiveTime - performance.now()) < 500) {
        framePerf = metadata.receiveTime;
      }
    }

    if (this.lastFramePerf > 0) {
      const dt = framePerf - this.lastFramePerf;
      if (dt > 1 && dt < 200) {
        const inst = 1000 / dt;
        this.smoothedFps = this.smoothedFps ? this.smoothedFps * 0.85 + inst * 0.15 : inst;
      }
    }
    this.lastFramePerf = framePerf;

    const rect = this.viewportEl.getBoundingClientRect();
    const roiRect = mapRoiToVideoRect(
      this.videoEl.videoWidth,
      this.videoEl.videoHeight,
      rect.width,
      rect.height,
      this.roi,
      'cover'
    );

    this.ctx.drawImage(this.videoEl, roiRect.sx, roiRect.sy, roiRect.sw, roiRect.sh, 0, 0, this.patchSize, this.patchSize);
    const y = computePatchLuma(this.ctx.getImageData(0, 0, this.patchSize, this.patchSize));

    if (y < this.rollingMinLuma) this.rollingMinLuma = y;
    else this.rollingMinLuma = this.rollingMinLuma * 0.99 + y * 0.01;

    const delta = Math.max(0, y - this.rollingMinLuma);
    const normLuma = Math.min(1, delta / 140);
    this.lastFlashLed = delta > 32;

    this.recentLuma.push({ t: framePerf, v: normLuma });
    const cutoff = framePerf - 3000;
    while (this.recentLuma.length && this.recentLuma[0].t < cutoff) this.recentLuma.shift();

    if (this.recording) {
      this.recLuma.push({ t: framePerf - this.recStartPerf, y });
    }

    this.onTelemetry({
      fps: this.smoothedFps,
      flashOn: this.lastFlashLed,
      toneOn: this.lastToneLed,
      recentLuma: this.recentLuma,
      recentAudio: this.recentAudio,
      nowPerf: framePerf,
      pulseCount: this.livePulseCount,
      liveMedianMs: this.liveMedianMs
    });
  }

  startRecording() {
    if (!this.active || this.recording) return;
    this.recStartPerf = performance.now();
    this.recLuma = [];
    this.recAudioChunks = [];
    this.livePulseCount = 0;
    this.liveMedianMs = null;
    this.recording = true;

    this.countTimer = setInterval(() => this._checkLiveProgress(), 650);
  }

  _buildLinearAudio() {
    if (!this.recAudioChunks.length) return { audio: new Float32Array(0), startOffsetMs: 0 };
    let totalSamples = 0;
    for (const c of this.recAudioChunks) totalSamples += c.samples.length;
    const out = new Float32Array(totalSamples);
    let pos = 0;
    for (const c of this.recAudioChunks) {
      out.set(c.samples, pos);
      pos += c.samples.length;
    }
    // Compute outlier-resistant startOffsetMs across all captured chunks
    const anchors = [];
    let cumSamples = 0;
    for (const c of this.recAudioChunks) {
      cumSamples += c.samples.length;
      anchors.push(c.endPerfMs - (cumSamples / this.sampleRate) * 1000 - this.recStartPerf);
    }
    anchors.sort((a, b) => a - b);
    const startOffsetMs = anchors[Math.floor(anchors.length / 2)];
    return { audio: out, startOffsetMs };
  }

  _checkLiveProgress() {
    if (!this.recording || this.recLuma.length < 25 || this.recAudioChunks.length < 8) return;
    const { audio, startOffsetMs } = this._buildLinearAudio();
    if (audio.length < this.sampleRate * 0.5) return;

    const env = computeAudioEnvelope(audio, this.sampleRate, this.settings.toneMode || '1000');
    const shiftedTimes = new Float32Array(env.times.length);
    for (let i = 0; i < env.times.length; i++) shiftedTimes[i] = env.times[i] + startOffsetMs;
    const alignedEnv = { ...env, times: shiftedTimes };

    const flashRes = detectFlashOnsets(this.recLuma);
    const toneRes = detectToneOnsets(alignedEnv);
    const pairs = pairFlashAndTone(flashRes.onsets, toneRes.onsets, 480);

    this.livePulseCount = pairs.length;
    if (pairs.length > 0) {
      const sorted = pairs.map((p) => p.rawOffsetMs).sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      this.liveMedianMs = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    const targetPulses = Number(this.settings.autoStopPulses) || 0;
    if (targetPulses > 0 && pairs.length >= targetPulses) {
      const result = this.stopRecording();
      if (result) this.onAutoStop(result);
    }
  }

  stopRecording() {
    if (!this.recording) return null;
    this.recording = false;
    if (this.countTimer) {
      clearInterval(this.countTimer);
      this.countTimer = null;
    }

    const { audio, startOffsetMs } = this._buildLinearAudio();
    const env = computeAudioEnvelope(audio, this.sampleRate, this.settings.toneMode || '1000');
    const shiftedTimes = new Float32Array(env.times.length);
    for (let i = 0; i < env.times.length; i++) shiftedTimes[i] = env.times[i] + startOffsetMs;
    const alignedEnv = { ...env, times: shiftedTimes };

    return analyzeSignals({
      lumaSamples: this.recLuma.slice(),
      audioEnvelope: alignedEnv,
      toneMode: this.settings.toneMode || '1000',
      speedFactor: 1,
      source: 'live',
      label: this.settings.sessionLabel || 'Live Capture',
      fpsEstimate: this.smoothedFps || null,
      settings: this.settings
    });
  }

  stop() {
    if (this.recording) {
      this.recording = false;
      if (this.countTimer) {
        clearInterval(this.countTimer);
        this.countTimer = null;
      }
    }
    this.active = false;

    if (this.rvfcHandle !== null && this.videoEl.cancelVideoFrameCallback) {
      try { this.videoEl.cancelVideoFrameCallback(this.rvfcHandle); } catch {}
      this.rvfcHandle = null;
    }
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }

    if (this.workletNode) {
      try { this.workletNode.disconnect(); } catch {}
      this.workletNode = null;
    }
    if (this.scriptNode) {
      try { this.scriptNode.disconnect(); } catch {}
      this.scriptNode.onaudioprocess = null;
      this.scriptNode = null;
    }
    if (this.sourceNode) {
      try { this.sourceNode.disconnect(); } catch {}
      this.sourceNode = null;
    }
    if (this.sinkGain) {
      try { this.sinkGain.disconnect(); } catch {}
      this.sinkGain = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.videoEl.srcObject = null;
  }
}
