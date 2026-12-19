// SyncPulse Main App Controller
import {
  acousticDelayForDistance,
  computeSummary,
  formatSignedMs,
  generateDemoResult
} from './dsp.js';
import {
  addHistoryEntry,
  clearHistory,
  DEFAULT_SETTINGS,
  loadHistory,
  loadSettings,
  saveSettings
} from './storage.js';
import { analyzeVideoFile, describeVideoError, inferVideoMime } from './video-analyzer.js';
import { LiveCaptureEngine } from './live-capture.js';
import { drawLiveStrip, drawPulseInspector, drawTimeline } from './charts.js';
import { exportTestVideoClip, getSupportedExportMime, TestClipPlayer } from './test-clip.js';

const $ = (id) => document.getElementById(id);

const state = {
  settings: loadSettings(),
  history: loadHistory(),
  activeTab: 'Measure',
  captureMode: 'file', // 'file' | 'live'
  selectedFile: null,
  fileObjectUrl: null,
  analyzeAbort: null,
  currentResult: null,
  selectedPulseIdx: 0,
  genConfig: { freqHz: 1000, intervalMs: 1000, durationSec: 12 },
  exporting: false
};

// -------------------- Toast --------------------
let toastTimer = null;
function showToast(msg, durationMs = 2200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function showMeasureError(msg) {
  const el = $('measureError');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
}

// -------------------- Tabs & Modes --------------------
function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  $('tabMeasure').classList.toggle('active', tabName === 'Measure');
  $('tabResults').classList.toggle('active', tabName === 'Results');
  $('tabTestClip').classList.toggle('active', tabName === 'TestClip');

  if (tabName === 'Results' && state.currentResult) {
    requestAnimationFrame(() => renderResultCharts());
  }
}

function switchCaptureMode(mode) {
  state.captureMode = mode;
  $('modeFileBtn').classList.toggle('active', mode === 'file');
  $('modeFileBtn').setAttribute('aria-selected', String(mode === 'file'));
  $('modeLiveBtn').classList.toggle('active', mode === 'live');
  $('modeLiveBtn').setAttribute('aria-selected', String(mode === 'live'));
  $('fileModePanel').classList.toggle('active', mode === 'file');
  $('liveModePanel').classList.toggle('active', mode === 'live');
  showMeasureError('');

  if (mode === 'live') {
    const insecure = !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia;
    $('liveHttpsWarning').classList.toggle('hidden', !insecure);
  }
}

// -------------------- Pill Helper --------------------
function bindPillGroup(groupId, attr, onSelect) {
  const group = $(groupId);
  if (!group) return;
  group.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    group.querySelectorAll('.pill').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    onSelect(btn.dataset[attr]);
  });
}

function setActivePill(groupId, attr, value) {
  const group = $(groupId);
  if (!group) return;
  group.querySelectorAll('.pill').forEach((p) => {
    p.classList.toggle('active', String(p.dataset[attr]) === String(value));
  });
}

// -------------------- ROI Box Dragging --------------------
function applyRoiToElement(el, roi) {
  const size = roi.size;
  const left = Math.max(0, Math.min(1 - size, roi.cx - size / 2));
  const top = Math.max(0, Math.min(1 - size, roi.cy - size / 2));
  el.style.width = `${size * 100}%`;
  el.style.height = `${size * 100}%`;
  el.style.left = `${left * 100}%`;
  el.style.top = `${top * 100}%`;
}

function syncAllRoiBoxes() {
  const roi = getRoi();
  applyRoiToElement($('fileRoiBox'), roi);
  applyRoiToElement($('liveRoiBox'), roi);
  if (liveEngine) liveEngine.updateConfig(roi, state.settings);
}

function getRoi() {
  return {
    cx: state.settings.roiCx,
    cy: state.settings.roiCy,
    size: state.settings.roiSize
  };
}

function makeViewportRoiDraggable(viewportId, boxId) {
  const viewport = $(viewportId);
  const box = $(boxId);
  let dragging = false;

  const moveToPointer = (e) => {
    const rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (e.clientX - rect.left) / rect.width;
    const ny = (e.clientY - rect.top) / rect.height;
    const half = state.settings.roiSize / 2;
    state.settings.roiCx = Math.max(half, Math.min(1 - half, nx));
    state.settings.roiCy = Math.max(half, Math.min(1 - half, ny));
    syncAllRoiBoxes();
  };

  viewport.addEventListener('pointerdown', (e) => {
    if (box.classList.contains('hidden')) return;
    dragging = true;
    viewport.setPointerCapture?.(e.pointerId);
    moveToPointer(e);
  });

  viewport.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    moveToPointer(e);
  });

  const end = () => {
    if (!dragging) return;
    dragging = false;
    saveSettings(state.settings);
  };
  viewport.addEventListener('pointerup', end);
  viewport.addEventListener('pointercancel', end);
}

// -------------------- Settings UI --------------------
function formatToneLabel(toneMode) {
  if (toneMode === 'broadband') return 'Click/Any';
  const hz = Number(toneMode) || 1000;
  return hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`;
}

function refreshSettingsUi() {
  const s = state.settings;
  const distMs = acousticDelayForDistance(s.distanceM);

  $('qsTone').textContent = formatToneLabel(s.toneMode);
  $('qsDist').textContent = `${Number(s.distanceM).toFixed(1)} m`;
  $('qsCal').textContent = formatSignedMs(s.calOffsetMs);
  $('liveToneLedLabel').textContent = formatToneLabel(s.toneMode);

  setActivePill('setToneGroup', 'tone', s.toneMode);
  setActivePill('setRoiSizeGroup', 'roi', s.roiSize);
  setActivePill('clipSpeedGroup', 'speed', s.clipSpeed);
  setActivePill('scanLimitGroup', 'limit', s.scanLimitSec);
  setActivePill('autoStopGroup', 'pulses', s.autoStopPulses);

  $('setDistance').value = s.distanceM;
  $('setDistanceVal').textContent = `${Number(s.distanceM).toFixed(1)} m (${distMs.toFixed(1)} ms)`;
  $('setCalOffset').value = s.calOffsetMs;
  $('setCalOffsetVal').textContent = formatSignedMs(s.calOffsetMs);
  $('setSessionLabel').value = s.sessionLabel || '';

  syncAllRoiBoxes();

  if (state.currentResult) {
    state.currentResult.summary = computeSummary(state.currentResult.pulses, state.settings);
    renderResults();
  }
}

function openSettings() {
  refreshSettingsUi();
  $('settingsModal').classList.remove('hidden');
}

function closeSettings() {
  saveSettings(state.settings);
  $('settingsModal').classList.add('hidden');
}

// -------------------- Video File Mode --------------------
function loadVideoFile(file, isMimeRetry = false) {
  if (!file) return;
  showMeasureError('');

  if (state.fileObjectUrl) {
    URL.revokeObjectURL(state.fileObjectUrl);
    state.fileObjectUrl = null;
  }

  state.selectedFile = file;
  const blobForUrl = isMimeRetry ? new Blob([file], { type: inferVideoMime(file) }) : file;
  state.fileObjectUrl = URL.createObjectURL(blobForUrl);

  // Show preview card BEFORE setting src/load so iOS Safari always decodes metadata & first frame
  $('fileNameLabel').textContent = file.name || 'Recorded Clip';
  const mb = (file.size / (1024 * 1024)).toFixed(1);
  $('fileMetaLabel').textContent = `${mb} MB · Loading metadata…`;
  $('fileEmptyCard').classList.add('hidden');
  $('filePreviewCard').classList.remove('hidden');
  $('analyzeProgressWrap').classList.add('hidden');
  syncAllRoiBoxes();

  const video = $('fileVideo');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.setAttribute('muted', '');
  video.preload = 'auto';

  video.onloadedmetadata = () => {
    const hasDur = Number.isFinite(video.duration) && video.duration > 0;
    const durLabel = hasDur ? `${video.duration.toFixed(1)}s` : 'live/stream';
    $('fileMetaLabel').textContent = `${video.videoWidth}×${video.videoHeight} · ${durLabel} · ${mb} MB`;
    const scrub = $('fileScrub');
    scrub.max = String(hasDur ? video.duration : 10);
    scrub.value = '0';
    scrub.disabled = !hasDur;
    $('fileScrubTime').textContent = '0.0s';
    if (hasDur && video.duration > 0.6) {
      video.currentTime = 0.25;
      scrub.value = '0.25';
      $('fileScrubTime').textContent = '0.3s';
    }
  };

  video.onerror = () => {
    // Retry once with an inferred MIME type if the file had no/generic MIME type
    if (!isMimeRetry && (!file.type || file.type === 'application/octet-stream')) {
      loadVideoFile(file, true);
      return;
    }
    showMeasureError(describeVideoError(video, file));
  };

  video.src = state.fileObjectUrl;
  video.load();
}

function clearVideoFile() {
  if (state.analyzeAbort) {
    state.analyzeAbort.abort();
    state.analyzeAbort = null;
  }
  const video = $('fileVideo');
  video.onerror = null;
  video.onloadedmetadata = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (state.fileObjectUrl) {
    URL.revokeObjectURL(state.fileObjectUrl);
    state.fileObjectUrl = null;
  }
  state.selectedFile = null;
  $('filePreviewCard').classList.add('hidden');
  $('fileEmptyCard').classList.remove('hidden');
  $('fileFlashPill').classList.add('hidden');
  $('videoFileInput').value = '';
  $('cameraCaptureInput').value = '';
}

async function runVideoAnalysis() {
  if (!state.selectedFile) return;
  showMeasureError('');

  const controller = new AbortController();
  state.analyzeAbort = controller;

  $('btnAnalyzeVideo').disabled = true;
  $('btnCancelAnalyze').classList.remove('hidden');
  $('analyzeProgressWrap').classList.remove('hidden');
  $('analyzeProgressBar').style.width = '4%';
  $('analyzePercentText').textContent = '4%';
  $('analyzeStatusText').textContent = 'Starting analysis…';

  // Unlock an AudioContext synchronously inside the user tap gesture so iOS Safari
  // allows Tier 2 MediaElementAudioSource capture if decodeAudioData fails.
  let audioCtxHint = null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (AudioCtx) {
    try {
      const existing = $('fileVideo').__syncpulseGraph?.ctx;
      audioCtxHint = existing && existing.state !== 'closed' ? existing : new AudioCtx();
      if (audioCtxHint.state === 'suspended') audioCtxHint.resume().catch(() => {});
    } catch {
      audioCtxHint = null;
    }
  }

  try {
    const result = await analyzeVideoFile({
      file: state.selectedFile,
      videoEl: $('fileVideo'),
      viewportEl: $('fileViewport'),
      roi: getRoi(),
      settings: state.settings,
      audioCtxHint,
      signal: controller.signal,
      onProgress: (frac, msg) => {
        const pct = Math.round(Math.max(0, Math.min(1, frac)) * 100);
        $('analyzeProgressBar').style.width = `${pct}%`;
        $('analyzePercentText').textContent = `${pct}%`;
        $('analyzeStatusText').textContent = msg;
      },
      onFlashPreview: (isFlash) => {
        $('fileFlashPill').classList.toggle('hidden', !isFlash);
        $('fileRoiBox').classList.toggle('flashing', isFlash);
      }
    });

    $('fileFlashPill').classList.add('hidden');
    $('fileRoiBox').classList.remove('flashing');

    handleMeasurementComplete(result);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      showToast('Analysis cancelled');
    } else {
      showMeasureError(err?.message || 'Failed to analyze video.');
    }
  } finally {
    // Only close audioCtxHint if it was not bound permanently to the <video> element graph
    if (audioCtxHint && $('fileVideo').__syncpulseGraph?.ctx !== audioCtxHint) {
      audioCtxHint.close().catch(() => {});
    }
    state.analyzeAbort = null;
    $('btnAnalyzeVideo').disabled = false;
    $('btnCancelAnalyze').classList.add('hidden');
    $('analyzeProgressWrap').classList.add('hidden');
    $('fileFlashPill').classList.add('hidden');
    $('fileRoiBox').classList.remove('flashing');
  }
}

// -------------------- Live Capture Mode --------------------
let liveEngine = null;

function initLiveEngine() {
  liveEngine = new LiveCaptureEngine({
    videoEl: $('liveVideo'),
    viewportEl: $('liveViewport'),
    onTelemetry: (t) => {
      $('liveFpsPill').textContent = `${Math.round(t.fps || 0)} fps`;
      $('liveFlashLed').classList.toggle('flash-on', !!t.flashOn);
      $('liveRoiBox').classList.toggle('flashing', !!t.flashOn);
      $('liveToneLed').classList.toggle('tone-on', !!t.toneOn);
      drawLiveStrip($('liveStripCanvas'), t.recentLuma, t.recentAudio, t.nowPerf);

      if (liveEngine.isRecording()) {
        const target = Number(state.settings.autoStopPulses) || 0;
        $('livePulseCountPill').textContent = target > 0
          ? `${t.pulseCount} / ${target}`
          : `${t.pulseCount} pulses`;
        if (t.liveMedianMs !== null && Number.isFinite(t.liveMedianMs)) {
          const adj = t.liveMedianMs - acousticDelayForDistance(state.settings.distanceM) + (Number(state.settings.calOffsetMs) || 0);
          $('liveOffsetPreview').textContent = formatSignedMs(adj);
        }
      }
    },
    onAutoStop: (result) => {
      updateLiveButtons();
      if (navigator.vibrate) navigator.vibrate(25);
      handleMeasurementComplete(result);
    }
  });
}

function updateLiveButtons() {
  const running = liveEngine?.isRunning();
  const recording = liveEngine?.isRecording();

  $('btnLiveToggleCam').textContent = running ? 'Stop Camera' : 'Start Camera';
  $('btnLiveRecord').disabled = !running;
  $('btnLiveRecord').classList.toggle('recording', !!recording);
  $('btnLiveRecordLabel').textContent = recording ? 'Stop & Analyze' : 'Measure';

  $('livePlaceholder').classList.toggle('hidden', !!running);
  $('liveRoiBox').classList.toggle('hidden', !running);
  $('liveStatusPill').classList.toggle('hidden', !running);
  $('liveFpsPill').classList.toggle('hidden', !running);
  $('livePulseCountPill').classList.toggle('hidden', !recording);

  if (running) {
    $('liveStatusPill').textContent = recording ? 'MEASURING' : 'READY';
    $('liveStatusPill').classList.toggle('rec', !!recording);
    syncAllRoiBoxes();
  }
}

async function toggleLiveCamera() {
  showMeasureError('');
  if (liveEngine.isRunning()) {
    liveEngine.stop();
    updateLiveButtons();
    return;
  }
  try {
    await liveEngine.start(getRoi(), state.settings);
    $('liveOffsetPreview').textContent = '-- ms';
    updateLiveButtons();
  } catch (err) {
    showMeasureError(err?.message || 'Unable to start camera.');
    updateLiveButtons();
  }
}

function toggleLiveRecord() {
  showMeasureError('');
  if (!liveEngine.isRunning()) return;
  if (liveEngine.isRecording()) {
    const result = liveEngine.stopRecording();
    updateLiveButtons();
    if (result) handleMeasurementComplete(result);
  } else {
    $('liveOffsetPreview').textContent = '-- ms';
    liveEngine.startRecording();
    updateLiveButtons();
  }
}

// -------------------- Results Rendering --------------------
function handleMeasurementComplete(result) {
  state.currentResult = result;
  state.selectedPulseIdx = 0;

  if (!result.pulses.length) {
    const fCount = result.flashOnsets.length;
    const tCount = result.toneOnsets.length;
    let hint = `Detected ${fCount} flash${fCount === 1 ? '' : 'es'} and ${tCount} tone${tCount === 1 ? '' : 's'}, with 0 matched pairs.`;
    if (fCount === 0) hint += ' Make sure the target box is over the flashing TV screen.';
    if (tCount === 0) hint += ' Check tone frequency in Settings or try "Click / Any".';
    showMeasureError(hint);
  } else {
    showMeasureError('');
    showToast(`Captured ${result.pulses.length} pulse${result.pulses.length === 1 ? '' : 's'}`);
  }

  renderResults();
  switchTab('Results');
}

function renderResultCharts() {
  if (!state.currentResult) return;
  drawPulseInspector($('pulseInspectorCanvas'), state.currentResult, state.selectedPulseIdx);
  drawTimeline($('timelineCanvas'), state.currentResult, state.selectedPulseIdx);
}

function renderResults() {
  const res = state.currentResult;
  if (!res) {
    $('resultsEmpty').classList.remove('hidden');
    $('resultsContent').classList.add('hidden');
    return;
  }

  $('resultsEmpty').classList.add('hidden');
  $('resultsContent').classList.remove('hidden');

  const s = res.summary;
  const srcMap = {
    video: 'Video File',
    live: 'Live Capture',
    demo: 'Demo Clip'
  };
  const fpsTag = res.fpsEstimate ? ` · ${Math.round(res.fpsEstimate)} fps` : '';
  $('resultSourceTag').textContent = `${srcMap[res.source] || 'Measurement'}${fpsTag}`;

  const confBadge = $('resultConfidenceBadge');
  confBadge.className = `confidence-badge ${s.confidence}`;
  confBadge.textContent = s.confidence === 'high'
    ? 'High Confidence'
    : (s.confidence === 'medium' ? 'Medium Confidence' : 'Low Confidence');

  $('resultPrimaryMs').textContent = s.medianMs !== null ? formatSignedMs(s.medianMs) : '-- ms';
  const statusPill = $('resultStatusPill');
  statusPill.className = `status-pill ${s.status === 'none' ? 'late' : s.status}`;
  statusPill.textContent = s.statusLabel;

  $('resultActionTitle').textContent = s.actionTitle;
  $('resultActionText').textContent = s.actionText;

  const acousticNote = $('resultAcousticNote');
  if (s.acousticMs > 0 || s.calOffsetMs !== 0) {
    const parts = [];
    if (s.rawMedianMs !== null) parts.push(`Raw: ${formatSignedMs(s.rawMedianMs, 1)}`);
    if (s.acousticMs > 0) parts.push(`Air delay −${s.acousticMs.toFixed(1)} ms`);
    if (s.calOffsetMs !== 0) parts.push(`Cal ${formatSignedMs(s.calOffsetMs)}`);
    acousticNote.textContent = parts.join('  ·  ');
    acousticNote.classList.remove('hidden');
  } else {
    acousticNote.classList.add('hidden');
  }

  $('statMedian').textContent = s.medianMs !== null ? formatSignedMs(s.medianMs, 1) : '--';
  $('statMean').textContent = s.meanMs !== null ? formatSignedMs(s.meanMs, 1) : '--';
  $('statJitter').textContent = s.stdDevMs !== null ? `±${s.stdDevMs.toFixed(1)}` : '--';
  $('statPulses').textContent = `${s.count} / ${s.totalCount}`;

  // Pulse Inspector Nav
  const total = res.pulses.length;
  if (total > 0) {
    state.selectedPulseIdx = Math.max(0, Math.min(total - 1, state.selectedPulseIdx));
    const p = res.pulses[state.selectedPulseIdx];
    $('inspectorPulseLabel').textContent = `#${p.index}`;
    $('inspectorSubtitle').textContent = `Flash @ ${(p.flash.timeMs / 1000).toFixed(2)}s · Audio @ ${(p.tone.timeMs / 1000).toFixed(2)}s`;
  } else {
    $('inspectorPulseLabel').textContent = '0';
    $('inspectorSubtitle').textContent = 'No matched pulses detected';
  }

  // Pulse list
  const listEl = $('pulseList');
  listEl.innerHTML = '';
  if (!total) {
    listEl.innerHTML = '<p class="empty-inline">No paired pulses found in this recording.</p>';
  } else {
    const distMs = s.acousticMs;
    const calMs = s.calOffsetMs;
    res.pulses.forEach((p, idx) => {
      const adj = p.rawOffsetMs - distMs + calMs;
      const cls = Math.abs(adj) <= 15 ? 'sync' : (adj < 0 ? 'early' : 'late');
      const row = document.createElement('div');
      row.className = `pulse-item${idx === state.selectedPulseIdx ? ' selected' : ''}${p.included ? '' : ' excluded'}`;
      row.innerHTML = `
        <span class="pulse-idx">#${p.index}</span>
        <span class="pulse-times">V ${(p.flash.timeMs / 1000).toFixed(2)}s · A ${(p.tone.timeMs / 1000).toFixed(2)}s</span>
        <span class="pulse-offset ${cls}">${formatSignedMs(adj, 1)}</span>
        <button class="toggle-chip${p.included ? ' on' : ''}" type="button">${p.included ? 'Used' : 'Off'}</button>
      `;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.toggle-chip')) {
          p.included = !p.included;
          res.summary = computeSummary(res.pulses, state.settings);
          renderResults();
          return;
        }
        state.selectedPulseIdx = idx;
        renderResults();
      });
      listEl.appendChild(row);
    });
  }

  renderHistory();
  if (state.activeTab === 'Results') {
    requestAnimationFrame(() => renderResultCharts());
  }
}

function renderHistory() {
  const el = $('historyList');
  const list = state.history;
  if (!list.length) {
    el.innerHTML = '<p class="empty-inline">No saved runs yet.</p>';
    return;
  }
  el.innerHTML = '';
  list.forEach((item) => {
    const cls = Math.abs(item.medianMs) <= 15 ? 'var(--sync)' : (item.medianMs < 0 ? 'var(--early)' : 'var(--late)');
    const dateStr = new Date(item.timestamp).toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
    const div = document.createElement('div');
    div.className = 'history-item';
    div.innerHTML = `
      <div class="history-main">
        <div class="history-label">${escapeHtml(item.label || 'Home Theater Run')}</div>
        <div class="history-meta">${dateStr} · ${item.count} pulses · ±${Number(item.stdDevMs || 0).toFixed(1)} ms</div>
      </div>
      <div class="history-ms" style="color:${cls}">${formatSignedMs(item.medianMs)}</div>
    `;
    el.appendChild(div);
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function saveCurrentToHistory() {
  if (!state.currentResult || state.currentResult.summary.medianMs === null) {
    showToast('No measurement to save');
    return;
  }
  const s = state.currentResult.summary;
  const label = state.settings.sessionLabel.trim() || state.currentResult.label || 'Home Theater Run';
  state.history = addHistoryEntry({
    label,
    medianMs: s.medianMs,
    meanMs: s.meanMs,
    stdDevMs: s.stdDevMs,
    count: s.count,
    source: state.currentResult.source,
    toneMode: state.currentResult.toneMode
  });
  renderHistory();
  showToast('Saved to history');
}

async function copyCurrentSummary() {
  if (!state.currentResult || state.currentResult.summary.medianMs === null) return;
  const s = state.currentResult.summary;
  const lines = [
    `SyncPulse A/V Sync Result: ${formatSignedMs(s.medianMs)} (${s.statusLabel})`,
    `Advice: ${s.actionText}`,
    `Stats: Median ${formatSignedMs(s.medianMs, 1)} | Mean ${formatSignedMs(s.meanMs, 1)} | Jitter ±${s.stdDevMs.toFixed(1)} ms | ${s.count}/${s.totalCount} pulses`
  ];
  const text = lines.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast('Summary copied');
  } catch {
    showToast('Clipboard unavailable');
  }
}

// -------------------- Test Clip Player & Exporter --------------------
const tvPlayer = new TestClipPlayer({
  overlayEl: $('tvModeOverlay'),
  canvasEl: $('tvModeCanvas'),
  counterEl: $('tvModeCounter'),
  specEl: $('tvModeSpec')
});

async function handleExportClip() {
  if (state.exporting) return;
  state.exporting = true;
  $('btnExportClip').disabled = true;
  $('exportProgressWrap').classList.remove('hidden');
  $('exportProgressBar').style.width = '0%';
  $('exportPercentText').textContent = '0%';
  $('exportStatusText').textContent = 'Preparing video encoder…';

  try {
    const info = await exportTestVideoClip({
      ...state.genConfig,
      onProgress: (frac, msg) => {
        const pct = Math.round(frac * 100);
        $('exportProgressBar').style.width = `${pct}%`;
        $('exportPercentText').textContent = `${pct}%`;
        $('exportStatusText').textContent = msg;
      }
    });
    const mb = (info.sizeBytes / (1024 * 1024)).toFixed(2);
    showToast(`Downloaded .${info.ext} (${mb} MB)`);
  } catch (err) {
    showToast(err?.message || 'Export failed', 3200);
  } finally {
    state.exporting = false;
    $('btnExportClip').disabled = false;
    $('exportProgressWrap').classList.add('hidden');
  }
}

// -------------------- Demo --------------------
function loadDemo() {
  const offsets = [-86, -42, 68, -4];
  const pick = offsets[Math.floor(Math.random() * offsets.length)];
  const demo = generateDemoResult(pick, state.settings);
  handleMeasurementComplete(demo);
}

// -------------------- Wire Up --------------------
function init() {
  initLiveEngine();

  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Capture mode switch
  $('modeFileBtn').addEventListener('click', () => switchCaptureMode('file'));
  $('modeLiveBtn').addEventListener('click', () => switchCaptureMode('live'));

  // File / Native camera inputs
  $('btnRecordNative').addEventListener('click', () => $('cameraCaptureInput').click());
  $('btnImportFile').addEventListener('click', () => $('videoFileInput').click());
  $('cameraCaptureInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    loadVideoFile(f);
  });
  $('videoFileInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    loadVideoFile(f);
  });
  $('btnClearFile').addEventListener('click', clearVideoFile);
  $('btnAnalyzeVideo').addEventListener('click', runVideoAnalysis);
  $('btnCancelAnalyze').addEventListener('click', () => state.analyzeAbort?.abort());

  $('fileScrub').addEventListener('input', (e) => {
    const t = Number(e.target.value) || 0;
    const video = $('fileVideo');
    if (Number.isFinite(video.duration)) video.currentTime = t;
    $('fileScrubTime').textContent = `${t.toFixed(1)}s`;
  });

  // Live capture controls
  $('btnLiveToggleCam').addEventListener('click', toggleLiveCamera);
  $('btnLiveRecord').addEventListener('click', toggleLiveRecord);

  // Draggable ROI boxes
  makeViewportRoiDraggable('fileViewport', 'fileRoiBox');
  makeViewportRoiDraggable('liveViewport', 'liveRoiBox');

  // Demo & shortcuts
  $('btnTryDemo').addEventListener('click', loadDemo);
  $('btnTryDemoFromResults').addEventListener('click', loadDemo);
  $('btnGoMeasure').addEventListener('click', () => switchTab('Measure'));
  $('btnMeasureAgain').addEventListener('click', () => switchTab('Measure'));

  // Results controls
  $('btnPrevPulse').addEventListener('click', () => {
    if (!state.currentResult?.pulses.length) return;
    state.selectedPulseIdx = (state.selectedPulseIdx - 1 + state.currentResult.pulses.length) % state.currentResult.pulses.length;
    renderResults();
  });
  $('btnNextPulse').addEventListener('click', () => {
    if (!state.currentResult?.pulses.length) return;
    state.selectedPulseIdx = (state.selectedPulseIdx + 1) % state.currentResult.pulses.length;
    renderResults();
  });
  $('btnSaveHistory').addEventListener('click', saveCurrentToHistory);
  $('btnCopySummary').addEventListener('click', copyCurrentSummary);
  $('btnClearHistory').addEventListener('click', () => {
    state.history = clearHistory();
    renderHistory();
    showToast('History cleared');
  });

  // Quick measure pills
  bindPillGroup('clipSpeedGroup', 'speed', (val) => {
    state.settings.clipSpeed = Number(val) || 1;
    saveSettings(state.settings);
  });
  bindPillGroup('scanLimitGroup', 'limit', (val) => {
    state.settings.scanLimitSec = Number(val);
    saveSettings(state.settings);
  });
  bindPillGroup('autoStopGroup', 'pulses', (val) => {
    state.settings.autoStopPulses = Number(val);
    saveSettings(state.settings);
  });

  // Test Clip generator controls
  bindPillGroup('genFreqGroup', 'freq', (val) => {
    state.genConfig.freqHz = Number(val) || 1000;
  });
  bindPillGroup('genIntervalGroup', 'interval', (val) => {
    state.genConfig.intervalMs = Number(val) || 1000;
  });
  bindPillGroup('genDurationGroup', 'duration', (val) => {
    state.genConfig.durationSec = Number(val) || 12;
  });

  const mime = getSupportedExportMime();
  if (mime) {
    $('exportNote').textContent = `Exports real-time ${mime.ext.toUpperCase()} directly in your browser. Keep this tab open until complete.`;
  } else {
    $('exportNote').textContent = 'Video export is unavailable in this browser — use Full-Screen TV Mode instead.';
    $('btnExportClip').disabled = true;
  }

  $('btnStartTvMode').addEventListener('click', () => tvPlayer.start(state.genConfig));
  $('btnTvClose').addEventListener('click', () => tvPlayer.stop());
  $('btnTvSoundTest').addEventListener('click', () => tvPlayer.playBeepNow());
  $('btnExportClip').addEventListener('click', handleExportClip);

  // Settings modal
  $('btnSettings').addEventListener('click', openSettings);
  $('quickSettingsBar').addEventListener('click', openSettings);
  $('btnCloseSettings').addEventListener('click', closeSettings);
  $('settingsModal').addEventListener('click', (e) => {
    if (e.target === $('settingsModal')) closeSettings();
  });

  bindPillGroup('setToneGroup', 'tone', (val) => {
    state.settings.toneMode = val;
    refreshSettingsUi();
  });
  bindPillGroup('setRoiSizeGroup', 'roi', (val) => {
    state.settings.roiSize = Number(val) || 0.44;
    const half = state.settings.roiSize / 2;
    state.settings.roiCx = Math.max(half, Math.min(1 - half, state.settings.roiCx));
    state.settings.roiCy = Math.max(half, Math.min(1 - half, state.settings.roiCy));
    refreshSettingsUi();
  });
  $('setDistance').addEventListener('input', (e) => {
    state.settings.distanceM = Number(e.target.value) || 0;
    refreshSettingsUi();
  });
  $('setCalOffset').addEventListener('input', (e) => {
    state.settings.calOffsetMs = Number(e.target.value) || 0;
    refreshSettingsUi();
  });
  $('setSessionLabel').addEventListener('input', (e) => {
    state.settings.sessionLabel = e.target.value;
  });
  $('btnResetSettings').addEventListener('click', () => {
    state.settings = { ...DEFAULT_SETTINGS };
    saveSettings(state.settings);
    refreshSettingsUi();
    showToast('Settings reset');
  });

  // Resize listener for crisp charts
  window.addEventListener('resize', () => {
    if (state.activeTab === 'Results' && state.currentResult) {
      renderResultCharts();
    }
  });

  // Initial paint
  refreshSettingsUi();
  renderHistory();

  // Register lightweight PWA service worker
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Expose tiny verification hook for automated checks
  window.__syncpulse = {
    generateDemoResult,
    computeSummary,
    formatSignedMs,
    getState: () => state
  };
}

init();
