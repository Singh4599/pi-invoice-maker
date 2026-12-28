// storage.js — Persistent Local + Cloud-Ready Data Store
// Handles Company Profile, 1,762 Products, Customers, Custom Party Rates & PI/Invoice Records

import { DEFAULT_PRODUCTS_CATALOG } from './products-catalog.js';
import {
  COLLECTIONS,
  initCloudDb,
  isCloudReady,
  cloudUpsert,
  cloudFetchAll,
  cloudSubscribe
} from './firebase-config.js';

const KEYS = {
  SETTINGS: 'lv_pi_settings_v1',
  CUSTOMERS: 'lv_pi_customers_v1',
  CUSTOM_PRODUCTS: 'lv_pi_custom_products_v1',
  PARTY_RATES: 'lv_pi_party_rates_v1',
  RECORDS: 'lv_pi_records_v1',
  COUNTERS: 'lv_pi_counters_v1'
};

export const DEFAULT_COMPANY = {
  shopName: '365 Spicery',
  legalName: 'L. V. SPICES',
  addressLine1: '11, Marine House, 93, Dr. Maheshwari Road',
  addressLine2: 'Near Sandhurst Road Station',
  cityStatePin: '400009 Mumbai MH',
  country: 'India',
  phone: '7575 99 6155',
  email: '365@365spicery.com',
  gstin: '',
  piPrefix: 'PI-',
  invPrefix: '#',
  bankName: 'HDFC Bank',
  bankAccountName: 'L. V. SPICES',
  bankAccountNo: '',
  bankIfsc: '',
  upiId: '',
  piTerms: '1. Goods once sold will not be taken back.\n2. Proforma Invoice valid for 7 days from issue date.\n3. Dispatch within 2-3 working days after advance confirmation.',
  invFooterNote: 'If you have any questions, please send an email to 365@365spicery.com'
};

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    console.error('Storage quota error:', e);
    return false;
  }
}

// ── SETTINGS ───────────────────────────────────────────────────────────────────
export function getCompanySettings() {
  return { ...DEFAULT_COMPANY, ...readJson(KEYS.SETTINGS, {}) };
}

export async function saveCompanySettings(settings) {
  const merged = { ...DEFAULT_COMPANY, ...settings, updatedAt: Date.now() };
  writeJson(KEYS.SETTINGS, merged);
  if (isCloudReady()) await cloudUpsert(COLLECTIONS.SETTINGS, 'company_profile', merged);
  return merged;
}

// ── PRODUCTS (Merged Base Catalog + User Overrides/Additions) ──────────────────
let _cachedMergedProducts = null;

export function getCustomProductsMap() {
  return readJson(KEYS.CUSTOM_PRODUCTS, {});
}

export function getAllProducts(forceRefresh = false) {
  if (_cachedMergedProducts && !forceRefresh) return _cachedMergedProducts;
  const overrides = getCustomProductsMap();
  const map = new Map();

  for (const p of DEFAULT_PRODUCTS_CATALOG) {
    map.set(p.id, overrides[p.id] ? { ...p, ...overrides[p.id] } : p);
  }
  for (const [id, prod] of Object.entries(overrides)) {
    if (!map.has(id) && !prod._deleted) {
      map.set(id, prod);
    }
  }
  _cachedMergedProducts = Array.from(map.values()).filter(p => !p._deleted);
  return _cachedMergedProducts;
}

export async function saveProduct(product) {
  const overrides = getCustomProductsMap();
  const id = product.id || `cust_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const clean = {
    id,
    name: String(product.name || '').trim(),
    category: String(product.category || 'Custom').trim(),
    unit: String(product.unit || 'kg').trim(),
    rate: Number(product.rate) || 0,
    gst: Number(product.gst ?? 5),
    hsn: String(product.hsn || '0910').trim(),
    updatedAt: Date.now()
  };
  overrides[id] = clean;
  writeJson(KEYS.CUSTOM_PRODUCTS, overrides);
  _cachedMergedProducts = null;
  if (isCloudReady()) await cloudUpsert(COLLECTIONS.PRODUCTS, id, clean);
  return clean;
}

export async function bulkImportProducts(items) {
  const overrides = getCustomProductsMap();
  const existingByName = new Map(getAllProducts(true).map(p => [p.name.trim().toUpperCase(), p]));
  let added = 0;
  let updated = 0;

  for (const row of items) {
    const name = String(row.name || '').trim();
    if (!name) continue;
    const match = existingByName.get(name.toUpperCase());
    const id = match ? match.id : `imp_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const prod = {
      id,
      name,
      category: String(row.category || match?.category || 'Imported').trim(),
      unit: String(row.unit || match?.unit || 'kg').trim(),
      rate: Number(row.rate) >= 0 ? Number(row.rate) : (match?.rate || 0),
      gst: Number(row.gst ?? match?.gst ?? 5),
      hsn: String(row.hsn || match?.hsn || '0910').trim(),
      updatedAt: Date.now()
    };
    overrides[id] = prod;
    existingByName.set(name.toUpperCase(), prod);
    if (match) updated++;
    else added++;
  }
  writeJson(KEYS.CUSTOM_PRODUCTS, overrides);
  _cachedMergedProducts = null;
  return { added, updated };
}

// ── CUSTOMERS ──────────────────────────────────────────────────────────────────
export function getAllCustomers() {
  const list = readJson(KEYS.CUSTOMERS, []);
  return Array.isArray(list) ? list.filter(c => !c._deleted) : [];
}

export async function saveCustomer(cust) {
  const list = getAllCustomers();
  const nameClean = String(cust.name || '').trim();
  if (!nameClean) throw new Error('Customer name is required');

  // Match by ID or exact name+phone if creating seamlessly during billing
  let existingIdx = cust.id ? list.findIndex(c => c.id === cust.id) : -1;
  if (existingIdx === -1 && !cust.id) {
    existingIdx = list.findIndex(c => c.name.trim().toUpperCase() === nameClean.toUpperCase());
  }

  const id = existingIdx >= 0
    ? list[existingIdx].id
    : `cust_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const record = {
    id,
    name: nameClean,
    company: String(cust.company || '').trim(),
    phone: String(cust.phone || '').trim(),
    email: String(cust.email || '').trim(),
    gstin: String(cust.gstin || '').trim().toUpperCase(),
    addressLine1: String(cust.addressLine1 || '').trim(),
    addressLine2: String(cust.addressLine2 || '').trim(),
    cityStatePin: String(cust.cityStatePin || '').trim(),
    country: String(cust.country || 'India').trim(),
    updatedAt: Date.now()
  };

  if (existingIdx >= 0) list[existingIdx] = { ...list[existingIdx], ...record };
  else list.unshift(record);

  writeJson(KEYS.CUSTOMERS, list);
  if (isCloudReady()) await cloudUpsert(COLLECTIONS.CUSTOMERS, id, record);
  return record;
}

// ── PARTY-SPECIFIC CUSTOM PRODUCT RATES (₹500 vs ₹480 memory) ─────────────────
export function getPartyRatesMap() {
  return readJson(KEYS.PARTY_RATES, {});
}

export function getCustomRateForCustomerProduct(customerId, productId) {
  if (!customerId || !productId) return null;
  const all = getPartyRatesMap();
  const val = all[customerId]?.[productId];
  return (val && typeof val.rate === 'number') ? val : null;
}

export function getRatesForCustomer(customerId) {
  const all = getPartyRatesMap();
  return all[customerId] || {};
}

export async function setCustomRateForCustomerProduct(customerId, productId, productName, rate, defaultRate) {
  if (!customerId || !productId) return false;
  const all = getPartyRatesMap();
  if (!all[customerId]) all[customerId] = {};
  const entry = {
    customerId,
    productId,
    productName,
    rate: Number(rate),
    defaultRate: Number(defaultRate) || 0,
    updatedAt: Date.now()
  };
  all[customerId][productId] = entry;
  writeJson(KEYS.PARTY_RATES, all);
  if (isCloudReady()) {
    await cloudUpsert(COLLECTIONS.PARTY_RATES, `${customerId}__${productId}`, entry);
  }
  return entry;
}

export async function removeCustomRateForCustomerProduct(customerId, productId) {
  const all = getPartyRatesMap();
  if (all[customerId] && all[customerId][productId]) {
    delete all[customerId][productId];
    writeJson(KEYS.PARTY_RATES, all);
  }
}

// ── DOCUMENT COUNTERS & SAVED RECORDS (PI + INVOICE) ───────────────────────────
export function getCounters() {
  return { piNext: 1001, invNext: 10001, ...readJson(KEYS.COUNTERS, {}) };
}

export function peekNextDocNumber(docType) {
  const cfg = getCompanySettings();
  const c = getCounters();
  if (docType === 'PI') return `${cfg.piPrefix || 'PI-'}${c.piNext}`;
  return `${cfg.invPrefix || '#'}${c.invNext}`;
}

function advanceCounter(docType) {
  const c = getCounters();
  if (docType === 'PI') c.piNext = (Number(c.piNext) || 1001) + 1;
  else c.invNext = (Number(c.invNext) || 10001) + 1;
  writeJson(KEYS.COUNTERS, c);
}

export function getAllRecords() {
  const list = readJson(KEYS.RECORDS, []);
  return Array.isArray(list) ? list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) : [];
}

export async function saveDocumentRecord(docData) {
  const records = getAllRecords();
  const isNew = !docData.id || !records.some(r => r.id === docData.id);
  const id = docData.id || `${docData.docType === 'PI' ? 'pi' : 'inv'}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const saved = {
    ...docData,
    id,
    status: docData.status || 'Active',
    createdAt: docData.createdAt || Date.now(),
    updatedAt: Date.now()
  };

  const idx = records.findIndex(r => r.id === id);
  if (idx >= 0) records[idx] = saved;
  else {
    records.unshift(saved);
    // Advance counter only when using the auto-generated next number
    if (isNew && docData.docNumber === peekNextDocNumber(docData.docType)) {
      advanceCounter(docData.docType);
    }
  }

  writeJson(KEYS.RECORDS, records);
  if (isCloudReady()) await cloudUpsert(COLLECTIONS.RECORDS, id, saved);
  return saved;
}

export async function voidDocumentRecord(id, reason = 'Cancelled by admin') {
  const records = getAllRecords();
  const idx = records.findIndex(r => r.id === id);
  if (idx === -1) return null;
  records[idx] = {
    ...records[idx],
    status: 'Void',
    voidReason: reason,
    voidedAt: Date.now(),
    updatedAt: Date.now()
  };
  writeJson(KEYS.RECORDS, records);
  if (isCloudReady()) await cloudUpsert(COLLECTIONS.RECORDS, id, records[idx]);
  return records[idx];
}

// ── FULL BACKUP EXPORT / RESTORE ───────────────────────────────────────────────
export function exportFullBackupJson() {
  return JSON.stringify({
    app: '365-spicery-pi-invoice-studio',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: getCompanySettings(),
    customers: getAllCustomers(),
    customProducts: getCustomProductsMap(),
    partyRates: getPartyRatesMap(),
    records: getAllRecords(),
    counters: getCounters()
  }, null, 2);
}

export function restoreFullBackupJson(jsonText) {
  const data = JSON.parse(jsonText);
  if (!data || data.app !== '365-spicery-pi-invoice-studio') {
    throw new Error('Invalid backup file format.');
  }
  if (data.settings) writeJson(KEYS.SETTINGS, data.settings);
  if (Array.isArray(data.customers)) writeJson(KEYS.CUSTOMERS, data.customers);
  if (data.customProducts) writeJson(KEYS.CUSTOM_PRODUCTS, data.customProducts);
  if (data.partyRates) writeJson(KEYS.PARTY_RATES, data.partyRates);
  if (Array.isArray(data.records)) writeJson(KEYS.RECORDS, data.records);
  if (data.counters) writeJson(KEYS.COUNTERS, data.counters);
  _cachedMergedProducts = null;
  return true;
}

// ── CLOUD SYNC BOOTSTRAP ───────────────────────────────────────────────────────
export async function syncWithCloud(onSyncUpdate) {
  const db = await initCloudDb();
  if (!db) return false;

  // Initial merge from cloud
  const [cRecs, cCusts, cProds, cRates, cSettings] = await Promise.all([
    cloudFetchAll(COLLECTIONS.RECORDS),
    cloudFetchAll(COLLECTIONS.CUSTOMERS),
    cloudFetchAll(COLLECTIONS.PRODUCTS),
    cloudFetchAll(COLLECTIONS.PARTY_RATES),
    cloudFetchAll(COLLECTIONS.SETTINGS)
  ]);

  if (Array.isArray(cRecs) && cRecs.length) {
    const localMap = new Map(getAllRecords().map(r => [r.id, r]));
    cRecs.forEach(r => {
      const loc = localMap.get(r.id);
      if (!loc || (r.updatedAt || 0) >= (loc.updatedAt || 0)) localMap.set(r.id, r);
    });
    writeJson(KEYS.RECORDS, Array.from(localMap.values()));
  }
  if (Array.isArray(cCusts) && cCusts.length) {
    const localMap = new Map(getAllCustomers().map(c => [c.id, c]));
    cCusts.forEach(c => localMap.set(c.id, c));
    writeJson(KEYS.CUSTOMERS, Array.from(localMap.values()));
  }
  if (Array.isArray(cProds) && cProds.length) {
    const overrides = getCustomProductsMap();
    cProds.forEach(p => { overrides[p.id] = p; });
    writeJson(KEYS.CUSTOM_PRODUCTS, overrides);
    _cachedMergedProducts = null;
  }
  if (Array.isArray(cRates) && cRates.length) {
    const allRates = getPartyRatesMap();
    cRates.forEach(r => {
      if (r.customerId && r.productId) {
        if (!allRates[r.customerId]) allRates[r.customerId] = {};
        allRates[r.customerId][r.productId] = r;
      }
    });
    writeJson(KEYS.PARTY_RATES, allRates);
  }
  if (Array.isArray(cSettings)) {
    const prof = cSettings.find(s => s.id === 'company_profile');
    if (prof) writeJson(KEYS.SETTINGS, { ...getCompanySettings(), ...prof });
  }

  // Real-time listeners for live cross-device sync
  cloudSubscribe(COLLECTIONS.RECORDS, rows => {
    const localMap = new Map(getAllRecords().map(r => [r.id, r]));
    rows.forEach(r => {
      const loc = localMap.get(r.id);
      if (!loc || (r.updatedAt || 0) >= (loc.updatedAt || 0)) localMap.set(r.id, r);
    });
    writeJson(KEYS.RECORDS, Array.from(localMap.values()));
    if (onSyncUpdate) onSyncUpdate('records');
  });

  cloudSubscribe(COLLECTIONS.CUSTOMERS, rows => {
    const localMap = new Map(getAllCustomers().map(c => [c.id, c]));
    rows.forEach(c => localMap.set(c.id, c));
    writeJson(KEYS.CUSTOMERS, Array.from(localMap.values()));
    if (onSyncUpdate) onSyncUpdate('customers');
  });

  if (onSyncUpdate) onSyncUpdate('all');
  return true;
}
