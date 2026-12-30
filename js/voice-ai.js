// voice-ai.js — Mobile & Desktop Conversational Voice AI + WhatsApp Order Parser
// Supports:
// 1) Rotating Gemini API keys + multi-model fallback + offline local parser
// 2) Phonetic & Levenshtein fuzzy matching across all 1,762 spice products ("chhari" -> "Achari Masala")
// 3) Self-corrections ("8826083725 ... 25 nahi 24", "2 ki jagah 5 kilo")
// 4) Conversational Intent ("replace" fresh order without stale bleed vs "update" current bill)

import { getActiveKey, rotateToNextKey, getAllGeminiKeys } from './keys.js';

const AUDIO_MODELS = [
  'gemini-3-flash-preview',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite-preview'
];

const TEXT_MODELS = [
  'gemini-3-flash-preview',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite-preview'
];

function cleanMimeType(raw) {
  const base = String(raw || 'audio/webm').split(';')[0].trim().toLowerCase();
  if (!base || !base.startsWith('audio/')) return 'audio/webm';
  return base;
}

const HINGLISH_SYNONYMS = {
  haldi: 'turmeric',
  mirch: 'chilli',
  mirchi: 'chilli',
  lal: 'red',
  kashmiri: 'kashmiri',
  dhaniya: 'coriander',
  jeera: 'cumin',
  jira: 'cumin',
  kali: 'black',
  saunf: 'fennel',
  elaichi: 'cardamom',
  ilaychi: 'cardamom',
  laung: 'cloves',
  dalchini: 'cinnamon',
  hing: 'asafoetida',
  methi: 'fenugreek',
  rai: 'mustard',
  til: 'sesame',
  ajwain: 'carom',
  namak: 'salt',
  sonth: 'ginger',
  amchur: 'dry mango',
  aamchur: 'dry mango',
  imli: 'tamarind',
  tejpatta: 'bay leaf',
  kalonji: 'nigella',
  jaiphal: 'nutmeg',
  javitri: 'mace',
  chakri: 'star anise'
};

const GENERIC_SPICE_WORDS = new Set([
  'masala', 'powder', 'seasoning', 'mix', 'spice', 'spices', 'blend',
  'paste', 'salt', 'sauce', 'dip', 'whole', 'seeds', 'herb', 'herbs',
  'jain', 'no', 'onion', 'garlic', 'special', 'super', 'royal', 'shahi',
  'authentic', 'premium', 'indian', 'flavour', 'flavor'
]);

const CONVERSATIONAL_STOPWORDS = new Set([
  'bhai', 'ek', 'bana', 'banao', 'de', 'do', 'dena', 'kar', 'karo', 'kardo',
  'jisme', 'naam', 'name', 'hoga', 'uska', 'uski', 'usne', 'address', 'hai',
  'hain', 'aur', 'and', 'for', 'ke', 'ka', 'ki', 'ko', 'se', 'mein', 'par',
  'liya', 'liye', 'lene', 'chahiye', 'wala', 'wali', 'jo', 'wo', 'ye', 'yeh',
  'phone', 'mob', 'mobile', 'no', 'number', 'pi', 'proforma', 'invoice', 'bill',
  'order', 'rate', 'price', 'rupay', 'rupees', 'rs', 'kg', 'kilo', 'gm', 'gram',
  'pcs', 'piece', 'box', 'pack', 'shipping', 'freight', 'transport', 'please', 'pls',
  'mujhe', 'na', 'jagah', 'aise', 'nhi', 'nahi', 'mera', 'meri', 'same', 'to', 'ya', 'is', 'isme'
]);

function phoneticNorm(w) {
  return String(w || '')
    .toLowerCase()
    .replace(/ph/g, 'f')
    .replace(/sh/g, 's')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/(.)\1+/g, '$1');
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => {
    const row = new Array(n + 1).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function fuzzyTokenScore(tok, nameWords, nameL, catL) {
  if (nameWords.includes(tok)) return { pts: 44, hit: true };
  if (nameL.includes(tok)) return { pts: 28, hit: true };

  // Phonetic & edit-distance match (e.g. "chhari" -> "achari", "kasmiri" -> "kashmiri")
  if (tok.length >= 4) {
    const tokPh = phoneticNorm(tok);
    let bestSim = 0;
    for (const nw of nameWords) {
      if (nw.length < 4 || GENERIC_SPICE_WORDS.has(nw)) continue;
      if (phoneticNorm(nw) === tokPh) return { pts: 38, hit: true };
      const nwPh = phoneticNorm(nw);
      const maxLen = Math.max(tokPh.length, nwPh.length);
      const dist = levenshtein(tokPh, nwPh);
      const sim = 1 - dist / maxLen;
      if (sim >= 0.72 && dist <= 2 && sim > bestSim) {
        bestSim = sim;
      }
    }
    if (bestSim > 0) return { pts: Math.round(24 + bestSim * 12), hit: true };
  }

  if (catL.includes(tok)) return { pts: 6, hit: false };
  return { pts: 0, hit: false };
}

function expandQueryTokens(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !CONVERSATIONAL_STOPWORDS.has(w));
  const expanded = [];
  const seen = new Set();
  for (const w of words) {
    if (!seen.has(w)) { seen.add(w); expanded.push(w); }
    if (HINGLISH_SYNONYMS[w] && !seen.has(HINGLISH_SYNONYMS[w])) {
      seen.add(HINGLISH_SYNONYMS[w]);
      expanded.push(HINGLISH_SYNONYMS[w]);
    }
  }
  return expanded;
}

export function findMatchingProducts(query, products, limit = 8) {
  const tokens = expandQueryTokens(query);
  if (!tokens.length) return [];
  const qLower = String(query || '').toLowerCase().trim().replace(/\s+/g, ' ');
  const qWords = qLower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);

  const distinctiveTokens = tokens.filter(t => !GENERIC_SPICE_WORDS.has(t));
  const genericTokens = tokens.filter(t => GENERIC_SPICE_WORDS.has(t));

  const scored = [];
  for (const p of products) {
    const nameL = p.name.toLowerCase();
    const nameWords = nameL.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    const catL = (p.category || '').toLowerCase();
    let score = 0;
    let distinctiveHits = 0;

    if (nameL === qLower) score += 500;
    else if (nameL.includes(qLower) && qLower.length >= 4) score += 160;

    for (const tok of distinctiveTokens) {
      const res = fuzzyTokenScore(tok, nameWords, nameL, catL);
      score += res.pts;
      if (res.hit) distinctiveHits++;
    }

    if (distinctiveTokens.length > 0 && distinctiveHits === 0) {
      continue;
    }

    for (const tok of genericTokens) {
      if (nameWords.includes(tok)) score += 5;
      else if (nameL.includes(tok)) score += 2;
      else if (catL.includes(tok)) score += 2;
    }

    if (qWords.includes('masala')) {
      if (catL === 'seasoning' || catL === 'blended spices' || catL === 'spice mix') score += 6;
      if (nameL.includes('mayo') || nameL.includes('dip') || nameL.includes('sauce')) score -= 6;
    }

    if (distinctiveTokens.length > 0) {
      score += Math.round((distinctiveHits / distinctiveTokens.length) * 30);
    }

    if (!tokens.includes('jain') && nameL.startsWith('jain ')) {
      score -= 8;
    }

    if (score > 0) scored.push({ product: p, score });
  }

  scored.sort((a, b) => b.score - a.score || a.product.name.length - b.product.name.length);
  return scored.slice(0, limit).map(s => s.product);
}

function getCompactCatalogListForAudio(products) {
  // Sample evenly across every spice category (~200 distinct base names) to stay compact for fast cloud voice;
  // enrichParsedResult() always matches spokenName across all 1,762 catalog SKUs locally.
  const byCat = new Map();
  for (const p of products) {
    const c = p.category || 'General';
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(p);
  }
  const seen = new Set();
  const sample = [];
  let idx = 0;
  while (sample.length < 200) {
    let added = false;
    for (const list of byCat.values()) {
      if (idx < list.length) {
        const p = list[idx];
        const clean = p.name.replace(' (No Onion No Garlic)', ' (Jain)').trim();
        const key = clean.split('|')[0].split('-')[0].trim().toLowerCase().slice(0, 24);
        if (!seen.has(key)) {
          seen.add(key);
          sample.push(`${p.id}|${clean}`);
          if (sample.length >= 200) break;
        }
        added = true;
      }
    }
    if (!added) break;
    idx++;
  }
  return sample.join('\n');
}

function getRelevantCatalogContext(transcriptOrText, products) {
  const top = findMatchingProducts(transcriptOrText, products, 90);
  if (top.length < 30) {
    const ids = new Set(top.map(p => p.id));
    for (const p of products) {
      if (!ids.has(p.id)) {
        top.push(p);
        if (top.length >= 60) break;
      }
    }
  }
  return top.map(p => `${p.id}|${p.name}|${p.rate}`).join('\n');
}

export function matchCustomerFromList(nameOrPhone, customers) {
  if (!nameOrPhone || !customers?.length) return null;
  const q = String(nameOrPhone).toLowerCase().trim();
  const digits = q.replace(/\D/g, '');
  if (digits.length >= 8) {
    const byPhone = customers.find(c => (c.phone || '').replace(/\D/g, '').includes(digits));
    if (byPhone) return byPhone;
  }
  const exact = customers.find(c => c.name.toLowerCase() === q || (c.company || '').toLowerCase() === q);
  if (exact) return exact;
  return customers.find(c =>
    c.name.toLowerCase().includes(q) || q.includes(c.name.toLowerCase())
  ) || null;
}

// ── AUDIO RECORDER ─────────────────────────────────────────────────────────────
export class VoiceRecorder {
  constructor() {
    this.mediaRecorder = null;
    this.stream = null;
    this.chunks = [];
    this.mimeType = '';
  }

  static getSupportedMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/aac',
      'audio/ogg;codecs=opus'
    ];
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) return c;
    }
    return '';
  }

  async start() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone is unavailable on this browser. Please type the order below.');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (err) {
      const name = err?.name || '';
      const msg = String(err?.message || '');
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /denied|permission/i.test(msg)) {
        const permErr = new Error('Microphone access blocked or busy on a phone call. End active call or allow Microphone in browser Site Settings (🔒 icon).');
        permErr.code = 'MIC_DENIED';
        throw permErr;
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('No microphone detected on this device. Please type the order below.');
      }
      throw new Error('Could not open microphone. If you are on a call, end it first or type below.');
    }
    this.mimeType = VoiceRecorder.getSupportedMimeType();
    this.chunks = [];

    const options = this.mimeType
      ? { mimeType: this.mimeType, audioBitsPerSecond: 24000 }
      : { audioBitsPerSecond: 24000 };
    try {
      this.mediaRecorder = new MediaRecorder(this.stream, options);
    } catch {
      this.mediaRecorder = new MediaRecorder(this.stream, this.mimeType ? { mimeType: this.mimeType } : undefined);
    }
    this.mimeType = this.mediaRecorder.mimeType || this.mimeType || 'audio/webm';

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      this.mediaRecorder.onstart = () => setTimeout(done, 120);
      this.mediaRecorder.onerror = (e) => { if (!settled) { settled = true; reject(e?.error || new Error('Recorder failed')); } };
      try {
        // Record continuous container without 250ms fragmentation; avoids corrupted/clipped leading frames
        this.mediaRecorder.start();
        setTimeout(done, 350);
      } catch (err) {
        if (!settled) { settled = true; reject(err); }
      }
    });
  }

  stop() {
    return new Promise((resolve, reject) => {
      if (!this.mediaRecorder) {
        reject(new Error('Recorder not active'));
        return;
      }
      this.mediaRecorder.onstop = async () => {
        try {
          const blob = new Blob(this.chunks, { type: this.mimeType || 'audio/webm' });
          const cleanMime = cleanMimeType(blob.type || this.mimeType);
          const isSilent = await detectSilentAudioBlob(blob);
          const base64 = await blobToBase64(blob);
          this.cleanup();
          resolve({ base64, mimeType: cleanMime, size: blob.size, isSilent });
        } catch (err) {
          this.cleanup();
          reject(err);
        }
      };
      this.mediaRecorder.onerror = (err) => {
        this.cleanup();
        reject(err);
      };
      // Brief tail buffer so the final spoken digit/word isn't clipped on Stop tap
      setTimeout(() => {
        try {
          if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
            this.mediaRecorder.stop();
          } else {
            this.cleanup();
            reject(new Error('Recorder already stopped'));
          }
        } catch (err) {
          this.cleanup();
          reject(err);
        }
      }, 160);
    });
  }

  cleanup() {
    if (this.stream) {
      this.stream.getTracks().forEach(t => { try { t.stop(); } catch {} });
    }
    this.stream = null;
    this.mediaRecorder = null;
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || '');
      resolve(res.split(',')[1] || '');
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function detectSilentAudioBlob(blob) {
  try {
    if (!blob || blob.size < 250) return true;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    const ctx = new Ctx();
    try {
      const buf = await blob.arrayBuffer();
      const audioBuf = await Promise.race([
        ctx.decodeAudioData(buf),
        new Promise((_, rej) => setTimeout(() => rej(new Error('decode timeout')), 1200))
      ]);
      const data = audioBuf.getChannelData(0);
      let peak = 0;
      const step = Math.max(1, Math.floor(data.length / 4000));
      for (let i = 0; i < data.length; i += step) {
        const v = Math.abs(data[i]);
        if (v > peak) peak = v;
      }
      return peak < 0.005;
    } finally {
      ctx.close().catch(() => {});
    }
  } catch {
    return false;
  }
}

// ── BROWSER LIVE SPEECH RECOGNITION ────────────────────────────────────────────
export function isSpeechRecognitionSupported() {
  return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

export function createSpeechRecognition({ onResult, onError, onEnd, lang = 'en-IN' }) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const rec = new SR();
  rec.lang = lang;
  rec.continuous = true;
  rec.interimResults = true;

  rec.onresult = (event) => {
    let finalText = '';
    let interimText = '';
    for (let i = 0; i < event.results.length; i++) {
      const chunk = event.results[i][0]?.transcript || '';
      if (event.results[i].isFinal) finalText += chunk + ' ';
      else interimText += chunk + ' ';
    }
    if (onResult) onResult({ finalText: finalText.trim(), interimText: interimText.trim(), full: (finalText + interimText).trim() });
  };
  rec.onerror = (e) => { if (onError) onError(e); };
  rec.onend = () => { if (onEnd) onEnd(); };
  return rec;
}

// ── POST-PROCESSING HELPERS FOR SELF-CORRECTION ───────────────────────────────
function resolveSelfCorrectedPhone(rawText, existingPhone = '') {
  const text = String(rawText || '');
  const fullMatches = [...text.matchAll(/(?:\+91[\s-]*)?([6-9]\d{9})\b/g)];
  let phone = fullMatches.length ? fullMatches[fullMatches.length - 1][1] : existingPhone;

  if (phone && phone.length === 10) {
    const tailFix = text.match(/(\d{2,4})\s*(?:nahi|nhi|nai|na|not|ki jagah|instead of)\s*(\d{2,4})/i);
    if (tailFix) {
      const oldTail = tailFix[1];
      const newTail = tailFix[2];
      if (phone.endsWith(oldTail) && oldTail.length === newTail.length) {
        phone = phone.slice(0, -oldTail.length) + newTail;
      }
    }
  }
  return phone;
}

// ── DETERMINISTIC LOCAL FALLBACK PARSER ────────────────────────────────────────
export function parseOrderLocally(rawText, products, customers, currentDoc = null) {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();

  const hasExisting = !!(currentDoc && (currentDoc.billTo?.name || currentDoc.items?.length));
  const looksLikeFollowupOnly = hasExisting && (
    /\b(?:number|phone)\b/i.test(lower) && !/\b(?:kg|kilo|gm|gram|pcs|box|masala|powder|chilli|turmeric|cumin|seasoning)\b/i.test(lower)
  );

  if (looksLikeFollowupOnly) {
    const fixedPhone = resolveSelfCorrectedPhone(text, currentDoc.billTo?.phone || '');
    return {
      source: 'local_fallback',
      intent: 'update',
      transcript: text,
      docType: currentDoc.docType || 'INVOICE',
      customer: { phone: fixedPhone },
      items: []
    };
  }

  const docType = (lower.includes('proforma') || /\bpi\b/.test(lower)) ? 'PI' : 'INVOICE';
  const phone = resolveSelfCorrectedPhone(text, '');

  const shipMatch = lower.match(/(?:shipping|freight|transport|delivery|bhada)\s*(?:charges?|rs\.?|₹)?\s*(\d+(?:\.\d+)?)/);
  const shippingCost = shipMatch ? Number(shipMatch[1]) : 0;

  const poMatch = text.match(/(?:po\s*(?:no|#|number)?[:\s-]*)([a-z0-9/-]{2,20})/i);
  const poNumber = poMatch ? poMatch[1] : '';

  const cleanedInputText = text
    .replace(/\b\d{2,4}\s*(?:nahi|nhi|nai|na|not|ki jagah|instead of)\s*\d{2,4}(?:\s*(?:hai|ho|kar\s*de|karo))?/gi, ' ')
    .replace(/(?:\+91[\s-]*)?[6-9]\d{9}\b/g, ' ');

  const segments = cleanedInputText
    .replace(/\band\b|\baur\b/gi, ',')
    .split(/[,\n;—]+/)
    .map(s => s.trim())
    .filter(Boolean);

  let customerName = '';
  let addressHint = '';
  const items = [];

  for (const seg of segments) {
    const segL = seg.toLowerCase();
    if (/^(?:shipping|freight|transport|bhada|phone|mob|mobile|pi|invoice|kar\s*de)/.test(segL) && !/\d+\s*(?:kg|kilo|g|gm|pcs|box)/.test(segL)) {
      continue;
    }

    const qtyMatch = segL.match(/(\d+(?:\.\d+)?)\s*(kg|kilo|g|gm|gram|pcs|pc|piece|box|pack|pkt|jar|bag)\b/);
    const rateMatch = segL.match(/(?:@|rate|price|rs\.?|₹)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(?:ke rate|ka rate|per kg|rs\/kg|rupay|rs)/);

    if (qtyMatch || rateMatch) {
      const qty = qtyMatch ? Number(qtyMatch[1]) : 1;
      const unitRaw = qtyMatch ? qtyMatch[2] : 'kg';
      const unit = unitRaw.startsWith('k') ? 'kg' : unitRaw.startsWith('g') ? 'gm' : unitRaw;
      const explicitRate = rateMatch ? Number(rateMatch[1] || rateMatch[2]) : null;

      const cleanProdQuery = seg
        .replace(/(\d+(?:\.\d+)?)\s*(kg|kilo|g|gm|gram|pcs|pc|piece|box|pack|pkt|jar|bag)\b/gi, ' ')
        .replace(/(?:@|rate|price|rs\.?|₹)\s*\d+(?:\.\d+)?/gi, ' ')
        .replace(/\d+(?:\.\d+)?\s*(?:ke rate|ka rate|per kg|rs\/kg|rupay|rs)/gi, ' ')
        .replace(/(?:ek|bhai|please|banao|bana do|bhej do|chahiye|dena|for|ke liye|pi|proforma|invoice)/gi, ' ')
        .trim();

      const matches = findMatchingProducts(cleanProdQuery, products, 8);
      if (matches.length > 0) {
        const best = matches[0];
        items.push({
          action: 'set',
          productId: best.id,
          title: best.name,
          qty,
          unit,
          rate: explicitRate !== null ? explicitRate : best.rate,
          explicitRateProvided: explicitRate !== null,
          ambiguous: matches.length > 1 && matches[0].name.toLowerCase() !== cleanProdQuery.toLowerCase(),
          candidates: matches
        });
      } else if (cleanProdQuery.length >= 2) {
        items.push({
          action: 'set',
          productId: null,
          title: cleanProdQuery,
          qty,
          unit,
          rate: explicitRate !== null ? explicitRate : 0,
          explicitRateProvided: explicitRate !== null,
          ambiguous: true,
          candidates: []
        });
      }
    } else if (!customerName && seg.length >= 2) {
      const cleanedCust = seg
        .replace(/(?:\+91[\s-]*)?[6-9]\d{9}/g, '')
        .replace(/(?:phone|mob|mobile|no|pi|proforma|invoice|ke liye|for|bana do|banao)/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanedCust) customerName = cleanedCust;
    } else if (customerName && !addressHint && !/^(?:pi|invoice)/.test(segL)) {
      const cleanedAddr = seg.replace(/(?:\+91[\s-]*)?[6-9]\d{9}/g, '').trim();
      if (cleanedAddr && cleanedAddr.length >= 2) addressHint = cleanedAddr;
    }
  }

  const matchedCustomer = matchCustomerFromList(customerName || phone, customers);

  return {
    source: 'local_fallback',
    intent: 'replace',
    transcript: text,
    docType,
    poNumber,
    shippingCost,
    note: '',
    customer: matchedCustomer
      ? { ...matchedCustomer, matchedExisting: true }
      : {
          name: customerName || '',
          phone,
          cityStatePin: addressHint,
          matchedExisting: false
        },
    items
  };
}

async function callGeminiServerProxy({ models, parts, useJsonMime = true, timeoutMs = 22000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch('/api/gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ models, parts, useJsonMime })
    });
  } finally {
    clearTimeout(timer);
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `Server proxy (${resp.status})`);
    err.status = resp.status;
    err.code = data.code;
    throw err;
  }

  const raw = data.text || '';
  if (!raw) throw new Error('Empty response from AI');
  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
}

export async function checkCloudAiAvailability() {
  const host = typeof location !== 'undefined' ? location.hostname : '';
  if (!host || host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.')) {
    return { configured: false, count: 0 };
  }
  try {
    const resp = await fetch('/api/gemini?ping=1');
    if (!resp.ok) return { configured: false, count: 0 };
    const data = await resp.json().catch(() => ({}));
    return { configured: !!data.configured, count: Number(data.count) || 0 };
  } catch {
    return { configured: false, count: 0 };
  }
}

// ── GEMINI ROTATING MULTI-KEY / MULTI-MODEL PARSER ────────────────────────────
async function callGeminiEndpoint({ model, apiKey, parts, useJsonMime = true, timeoutMs = 15000 }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig = { temperature: 0.1 };
  if (useJsonMime && !model.startsWith('gemma')) {
    generationConfig.responseMimeType = 'application/json';
  }
  if (model.startsWith('gemini-2.5')) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  } else if (model.startsWith('gemini-3')) {
    generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig
      })
    });
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    const err = new Error(`AI API (${resp.status}): ${errText.slice(0, 180)}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!raw) throw new Error('Empty response from AI');

  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  return JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
}

function summarizeCurrentDoc(currentDoc) {
  if (!currentDoc) return '(empty new form)';
  const hasCust = !!(currentDoc.billTo?.name || currentDoc.billTo?.phone);
  const hasItems = !!(currentDoc.items && currentDoc.items.length);
  if (!hasCust && !hasItems) return '(empty new form)';
  return JSON.stringify({
    docType: currentDoc.docType,
    customer: {
      name: currentDoc.billTo?.name || '',
      phone: currentDoc.billTo?.phone || '',
      addressLine1: currentDoc.billTo?.addressLine1 || '',
      cityStatePin: currentDoc.billTo?.cityStatePin || ''
    },
    shippingCost: currentDoc.shippingCost || 0,
    items: (currentDoc.items || []).map(i => ({ title: i.title, qty: i.qty, unit: i.unit, rate: i.rate }))
  });
}

export async function parseOrderWithAI({ audioBase64 = null, audioMime = 'audio/webm', transcriptText = '', backupTranscript = '', products = [], customers = [], currentDoc = null }) {
  const effectiveText = String(transcriptText || '').trim();
  const catalogContext = audioBase64
    ? getCompactCatalogListForAudio(products)
    : getRelevantCatalogContext(effectiveText, products);

  const customerContext = customers.slice(0, 50).map(c => `${c.id}|${c.name}|${c.phone || ''}|${c.cityStatePin || ''}`).join('\n');
  const currentSummary = summarizeCurrentDoc(currentDoc);

  const instructionPrompt = `You are an intelligent Hinglish/Hindi/English Billing Assistant for "365 Spicery / L. V. Spices" (Indian Spice Wholesaler).

CURRENT SCREEN FORM STATE:
${currentSummary}

EXISTING SAVED CUSTOMERS (id|name|phone|city):
${customerContext || '(none saved yet)'}

365 SPICERY PRODUCT CATALOG (${audioBase64 ? 'id|name' : 'id|name|defaultRate'}):
${catalogContext}

CRITICAL UNDERSTANDING RULES (NEVER INVENT DATA):
0. **SILENCE / NO SPEECH CHECK (STRICT):** If the audio has only silence, static, background noise, or no clearly spoken order words, you MUST return \`{"noSpeech": true, "transcript": "", "items": [], "customer": {"name": "", "phone": ""}}\`. NEVER invent, hallucinate, or borrow any placeholder customer name, phone number, or item!
1. **CAPTURE FROM START:** Listen from the VERY FIRST millisecond of the audio (users often say the doc type, party name, or first item right at the beginning). Include every spoken word verbatim in \`transcript\`.
2. **INTENT ("replace" vs "update"):**
   - Use \`"intent": "replace"\` when the user describes a NEW customer/order (old fields from CURRENT SCREEN FORM STATE must NOT carry over!).
   - Use \`"intent": "update"\` ONLY when the user explicitly edits/adds to the CURRENT SCREEN FORM STATE (e.g. changing existing phone digits, changing qty of an item already on screen, adding shipping, or switching PI/Invoice).
3. **SELF-CORRECTIONS MID-SENTENCE (MANDATORY):**
   - Users often correct themselves mid-sentence or in follow-up:
     - Phone correction: e.g. "<8_DIGITS>25 nahi 24 hai" -> replace last two digits so ONLY the corrected 10-digit phone is output.
     - Quantity/Item/Rate correction: "X nahi Y" / "A ki jagah B kar de" -> discard the earlier crossed-out value and return ONLY the final intended item/qty/rate.
4. **INDIAN PHONETIC SPICE MATCHING:**
   - Convert Hindi spice words to standard English names and output clean \`spokenName\` as heard in the audio (e.g. convert Hindi spice terms cleanly). Only set \`matchedProductId\` if clearly present in the sample list above; otherwise set \`"matchedProductId": ""\` so the full 1,762-item catalog matcher resolves it accurately.
5. **DOCUMENT TYPE:**
   - "PI", "proforma", "quotation", or "estimate" -> \`"PI"\`. Updating an existing PI without asking to change type -> keep \`"PI"\`. Otherwise \`"INVOICE"\`.
   - When \`"intent": "replace"\`, set unmentioned fields to empty/0 (\`shippingCost: 0\`, \`phone: ""\`, etc.).

OUTPUT STRICT VALID JSON ONLY (no markdown):
{
  "noSpeech": false,
  "intent": "replace" or "update",
  "transcript": "clean verbatim transcript of what user actually said (empty string if silent)",
  "docType": "PI" or "INVOICE",
  "poNumber": "",
  "shippingCost": null,
  "orderDiscount": null,
  "note": "",
  "customer": {
    "matchedId": "",
    "name": "",
    "company": "",
    "phone": "",
    "addressLine1": "",
    "cityStatePin": "",
    "gstin": ""
  },
  "items": [
    {
      "action": "set" or "add" or "remove",
      "matchedProductId": "best catalog product id or empty string",
      "spokenName": "clean product name (use catalog name if matched)",
      "qty": 1,
      "unit": "kg",
      "spokenRate": null
    }
  ]
}`;

  const parts = [{ text: instructionPrompt }];
  if (audioBase64) {
    parts.push({ inline_data: { mime_type: cleanMimeType(audioMime), data: audioBase64 } });
  } else {
    parts.push({ text: `USER ORDER INPUT:\n${effectiveText}` });
  }

  const modelsToTry = audioBase64 ? AUDIO_MODELS : TEXT_MODELS;
  const allLocalKeys = getAllGeminiKeys();
  const maxKeysPerModel = Math.min(3, allLocalKeys.length);
  let lastError = null;
  let proxyMissingKeys = false;

  // 1) Try user's local browser keys (from Settings) if present
  if (allLocalKeys.length > 0) {
    for (const model of modelsToTry) {
      for (let k = 0; k < maxKeysPerModel; k++) {
        const apiKey = getActiveKey();
        if (!apiKey) break;
        try {
          const parsed = await callGeminiEndpoint({ model, apiKey, parts, useJsonMime: true, timeoutMs: 8500 });
          rotateToNextKey();
          return enrichParsedResult(parsed, products, customers, 'ai', currentDoc);
        } catch (err) {
          if (err?.code === 'NO_SPEECH') throw err;
          lastError = err;
          rotateToNextKey();
          if (err.status === 404 || err.status === 400) break;
        }
      }
    }
  }

  // 2) Call Vercel /api/gemini fast multi-model + multi-key proxy (one fast hop!)
  try {
    const parsed = await callGeminiServerProxy({ models: modelsToTry, parts, useJsonMime: true });
    return enrichParsedResult(parsed, products, customers, 'ai', currentDoc);
  } catch (err) {
    if (err?.code === 'NO_SPEECH') throw err;
    lastError = err;
    if (err.status === 404 || err.status === 405 || err.code === 'NO_SERVER_KEYS') {
      proxyMissingKeys = true;
    }
  }

  // 3) Seamless text / local fallback (also rescues audio clicks via silent live SpeechRecognition transcript!)
  const rescueText = effectiveText || String(backupTranscript || '').trim();
  if (rescueText.length >= 3) {
    // If audio failed but silent speech transcript succeeded, try Text AI once before deterministic local parser
    if (audioBase64 && !proxyMissingKeys) {
      try {
        const textParts = [{ text: instructionPrompt.replace('id|name', 'id|name|defaultRate') }, { text: `USER ORDER INPUT:\n${rescueText}` }];
        const parsed = await callGeminiServerProxy({ models: TEXT_MODELS, parts: textParts, useJsonMime: true });
        return enrichParsedResult(parsed, products, customers, 'ai', currentDoc);
      } catch {}
    }
    const localRes = parseOrderLocally(rescueText, products, customers, currentDoc);
    return localRes;
  }

  if (!allLocalKeys.length && proxyMissingKeys) {
    const err = new Error('No Gemini API key set. Settings -> Gemini API Keys me key paste karo.');
    err.code = 'NO_AI_KEY';
    throw err;
  }

  const st = lastError?.status;
  const msg = String(lastError?.message || '');
  if (st === 413) {
    throw new Error('Recording too large — please keep voice order under 25 seconds.');
  }
  if (lastError?.name === 'AbortError' || st === 504 || /timeout|aborted/i.test(msg)) {
    throw new Error('Voice request timed out on slow connection — please retry or speak in 2 shorter clips.');
  }
  if (st === 429 || st === 503) {
    throw new Error('Voice service temporarily busy — please tap Speak order again in a second.');
  }
  if (/failed to fetch|network/i.test(msg)) {
    throw new Error('Network error — check internet connection and retry.');
  }
  throw new Error('Could not process voice clip — please try again closer to mic.');
}

function enrichParsedResult(parsed, products, customers, sourceTag, currentDoc = null) {
  if (parsed?.noSpeech === true || (!String(parsed?.transcript || '').trim() && !parsed?.items?.length && !parsed?.customer?.name && !parsed?.customer?.phone)) {
    const err = new Error('No clear voice heard (if on a phone call, end call first, or speak closer to mic).');
    err.code = 'NO_SPEECH';
    throw err;
  }
  const prodById = new Map(products.map(p => [p.id, p]));
  const custById = new Map(customers.map(c => [c.id, c]));

  const intent = String(parsed.intent || '').toLowerCase() === 'update' ? 'update' : 'replace';
  let matchedCust = parsed.customer?.matchedId ? custById.get(parsed.customer.matchedId) : null;
  if (!matchedCust && (parsed.customer?.name || parsed.customer?.phone)) {
    matchedCust = matchCustomerFromList(parsed.customer.name || parsed.customer.phone, customers);
  }

  const existingPhone = intent === 'update' ? (currentDoc?.billTo?.phone || '') : '';
  const aiPhone = parsed.customer?.phone || '';
  const correctedPhone = resolveSelfCorrectedPhone(parsed.transcript || '', aiPhone || existingPhone) || aiPhone;

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const enrichedItems = rawItems.map(it => {
    const spoken = String(it.spokenName || '').trim();
    const candidates = findMatchingProducts(spoken, products, 8);
    let prod = null;

    if (it.matchedProductId) {
      const idProd = prodById.get(it.matchedProductId);
      if (idProd && (!spoken || candidates.some(c => c.id === idProd.id))) {
        prod = idProd;
      }
    }
    if (!prod && candidates.length > 0) {
      prod = candidates[0];
    }

    const hasExplicitRate = it.spokenRate !== null && it.spokenRate !== undefined && it.spokenRate !== '' && !isNaN(Number(it.spokenRate));
    const exactNameMatch = prod && prod.name.toLowerCase().trim() === spoken.toLowerCase();
    const clearSingleMatch = prod && candidates.length === 1;

    return {
      action: it.action || 'set',
      productId: prod ? prod.id : null,
      title: prod ? prod.name : (spoken || 'Custom Item'),
      qty: Math.max(0.01, Number(it.qty) || 1),
      unit: it.unit || prod?.unit || 'kg',
      rate: hasExplicitRate ? Number(it.spokenRate) : (prod ? prod.rate : 0),
      explicitRateProvided: hasExplicitRate,
      ambiguous: !prod || (!exactNameMatch && !clearSingleMatch && candidates.length > 1),
      candidates: candidates.length ? candidates : (prod ? [prod] : [])
    };
  });

  const rawDocType = String(parsed.docType || '').trim().toUpperCase();
  const normalizedDocType = (rawDocType === 'PI' || rawDocType.includes('PROFORMA'))
    ? 'PI'
    : (intent === 'update' && !rawDocType ? (currentDoc?.docType || 'INVOICE') : 'INVOICE');

  const rawName = parsed.customer?.name || '';
  const rawComp = parsed.customer?.company || '';

  return {
    source: sourceTag,
    intent,
    transcript: parsed.transcript || '',
    docType: normalizedDocType,
    poNumber: parsed.poNumber ?? null,
    shippingCost: (parsed.shippingCost === null || parsed.shippingCost === undefined) ? null : Number(parsed.shippingCost),
    orderDiscount: (parsed.orderDiscount === null || parsed.orderDiscount === undefined) ? null : Number(parsed.orderDiscount),
    note: parsed.note ?? null,
    customer: matchedCust
      ? {
          ...matchedCust,
          phone: correctedPhone || matchedCust.phone,
          cityStatePin: parsed.customer?.cityStatePin || matchedCust.cityStatePin,
          matchedExisting: true
        }
      : {
          name: rawName,
          company: (rawComp && rawComp.toLowerCase() !== rawName.toLowerCase()) ? rawComp : '',
          phone: correctedPhone,
          addressLine1: parsed.customer?.addressLine1 || '',
          cityStatePin: parsed.customer?.cityStatePin || '',
          gstin: parsed.customer?.gstin || '',
          matchedExisting: false
        },
    items: enrichedItems
  };
}
