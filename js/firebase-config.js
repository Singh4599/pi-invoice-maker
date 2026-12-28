// firebase-config.js — Drop-in Firebase Firestore Sync Adapter
// Works in Local/Offline mode until a Firebase project config is saved in Settings
// or hardcoded below. Zero rewrite needed when connecting Firebase later!

import { initializeApp, getApps, deleteApp } from "https://www.gstatic.com/firebasejs/10.14.0/firebase-app.js";
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  getDocs,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/10.14.0/firebase-firestore.js";

const FIREBASE_CFG_STORAGE = 'lv_pi_firebase_config_v1';

// Optional: paste your Firebase config object here later, OR configure it in App Settings UI
const HARDCODED_FIREBASE_CONFIG = null;

export const COLLECTIONS = {
  RECORDS: 'pi_invoice_records',
  CUSTOMERS: 'pi_invoice_customers',
  PRODUCTS: 'pi_invoice_products',
  PARTY_RATES: 'pi_invoice_party_rates',
  SETTINGS: 'pi_invoice_settings'
};

let db = null;
let connected = false;
let statusListener = null;

export function onCloudStatusChange(cb) {
  statusListener = cb;
  cb(connected, getActiveFirebaseConfig()?.projectId || null);
}

function notifyStatus(isConn, projectId = null) {
  connected = isConn;
  if (statusListener) statusListener(isConn, projectId);
}

export function getActiveFirebaseConfig() {
  if (HARDCODED_FIREBASE_CONFIG && HARDCODED_FIREBASE_CONFIG.projectId) {
    return HARDCODED_FIREBASE_CONFIG;
  }
  try {
    const raw = localStorage.getItem(FIREBASE_CFG_STORAGE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.apiKey && parsed.projectId) return parsed;
  } catch {}
  return null;
}

export function saveFirebaseConfigToStorage(cfgObj) {
  if (!cfgObj || !cfgObj.apiKey || !cfgObj.projectId) {
    localStorage.removeItem(FIREBASE_CFG_STORAGE);
    return null;
  }
  localStorage.setItem(FIREBASE_CFG_STORAGE, JSON.stringify(cfgObj));
  return cfgObj;
}

export async function initCloudDb() {
  const cfg = getActiveFirebaseConfig();
  if (!cfg) {
    db = null;
    notifyStatus(false, null);
    return null;
  }
  try {
    const existing = getApps().find(a => a.name === 'pi-invoice-studio');
    if (existing) {
      await deleteApp(existing).catch(() => {});
    }
    const app = initializeApp(cfg, 'pi-invoice-studio');
    db = getFirestore(app);
    // Verify connection with a lightweight read
    await getDocs(collection(db, COLLECTIONS.SETTINGS));
    notifyStatus(true, cfg.projectId);
    return db;
  } catch (err) {
    console.warn('[PI Cloud] Firebase connection pending or blocked:', err?.message || err);
    db = null;
    notifyStatus(false, cfg.projectId);
    return null;
  }
}

export function isCloudReady() {
  return !!db && connected;
}

function stripUndefined(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripUndefined);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

export async function cloudUpsert(colName, id, data) {
  if (!db) return false;
  try {
    await setDoc(doc(db, colName, String(id)), stripUndefined({ ...data, _updatedAt: Date.now() }), { merge: true });
    notifyStatus(true, getActiveFirebaseConfig()?.projectId || null);
    return true;
  } catch (err) {
    console.warn(`[PI Cloud] cloudUpsert(${colName}/${id}) error:`, err?.message || err);
    notifyStatus(false, getActiveFirebaseConfig()?.projectId || null);
    return false;
  }
}

export async function cloudDelete(colName, id) {
  if (!db) return false;
  try {
    await deleteDoc(doc(db, colName, String(id)));
    return true;
  } catch (err) {
    console.warn(`[PI Cloud] cloudDelete(${colName}/${id}) error:`, err?.message || err);
    return false;
  }
}

export async function cloudFetchAll(colName) {
  if (!db) return null;
  try {
    const snap = await getDocs(collection(db, colName));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn(`[PI Cloud] cloudFetchAll(${colName}) error:`, err?.message || err);
    return null;
  }
}

export function cloudSubscribe(colName, onData) {
  if (!db) return () => {};
  try {
    return onSnapshot(collection(db, colName), snap => {
      const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      notifyStatus(true, getActiveFirebaseConfig()?.projectId || null);
      onData(rows);
    }, err => {
      console.warn(`[PI Cloud] subscribe(${colName}) error:`, err?.message || err);
      notifyStatus(false, getActiveFirebaseConfig()?.projectId || null);
    });
  } catch {
    return () => {};
  }
}
