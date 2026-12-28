// 365 Spicery — Rotating Gemini API Keys + Custom Settings Override
// Supports built-in rotating pool + user-configured keys in localStorage

// Add rotating Gemini keys via Settings -> Gemini API Keys (stored locally in localStorage).
// Kept empty in git so no API keys are exposed in source control.
const DEFAULT_GEMINI_KEYS = [];

const CUSTOM_KEYS_STORAGE = 'lv_pi_custom_gemini_keys_v1';
let currentKeyIndex = 0;

export function getCustomGeminiKeys() {
  try {
    const raw = localStorage.getItem(CUSTOM_KEYS_STORAGE);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(k => String(k).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function saveCustomGeminiKeys(keysArray) {
  const cleaned = (keysArray || []).map(k => String(k).trim()).filter(Boolean);
  try {
    localStorage.setItem(CUSTOM_KEYS_STORAGE, JSON.stringify(cleaned));
  } catch {}
  currentKeyIndex = 0;
  return cleaned;
}

export function getAllGeminiKeys() {
  const custom = getCustomGeminiKeys();
  // Prioritize custom keys first if provided, followed by default rotating pool
  const combined = [...custom, ...DEFAULT_GEMINI_KEYS];
  return Array.from(new Set(combined));
}

export function getActiveKey() {
  const keys = getAllGeminiKeys();
  if (!keys.length) return '';
  return keys[currentKeyIndex % keys.length];
}

export function rotateToNextKey() {
  const keys = getAllGeminiKeys();
  if (!keys.length) return '';
  currentKeyIndex = (currentKeyIndex + 1) % keys.length;
  return keys[currentKeyIndex];
}

export function getKeyPoolInfo() {
  const keys = getAllGeminiKeys();
  return {
    total: keys.length,
    customCount: getCustomGeminiKeys().length,
    activeIndex: keys.length ? (currentKeyIndex % keys.length) + 1 : 0
  };
}
