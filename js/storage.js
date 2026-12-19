const SETTINGS_KEY = 'syncpulse.settings.v1';
const HISTORY_KEY = 'syncpulse.history.v1';

export const DEFAULT_SETTINGS = {
  toneMode: '1000',     // '440' | '1000' | '2000' | 'broadband'
  distanceM: 0,         // 0..8 m speaker-to-mic distance
  calOffsetMs: 0,       // -150..+150 ms device calibration offset
  roiSize: 0.44,        // 0.28 | 0.44 | 0.68
  roiCx: 0.5,           // 0..1 center X
  roiCy: 0.5,           // 0..1 center Y
  sessionLabel: '',
  autoStopPulses: 6,
  clipSpeed: 1,
  scanLimitSec: 15
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore quota errors
  }
}

export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function saveHistory(entries) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(entries.slice(0, 30)));
  } catch {
    // ignore quota errors
  }
}

export function addHistoryEntry(entry) {
  const list = loadHistory();
  list.unshift({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    timestamp: new Date().toISOString(),
    ...entry
  });
  saveHistory(list);
  return list;
}

export function clearHistory() {
  saveHistory([]);
  return [];
}
