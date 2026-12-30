// app.js — 365 Spicery PI & Invoice Studio
import {
  getCompanySettings,
  saveCompanySettings,
  getAllProducts,
  saveProduct,
  bulkImportProducts,
  getAllCustomers,
  saveCustomer,
  getCustomRateForCustomerProduct,
  getRatesForCustomer,
  getPartyRatesMap,
  setCustomRateForCustomerProduct,
  removeCustomRateForCustomerProduct,
  peekNextDocNumber,
  getAllRecords,
  saveDocumentRecord,
  voidDocumentRecord,
  exportFullBackupJson,
  restoreFullBackupJson,
  syncWithCloud
} from './storage.js';
import {
  DOCUMENT_TEMPLATE_CSS,
  renderDocumentHtml,
  openPrintDocument,
  buildWhatsAppShareText,
  computeTotals,
  formatMoney,
  escapeHtml
} from './template-renderer.js';
import {
  VoiceRecorder,
  parseOrderWithAI,
  findMatchingProducts,
  matchCustomerFromList,
  checkCloudAiAvailability
} from './voice-ai.js?v=1.6.0';
import { getCustomGeminiKeys, saveCustomGeminiKeys, getKeyPoolInfo } from './keys.js';
import { onCloudStatusChange, getActiveFirebaseConfig, saveFirebaseConfigToStorage } from './firebase-config.js';

// ── STATE ──────────────────────────────────────────────────────────────────────
let company = getCompanySettings();
let products = getAllProducts();
let customers = getAllCustomers();
let records = getAllRecords();

let currentDoc = createBlankDoc('INVOICE');
let activeCustomerId = null;
let recordFilterType = 'ALL';
let recordSearchQuery = '';
let customerSearchQuery = '';
let productSearchQuery = '';
let productCategoryFilter = 'ALL';
let isSaving = false;

let activePartyRatesCustomerId = null;
let selectedPartyRateProduct = null;

// Voice state
let recorder = null;
let isRecordingMic = false;
let recTimerInterval = null;
let recSeconds = 0;

function playMicReadyBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.085);
    setTimeout(() => ctx.close().catch(() => {}), 200);
  } catch {}
}

const OWNER_WHATSAPP_NUMBER = '919930099400';

function normalizeWhatsAppPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDaysISO(iso, days) {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function createBlankDoc(docType = 'INVOICE') {
  const today = todayISO();
  return {
    id: null,
    docType,
    docNumber: peekNextDocNumber(docType),
    date: today,
    validUntil: addDaysISO(today, 7),
    poNumber: '',
    customerId: null,
    billTo: {
      name: '',
      company: '',
      phone: '',
      gstin: '',
      addressLine1: '',
      addressLine2: '',
      cityStatePin: '',
      country: 'India'
    },
    includeShipping: true,
    sameAsBilling: true,
    shipTo: {
      name: '',
      company: '',
      phone: '',
      addressLine1: '',
      cityStatePin: '',
      country: 'India'
    },
    items: [],
    orderDiscountTitle: '',
    orderDiscount: 0,
    taxMode: 'none',
    manualTax: 0,
    shippingCost: 0,
    totalPaid: 0,
    totalRefunded: 0,
    showPaymentLines: true,
    transactions: [],
    note: '',
    status: 'Active'
  };
}

// ── TOAST & DIALOG HELPERS ─────────────────────────────────────────────────────
function showToast(msg, type = '') {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = `toast ${type} show`;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 3200);
}

function openDialog(id) {
  const dlg = document.getElementById(id);
  if (dlg && typeof dlg.showModal === 'function') dlg.showModal();
}

function closeDialog(id) {
  const dlg = document.getElementById(id);
  if (dlg && dlg.open) dlg.close();
}

// Polyfill closedby="any" fallback for Safari (per modern-web-guidance)
function installDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
  }
}

// ── PREVIEW INJECTION ──────────────────────────────────────────────────────────
function injectTemplateStyleOnce() {
  if (document.getElementById('doc-template-style')) return;
  const st = document.createElement('style');
  st.id = 'doc-template-style';
  st.textContent = DOCUMENT_TEMPLATE_CSS;
  document.head.appendChild(st);
}

function refreshLivePreview() {
  const html = renderDocumentHtml(currentDoc, company);
  const target = document.getElementById('live-doc-preview');
  if (target) target.innerHTML = html;
  const fullTarget = document.getElementById('full-doc-preview');
  if (fullTarget) fullTarget.innerHTML = html;
}

let previewScale = 1;
function setPreviewScale(next) {
  previewScale = Math.min(1.3, Math.max(0.7, Math.round(next * 10) / 10));
  const sheet = document.getElementById('live-doc-preview');
  if (sheet) sheet.style.setProperty('--preview-scale', String(previewScale));
  const lbl = document.getElementById('btn-zoom-reset');
  if (lbl) lbl.textContent = `${Math.round(previewScale * 100)}%`;
}

const VIEW_TITLES = {
  dashboard: 'Dashboard',
  create: 'Create PI / Invoice',
  records: 'Saved Records',
  customers: 'Parties & Custom Rates',
  products: 'Products Catalog'
};

let dashTabFilter = 'ALL';

function openMobileDrawer() {
  document.getElementById('app-sidebar')?.classList.add('drawer-open');
  const bd = document.getElementById('drawer-backdrop');
  if (bd) bd.hidden = false;
}

function closeMobileDrawer() {
  document.getElementById('app-sidebar')?.classList.remove('drawer-open');
  const bd = document.getElementById('drawer-backdrop');
  if (bd) bd.hidden = true;
}

// ── NAVIGATION ─────────────────────────────────────────────────────────────────
function switchView(viewName) {
  closeMobileDrawer();
  document.querySelectorAll('.view-section').forEach(s => s.classList.remove('active'));
  document.getElementById(`view-${viewName}`)?.classList.add('active');

  document.querySelectorAll('.nav-btn[data-view], .mnav-btn[data-view]').forEach(b => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });

  const heading = document.getElementById('topbar-heading');
  if (heading) heading.textContent = VIEW_TITLES[viewName] || '365 Spicery';

  if (viewName === 'dashboard') renderDashboard();
  if (viewName === 'records') renderRecordsTable();
  if (viewName === 'customers') renderCustomersTable();
  if (viewName === 'products') renderProductsTable();
}

function renderDashboard() {
  const activeInv = records.filter(r => r.docType !== 'PI' && r.status !== 'Void');
  const activePI = records.filter(r => r.docType === 'PI' && r.status !== 'Void');

  let totalBilled = 0;
  let totalDue = 0;
  for (const r of activeInv) {
    const t = computeTotals(r);
    totalBilled += t.grandTotal;
    totalDue += Math.max(0, t.outstandingAmount);
  }
  let totalPIVal = 0;
  for (const r of activePI) {
    totalPIVal += computeTotals(r).grandTotal;
  }

  const ratesMap = getPartyRatesMap();
  let customRatesCount = 0;
  Object.values(ratesMap).forEach(m => { customRatesCount += Object.keys(m || {}).length; });

  const setTxt = (id, v) => { const n = document.getElementById(id); if (n) n.textContent = v; };
  setTxt('kpi-total-billed', formatMoney(totalBilled).replace('₹ ', '₹'));
  setTxt('kpi-inv-count', `${activeInv.length} invoice${activeInv.length === 1 ? '' : 's'}`);
  setTxt('kpi-pi-value', formatMoney(totalPIVal).replace('₹ ', '₹'));
  setTxt('kpi-pi-count', `${activePI.length} proforma${activePI.length === 1 ? '' : 's'}`);
  setTxt('kpi-due', formatMoney(totalDue).replace('₹ ', '₹'));
  setTxt('kpi-parties', customers.length);
  setTxt('kpi-custom-rates', `${customRatesCount} custom rate${customRatesCount === 1 ? '' : 's'}`);

  const list = document.getElementById('dash-recent-list');
  if (!list) return;
  const filteredRecent = records.filter(r => dashTabFilter === 'ALL' || r.docType === dashTabFilter).slice(0, 6);
  if (!filteredRecent.length) {
    list.innerHTML = `
      <div class="recent-empty">
        <img src="assets/invoice.png" alt="No documents yet" />
        <h3 class="serif">No documents yet</h3>
        <p>Your invoices and proformas will appear here.</p>
      </div>`;
    return;
  }

  list.innerHTML = filteredRecent.map(r => {
    const t = computeTotals(r);
    const isPI = r.docType === 'PI';
    return `
      <div class="recent-row">
        <div class="recent-main">
          <span class="badge ${isPI ? 'badge-info' : 'badge-neutral'}">${isPI ? 'PI' : 'INV'}</span>
          <div style="min-width:0;">
            <div style="font-weight:700;font-size:13px;">${escapeHtml(r.docNumber)} • ${escapeHtml(r.billTo?.name || 'Customer')}</div>
            <div class="card-hint">${escapeHtml(r.date)} • ${(r.items || []).length} items</div>
          </div>
        </div>
        <div class="recent-right">
          <strong style="font-variant-numeric:tabular-nums;">${formatMoney(t.grandTotal)}</strong>
          <button type="button" class="btn btn-outline btn-sm dash-open" data-id="${escapeHtml(r.id)}">Open</button>
          <button type="button" class="btn btn-dark btn-sm dash-pdf" data-id="${escapeHtml(r.id)}">PDF</button>
        </div>
      </div>
    `;
  }).join('');
}

function switchMobilePane(pane) {
  const ed = document.getElementById('create-editor-pane');
  const pr = document.getElementById('create-preview-pane');
  if (!ed || !pr) return;
  ed.classList.toggle('mobile-active', pane === 'editor');
  pr.classList.toggle('mobile-active', pane === 'preview');

  document.querySelectorAll('.subtab-btn[data-mobile-pane]').forEach(btn => {
    const active = btn.dataset.mobilePane === pane;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  if (pane === 'preview') refreshLivePreview();
}

let cloudAiInfo = { configured: false, count: 0 };

function updateCountsAndBadges() {
  const el = (id, v) => { const n = document.getElementById(id); if (n) n.textContent = v; };
  el('nav-records-count', records.length);
  el('nav-customers-count', customers.length);
  el('nav-products-count', products.length.toLocaleString('en-US'));
  const keyInfo = getKeyPoolInfo();
  const totalKeys = keyInfo.total + (cloudAiInfo.configured ? cloudAiInfo.count : 0);
  el('ai-key-status', totalKeys > 0 ? `AI · ${totalKeys} key${totalKeys === 1 ? '' : 's'}` : 'AI · Add Key');
  renderDashboard();
}

// ── SYNC FORM <-> CURRENT DOC ──────────────────────────────────────────────────
function loadDocIntoForm(docObj) {
  currentDoc = JSON.parse(JSON.stringify(docObj));
  activeCustomerId = currentDoc.customerId || null;

  document.getElementById('seg-pi')?.classList.toggle('active', currentDoc.docType === 'PI');
  document.getElementById('seg-inv')?.classList.toggle('active', currentDoc.docType !== 'PI');
  document.getElementById('pi-extra-meta').hidden = currentDoc.docType !== 'PI';

  const createHeading = document.getElementById('create-page-title');
  if (createHeading) {
    if (currentDoc.id) createHeading.textContent = `Edit ${currentDoc.docNumber}`;
    else createHeading.textContent = currentDoc.docType === 'PI' ? 'Create proforma' : 'Create invoice';
  }

  const editBadge = document.getElementById('editing-status-badge');
  if (editBadge) {
    editBadge.hidden = false;
    if (currentDoc.status === 'Void') {
      editBadge.className = 'draft-pill void';
      editBadge.textContent = 'VOID Record';
    } else if (currentDoc.id) {
      editBadge.className = 'draft-pill editing';
      editBadge.textContent = `Saved • ${currentDoc.docNumber}`;
    } else {
      editBadge.className = 'draft-pill';
      editBadge.textContent = 'Draft';
    }
  }

  const saveLabel = document.querySelector('#btn-save-doc span');
  if (saveLabel) saveLabel.textContent = currentDoc.id ? 'Save changes' : 'Save draft';

  const convertBtn = document.getElementById('btn-convert-invoice');
  if (convertBtn) {
    convertBtn.hidden = !(currentDoc.docType === 'PI' && currentDoc.status !== 'Void');
  }

  const setVal = (id, v) => { const e = document.getElementById(id); if (e) e.value = v ?? ''; };
  setVal('f-doc-number', currentDoc.docNumber);
  setVal('f-doc-date', currentDoc.date);
  setVal('f-po-number', currentDoc.poNumber);
  setVal('f-valid-until', currentDoc.validUntil);

  const b = currentDoc.billTo || {};
  setVal('bill-name', b.name);
  setVal('bill-company', b.company);
  setVal('bill-phone', b.phone);
  setVal('bill-gstin', b.gstin);
  setVal('bill-addr1', b.addressLine1);
  setVal('bill-addr2', b.addressLine2);
  setVal('bill-citypin', b.cityStatePin);
  setVal('bill-country', b.country || 'India');

  document.getElementById('f-include-shipping').checked = currentDoc.includeShipping !== false;
  document.getElementById('f-same-as-billing').checked = currentDoc.sameAsBilling !== false;
  document.getElementById('ship-to-fields').hidden = (currentDoc.includeShipping === false) || (currentDoc.sameAsBilling !== false);

  const s = currentDoc.shipTo || {};
  setVal('ship-name', s.name);
  setVal('ship-company', s.company);
  setVal('ship-phone', s.phone);
  setVal('ship-addr1', s.addressLine1);
  setVal('ship-citypin', s.cityStatePin);
  setVal('ship-country', s.country || 'India');

  setVal('f-order-discount-title', currentDoc.orderDiscountTitle);
  setVal('f-order-discount', currentDoc.orderDiscount ?? 0);
  setVal('f-shipping-cost', currentDoc.shippingCost ?? 0);
  setVal('f-tax-mode', currentDoc.taxMode || 'none');
  document.getElementById('manual-tax-wrap').hidden = currentDoc.taxMode !== 'manual';
  setVal('f-manual-tax', currentDoc.manualTax ?? 0);
  setVal('f-total-paid', currentDoc.totalPaid ?? 0);
  setVal('f-total-refunded', currentDoc.totalRefunded ?? 0);
  document.getElementById('f-show-payment-lines').checked = currentDoc.showPaymentLines !== false;
  setVal('f-doc-note', currentDoc.note);

  updateMatchedCustomerBanner();
  renderLineItems();
  renderTxRows();
  refreshLivePreview();
}

function syncFormScalarsToDoc() {
  const g = id => document.getElementById(id)?.value ?? '';
  currentDoc.docNumber = g('f-doc-number').trim();
  currentDoc.date = g('f-doc-date') || todayISO();
  currentDoc.poNumber = g('f-po-number').trim();
  currentDoc.validUntil = g('f-valid-until');

  currentDoc.billTo = {
    name: g('bill-name').trim(),
    company: g('bill-company').trim(),
    phone: g('bill-phone').trim(),
    gstin: g('bill-gstin').trim().toUpperCase(),
    addressLine1: g('bill-addr1').trim(),
    addressLine2: g('bill-addr2').trim(),
    cityStatePin: g('bill-citypin').trim(),
    country: g('bill-country').trim() || 'India'
  };

  currentDoc.includeShipping = document.getElementById('f-include-shipping').checked;
  currentDoc.sameAsBilling = document.getElementById('f-same-as-billing').checked;
  document.getElementById('ship-to-fields').hidden = !currentDoc.includeShipping || currentDoc.sameAsBilling;

  currentDoc.shipTo = {
    name: g('ship-name').trim(),
    company: g('ship-company').trim(),
    phone: g('ship-phone').trim(),
    addressLine1: g('ship-addr1').trim(),
    cityStatePin: g('ship-citypin').trim(),
    country: g('ship-country').trim() || 'India'
  };

  currentDoc.orderDiscountTitle = g('f-order-discount-title').trim();
  currentDoc.orderDiscount = Number(g('f-order-discount')) || 0;
  currentDoc.shippingCost = Number(g('f-shipping-cost')) || 0;
  currentDoc.taxMode = g('f-tax-mode') || 'none';
  document.getElementById('manual-tax-wrap').hidden = currentDoc.taxMode !== 'manual';
  currentDoc.manualTax = Number(g('f-manual-tax')) || 0;
  currentDoc.totalPaid = Number(g('f-total-paid')) || 0;
  currentDoc.totalRefunded = Number(g('f-total-refunded')) || 0;
  currentDoc.showPaymentLines = document.getElementById('f-show-payment-lines').checked;
  currentDoc.note = g('f-doc-note');

  refreshLivePreview();
}

// ── CUSTOMER PICKER & PARTY RATE APPLICATION ───────────────────────────────────
function populateCustomersDatalist() {
  const dl = document.getElementById('customers-datalist');
  if (!dl) return;
  dl.innerHTML = customers.map(c =>
    `<option value="${escapeHtml(c.name)}">${escapeHtml(c.phone || '')} ${escapeHtml(c.cityStatePin || '')}</option>`
  ).join('');
}

function updateMatchedCustomerBanner() {
  const banner = document.getElementById('matched-customer-banner');
  if (!banner) return;
  if (!activeCustomerId) {
    banner.hidden = true;
    return;
  }
  const cust = customers.find(c => c.id === activeCustomerId);
  if (!cust) {
    banner.hidden = true;
    return;
  }
  const customRatesCount = Object.keys(getRatesForCustomer(activeCustomerId)).length;
  banner.hidden = false;
  banner.innerHTML = `✅ Linked saved party: <strong>${escapeHtml(cust.name)}</strong> (${customRatesCount} custom product rate${customRatesCount === 1 ? '' : 's'} saved).`;
}

function applyCustomerToForm(cust) {
  if (!cust) return;
  activeCustomerId = cust.id;
  currentDoc.customerId = cust.id;

  const setVal = (id, v) => { const e = document.getElementById(id); if (e) e.value = v || ''; };
  setVal('bill-name', cust.name);
  setVal('bill-company', cust.company);
  setVal('bill-phone', cust.phone);
  setVal('bill-gstin', cust.gstin);
  setVal('bill-addr1', cust.addressLine1);
  setVal('bill-addr2', cust.addressLine2);
  setVal('bill-citypin', cust.cityStatePin);
  setVal('bill-country', cust.country || 'India');

  // Re-apply saved party custom rates on any existing line items that don't have explicit override
  currentDoc.items.forEach(item => {
    if (item.productId) {
      const cr = getCustomRateForCustomerProduct(cust.id, item.productId);
      if (cr) {
        item.rate = cr.rate;
        item.isCustomRate = true;
      }
    }
  });

  syncFormScalarsToDoc();
  updateMatchedCustomerBanner();
  renderLineItems();
  refreshLivePreview();
}

// ── LINE ITEMS RENDER & SMART PARTY RATE MEMORY ────────────────────────────────
function addCatalogProductToDoc(product, options = {}) {
  const custId = activeCustomerId;
  const customRateObj = custId ? getCustomRateForCustomerProduct(custId, product.id) : null;
  const resolvedRate = options.overrideRate !== undefined && options.overrideRate !== null
    ? Number(options.overrideRate)
    : (customRateObj ? customRateObj.rate : product.rate);

  currentDoc.items.push({
    lineId: `li_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    productId: product.id,
    title: product.name,
    qty: options.qty || 1,
    unit: options.unit || product.unit || 'kg',
    rate: resolvedRate,
    catalogRate: product.rate,
    originalRate: '',
    discountAmount: 0,
    discountTitle: '',
    gstPercent: product.gst ?? 5,
    isCustomRate: !!customRateObj,
    ambiguous: !!options.ambiguous,
    candidates: options.candidates || []
  });
  renderLineItems();
  refreshLivePreview();
}

function addBlankCustomItem() {
  currentDoc.items.push({
    lineId: `li_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    productId: null,
    title: '',
    qty: 1,
    unit: 'pcs',
    rate: 0,
    catalogRate: 0,
    originalRate: '',
    discountAmount: 0,
    discountTitle: '',
    gstPercent: 0,
    isCustomRate: false,
    ambiguous: false,
    candidates: []
  });
  renderLineItems();
  refreshLivePreview();
}

function renderLineItems() {
  const container = document.getElementById('line-items-container');
  if (!container) return;

  if (!currentDoc.items.length) {
    container.innerHTML = `<div class="helper-pill">No items added yet. Search a product above or use Voice AI 🎙️.</div>`;
    return;
  }

  const totals = computeTotals(currentDoc);

  container.innerHTML = currentDoc.items.map((item, idx) => {
    const lineTotal = totals.computedItems[idx]?.finalLine ?? 0;
    const rateDiffersFromCatalog = item.productId && Number(item.rate) !== Number(item.catalogRate);
    const savedCustom = activeCustomerId && item.productId ? getCustomRateForCustomerProduct(activeCustomerId, item.productId) : null;
    const showRememberBtn = item.productId && rateDiffersFromCatalog && (!savedCustom || Number(savedCustom.rate) !== Number(item.rate));
    const partyLabel = currentDoc.billTo?.name ? currentDoc.billTo.name : 'this party';

    const candidatesHtml = (item.ambiguous && item.candidates?.length > 0)
      ? `<div style="margin-bottom:8px;">
           <label style="font-size:11.5px;font-weight:700;color:#92400e;">⚠️ Multiple / close matches — verify item:</label>
           <select class="li-candidate-select" data-idx="${idx}">
             ${item.candidates.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === item.productId ? 'selected' : ''}>${escapeHtml(c.name)} (₹${c.rate}/${c.unit})</option>`).join('')}
           </select>
         </div>`
      : '';

    return `
      <div class="line-item-card ${item.ambiguous ? 'ambiguous' : ''}" data-idx="${idx}">
        ${candidatesHtml}
        <div class="line-item-top">
          <div style="flex:1;min-width:0;">
            <input type="text" class="li-title" data-idx="${idx}" value="${escapeHtml(item.title)}" placeholder="Item / Product title" aria-label="Item title" />
          </div>
          <button type="button" class="btn btn-ghost btn-sm li-remove" data-idx="${idx}" aria-label="Remove item">🗑️</button>
        </div>

        <div class="line-item-grid">
          <div class="field" style="margin:0;">
            <label>Qty</label>
            <div class="qty-stepper-wrap">
              <button type="button" class="qty-step-btn li-qty-dec" data-idx="${idx}" aria-label="Decrease quantity">−</button>
              <input type="number" step="0.01" min="0" class="li-qty" data-idx="${idx}" value="${item.qty}" inputmode="decimal" />
              <button type="button" class="qty-step-btn li-qty-inc" data-idx="${idx}" aria-label="Increase quantity">+</button>
            </div>
          </div>
          <div class="field" style="margin:0;">
            <label>Unit</label>
            <input type="text" class="li-unit" data-idx="${idx}" value="${escapeHtml(item.unit || 'kg')}" />
          </div>
          <div class="field" style="margin:0;">
            <label>Rate (₹) ${item.isCustomRate ? '<span class="badge badge-custom">Party Rate</span>' : ''}</label>
            <input type="number" step="0.01" min="0" class="li-rate" data-idx="${idx}" value="${item.rate}" inputmode="decimal" />
          </div>
          <div class="field" style="margin:0;">
            <label>Line Disc (₹)</label>
            <input type="number" step="0.01" min="0" class="li-disc" data-idx="${idx}" value="${item.discountAmount || 0}" inputmode="decimal" />
          </div>
        </div>

        <div class="line-item-extras">
          <div>
            ${item.productId ? `<span class="card-hint">Default: ${formatMoney(item.catalogRate)}</span>` : `<span class="card-hint">Custom item</span>`}
            <strong style="margin-left:8px;">Line Total: ${formatMoney(lineTotal)}</strong>
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            ${showRememberBtn ? `
              <button type="button" class="btn-remember-rate li-remember" data-idx="${idx}">
                💾 Save ${formatMoney(item.rate)} for ${escapeHtml(partyLabel)}
              </button>
            ` : ''}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

// ── TRANSACTION ROWS ───────────────────────────────────────────────────────────
function renderTxRows() {
  const c = document.getElementById('tx-rows-container');
  if (!c) return;
  if (!currentDoc.transactions?.length) {
    c.innerHTML = '';
    return;
  }
  c.innerHTML = currentDoc.transactions.map((t, idx) => `
    <div class="tx-row">
      <input type="text" class="tx-gateway" data-idx="${idx}" value="${escapeHtml(t.gateway || 'UPI / Cash')}" placeholder="Type (UPI, Visa, Bank)" />
      <input type="number" step="0.01" min="0" class="tx-amount" data-idx="${idx}" value="${t.amount ?? 0}" placeholder="Amount" inputmode="decimal" />
      <select class="tx-kind" data-idx="${idx}">
        <option value="sale" ${t.kind === 'sale' ? 'selected' : ''}>sale</option>
        <option value="advance" ${t.kind === 'advance' ? 'selected' : ''}>advance</option>
        <option value="authorization" ${t.kind === 'authorization' ? 'selected' : ''}>authorization</option>
        <option value="refund" ${t.kind === 'refund' ? 'selected' : ''}>refund</option>
      </select>
      <select class="tx-status" data-idx="${idx}">
        <option value="success" ${t.status === 'success' ? 'selected' : ''}>success</option>
        <option value="pending" ${t.status === 'pending' ? 'selected' : ''}>pending</option>
        <option value="void" ${t.status === 'void' ? 'selected' : ''}>void</option>
      </select>
      <button type="button" class="btn btn-ghost btn-sm tx-remove" data-idx="${idx}" aria-label="Remove transaction">✕</button>
    </div>
  `).join('');
}

// ── VOICE AI & TEXT PARSER INTEGRATION ─────────────────────────────────────────
function showVoiceFeedback(html, level = 'ok') {
  const box = document.getElementById('voice-feedback-box');
  if (!box) return;
  box.hidden = false;
  box.className = `voice-feedback ${level}`;
  box.innerHTML = html;
}

function applyParsedOrderToForm(parsed, fromAudio = false) {
  const isReplace = parsed.intent !== 'update';

  if (isReplace) {
    const freshType = (parsed.docType === 'PI' || parsed.docType === 'INVOICE') ? parsed.docType : currentDoc.docType;
    currentDoc = createBlankDoc(freshType);
    activeCustomerId = null;
  } else {
    if ((parsed.docType === 'PI' || parsed.docType === 'INVOICE') && parsed.docType !== currentDoc.docType) {
      currentDoc.docType = parsed.docType;
      if (!currentDoc.id) currentDoc.docNumber = peekNextDocNumber(parsed.docType);
    }
  }

  if (parsed.poNumber !== null && parsed.poNumber !== undefined && parsed.poNumber !== '') {
    currentDoc.poNumber = parsed.poNumber;
  }
  if (parsed.shippingCost !== null && parsed.shippingCost !== undefined) {
    currentDoc.shippingCost = Number(parsed.shippingCost) || 0;
  }
  if (parsed.orderDiscount !== null && parsed.orderDiscount !== undefined) {
    currentDoc.orderDiscount = Number(parsed.orderDiscount) || 0;
  }
  if (parsed.note !== null && parsed.note !== undefined && parsed.note !== '') {
    currentDoc.note = parsed.note;
  }

  if (parsed.customer) {
    const c = parsed.customer;
    if (c.matchedExisting && c.id) {
      activeCustomerId = c.id;
      currentDoc.customerId = c.id;
    } else if (isReplace) {
      activeCustomerId = null;
      currentDoc.customerId = null;
    }
    if (isReplace) {
      currentDoc.billTo = {
        name: c.name || '',
        company: c.company || '',
        phone: c.phone || '',
        gstin: c.gstin || '',
        addressLine1: c.addressLine1 || '',
        addressLine2: c.addressLine2 || '',
        cityStatePin: c.cityStatePin || '',
        country: c.country || 'India'
      };
    } else {
      currentDoc.billTo = {
        ...currentDoc.billTo,
        name: c.name || currentDoc.billTo.name,
        company: c.company || currentDoc.billTo.company,
        phone: c.phone || currentDoc.billTo.phone,
        gstin: c.gstin || currentDoc.billTo.gstin,
        addressLine1: c.addressLine1 || currentDoc.billTo.addressLine1,
        cityStatePin: c.cityStatePin || currentDoc.billTo.cityStatePin
      };
    }
  }

  if (Array.isArray(parsed.items) && parsed.items.length > 0) {
    if (isReplace) currentDoc.items = [];

    for (const it of parsed.items) {
      const action = it.action || 'set';
      const existingIdx = currentDoc.items.findIndex(existing =>
        (it.productId && existing.productId === it.productId) ||
        (it.title && existing.title.toLowerCase().trim() === it.title.toLowerCase().trim())
      );

      if (action === 'remove') {
        if (existingIdx >= 0) currentDoc.items.splice(existingIdx, 1);
        continue;
      }

      if (!isReplace && existingIdx >= 0) {
        const ex = currentDoc.items[existingIdx];
        ex.qty = action === 'add' ? (Number(ex.qty) || 0) + (Number(it.qty) || 0) : (Number(it.qty) || ex.qty);
        if (it.unit) ex.unit = it.unit;
        if (it.explicitRateProvided) ex.rate = Number(it.rate);
        continue;
      }

      if (it.productId) {
        const prod = products.find(p => p.id === it.productId);
        if (prod) {
          addCatalogProductToDoc(prod, {
            qty: it.qty,
            unit: it.unit || prod.unit,
            overrideRate: it.explicitRateProvided ? it.rate : undefined,
            ambiguous: it.ambiguous,
            candidates: it.candidates || []
          });
          continue;
        }
      }
      currentDoc.items.push({
        lineId: `li_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        productId: null,
        title: it.title || 'Custom Item',
        qty: it.qty || 1,
        unit: it.unit || 'kg',
        rate: Number(it.rate) || 0,
        catalogRate: 0,
        originalRate: '',
        discountAmount: 0,
        discountTitle: '',
        gstPercent: 5,
        isCustomRate: false,
        ambiguous: true,
        candidates: it.candidates || []
      });
    }
  }

  loadDocIntoForm(currentDoc);
  if (parsed.transcript && (fromAudio || !document.getElementById('voice-order-text').value.trim())) {
    document.getElementById('voice-order-text').value = parsed.transcript;
  }

  const ambCount = currentDoc.items.filter(i => i.ambiguous).length;
  const modeNote = isReplace ? '' : 'Updated current form — ';
  if (ambCount > 0) {
    showVoiceFeedback(
      `<strong>${escapeHtml(modeNote)}${currentDoc.items.length} item(s) filled.</strong> ⚠️ Please confirm ${ambCount} yellow dropdown item(s) before saving.`,
      'warn'
    );
  } else {
    showVoiceFeedback(
      `<strong>✅ ${escapeHtml(modeNote)}Ready ${currentDoc.docType} with ${currentDoc.items.length} item(s).</strong> Review live preview &amp; Save/Print!`,
      'ok'
    );
  }
}

async function handleMicButtonClick() {
  const btn = document.getElementById('btn-mic-record');
  const lbl = document.getElementById('btn-mic-label');
  const timer = document.getElementById('mic-timer');

  if (!isRecordingMic) {
    btn.disabled = true;
    lbl.textContent = 'Starting mic...';
    try {
      recorder = new VoiceRecorder();
      await recorder.start();
      isRecordingMic = true;
      recSeconds = 0;
      btn.disabled = false;
      btn.classList.add('recording');
      lbl.textContent = 'Speak now · Stop';
      timer.hidden = false;
      timer.textContent = '00:00';
      playMicReadyBeep();
      recTimerInterval = setInterval(() => {
        recSeconds++;
        const m = String(Math.floor(recSeconds / 60)).padStart(2, '0');
        const s = String(recSeconds % 60).padStart(2, '0');
        timer.textContent = `${m}:${s}`;
        if (recSeconds >= 45) handleMicButtonClick();
      }, 1000);
    } catch (err) {
      btn.disabled = false;
      lbl.textContent = 'Speak order';
      const msg = err.message || 'Microphone access blocked';
      showToast(err.code === 'MIC_DENIED' ? 'Mic blocked or busy on call' : msg, 'error');
      showVoiceFeedback(`⚠️ ${escapeHtml(msg)}`, 'warn');
    }
  } else {
    clearInterval(recTimerInterval);
    isRecordingMic = false;
    btn.classList.remove('recording');
    btn.disabled = true;
    lbl.textContent = 'Processing Voice...';
    timer.hidden = true;
    try {
      const audio = await recorder.stop();
      if (audio.isSilent) {
        throw new Error('No audio picked up from mic (if on a phone call, end call first, or type order above).');
      }
      syncFormScalarsToDoc();
      const parsed = await parseOrderWithAI({
        audioBase64: audio.base64,
        audioMime: audio.mimeType,
        products,
        customers,
        currentDoc
      });
      applyParsedOrderToForm(parsed, true);
      showToast('Voice order auto-filled!', 'success');
    } catch (err) {
      showToast(err.message || 'Voice processing failed', 'error');
      if (err.code === 'NO_AI_KEY') {
        showVoiceFeedback(
          `⚠️ Gemini API key set nahi hai — <button type="button" id="btn-inline-open-settings" class="btn btn-outline btn-sm" style="margin:0 4px;">⚙️ Open Settings</button> me apni Gemini key paste karo, ya order box me type karke <strong>Auto-fill</strong> dabao.`,
          'warn'
        );
        document.getElementById('btn-inline-open-settings')?.addEventListener('click', openSettingsDialog);
      } else {
        showVoiceFeedback(`⚠️ ${escapeHtml(err.message || 'Could not process voice.')} You can also type the order above and click Auto-fill.`, 'warn');
      }
    } finally {
      btn.disabled = false;
      lbl.textContent = 'Speak order';
    }
  }
}

async function handleTextParseClick() {
  const textEl = document.getElementById('voice-order-text');
  const txt = textEl?.value?.trim();
  if (!txt) {
    showToast('Pehle order text likho ya mic se bolo', 'error');
    textEl?.focus();
    return;
  }
  const btn = document.getElementById('btn-ai-parse-text');
  btn.disabled = true;
  btn.textContent = '⏳ Parsing...';
  try {
    syncFormScalarsToDoc();
    const parsed = await parseOrderWithAI({ transcriptText: txt, products, customers, currentDoc });
    applyParsedOrderToForm(parsed, false);
    showToast('Form auto-filled!', 'success');
  } catch (err) {
    showToast(err.message || 'Parse failed', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ Auto-fill';
  }
}

// ── SAVE, PRINT, CONVERT PI->INVOICE, WHATSAPP ─────────────────────────────────
async function persistCurrentDocument() {
  if (isSaving) return null;
  const form = document.getElementById('doc-form');
  syncFormScalarsToDoc();

  if (!currentDoc.docNumber || !currentDoc.billTo.name) {
    form?.reportValidity?.();
    const firstBad = form?.querySelector(':invalid');
    firstBad?.focus();
    showToast('Doc No. aur Party Name required hain', 'error');
    return null;
  }

  if (!currentDoc.items.length) {
    showToast('Kam se kam ek item add karo', 'error');
    document.getElementById('f-product-search')?.focus();
    return null;
  }

  isSaving = true;
  const saveBtn = document.getElementById('btn-save-doc');
  if (saveBtn) {
    saveBtn.disabled = true;
    const lbl = saveBtn.querySelector('span');
    if (lbl) lbl.textContent = 'Saving...';
  }

  try {
    // Auto-save / update Customer in directory so future bills remember details & rates
    const savedCust = await saveCustomer({
      id: activeCustomerId || undefined,
      ...currentDoc.billTo
    });
    activeCustomerId = savedCust.id;
    currentDoc.customerId = savedCust.id;
    customers = getAllCustomers();

    const totals = computeTotals(currentDoc);
    const saved = await saveDocumentRecord({
      ...currentDoc,
      grandTotal: totals.grandTotal,
      outstandingAmount: totals.outstandingAmount
    });
    records = getAllRecords();
    loadDocIntoForm(saved);
    populateCustomersDatalist();
    updateCountsAndBadges();
    showToast(`${saved.docType} ${saved.docNumber} saved!`, 'success');
    return saved;
  } catch (err) {
    showToast(err.message || 'Save error', 'error');
    return null;
  } finally {
    isSaving = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      const lbl = saveBtn.querySelector('span');
      if (lbl) lbl.textContent = currentDoc.id ? 'Save changes' : 'Save draft';
    }
  }
}

// ── TABLES: RECORDS, CUSTOMERS, PRODUCTS ───────────────────────────────────────
function renderRecordsTable() {
  const tbody = document.getElementById('records-tbody');
  if (!tbody) return;
  const q = recordSearchQuery.toLowerCase().trim();

  const filtered = records.filter(r => {
    if (recordFilterType !== 'ALL' && r.docType !== recordFilterType) return false;
    if (!q) return true;
    const itemText = (r.items || []).map(i => i.title).join(' ');
    const hay = `${r.docNumber} ${r.billTo?.name || ''} ${r.billTo?.phone || ''} ${itemText}`.toLowerCase();
    return hay.includes(q);
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:24px;color:#6b7280;">No saved records found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(r => {
    const totals = computeTotals(r);
    const isVoid = r.status === 'Void';
    const isPI = r.docType === 'PI';
    return `
      <tr>
        <td data-label="Doc #"><strong>${escapeHtml(r.docNumber)}</strong></td>
        <td data-label="Type"><span class="badge ${isPI ? 'badge-info' : 'badge-neutral'}">${isPI ? 'PI' : 'Invoice'}</span></td>
        <td data-label="Date">${escapeHtml(r.date)}</td>
        <td data-label="Customer">
          <strong>${escapeHtml(r.billTo?.name || '—')}</strong>
          ${r.billTo?.phone ? `<div class="card-hint">${escapeHtml(r.billTo.phone)}</div>` : ''}
        </td>
        <td data-label="Items">${(r.items || []).length} items</td>
        <td data-label="Total"><strong>${formatMoney(totals.grandTotal)}</strong></td>
        <td data-label="Balance">${formatMoney(totals.outstandingAmount)}</td>
        <td data-label="Status">
          <span class="badge ${isVoid ? 'badge-red' : 'badge-green'}">${escapeHtml(r.status || 'Active')}</span>
        </td>
        <td data-label="Actions">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm rec-open" data-id="${escapeHtml(r.id)}">Open</button>
            <button type="button" class="btn btn-dark btn-sm rec-print" data-id="${escapeHtml(r.id)}">PDF</button>
            ${!isVoid && isPI ? `<button type="button" class="btn btn-accent btn-sm rec-convert" data-id="${escapeHtml(r.id)}">→ Inv</button>` : ''}
            ${!isVoid ? `<button type="button" class="btn btn-ghost btn-sm rec-void" data-id="${escapeHtml(r.id)}">Void</button>` : ''}
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function renderCustomersTable() {
  const tbody = document.getElementById('customers-tbody');
  if (!tbody) return;
  const q = customerSearchQuery.toLowerCase().trim();
  const filtered = customers.filter(c => {
    if (!q) return true;
    return `${c.name} ${c.company} ${c.phone} ${c.cityStatePin}`.toLowerCase().includes(q);
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:24px;color:#6b7280;">No customers yet. Add one or create a PI/Invoice!</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(c => {
    const rateCnt = Object.keys(getRatesForCustomer(c.id)).length;
    return `
      <tr>
        <td data-label="Customer">
          <strong>${escapeHtml(c.name)}</strong>
          ${c.company ? `<div class="card-hint">${escapeHtml(c.company)}</div>` : ''}
        </td>
        <td data-label="Phone">${escapeHtml(c.phone || '—')}</td>
        <td data-label="City / Address">${escapeHtml(c.cityStatePin || c.addressLine1 || '—')}</td>
        <td data-label="Custom Rates"><span class="badge badge-custom">${rateCnt} Special Rate${rateCnt === 1 ? '' : 's'}</span></td>
        <td data-label="Actions">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-crimson-solid btn-sm cust-rates" data-id="${escapeHtml(c.id)}">₹ Party Rates</button>
            <button type="button" class="btn btn-outline btn-sm cust-edit" data-id="${escapeHtml(c.id)}">Edit</button>
            <button type="button" class="btn btn-dark btn-sm cust-use" data-id="${escapeHtml(c.id)}">+ Bill</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function populateProductCategories() {
  const sel = document.getElementById('products-category-filter');
  if (!sel) return;
  const cats = Array.from(new Set(products.map(p => p.category).filter(Boolean))).sort();
  sel.innerHTML = `<option value="ALL">All Categories (${products.length})</option>` +
    cats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
}

function renderProductsTable() {
  const tbody = document.getElementById('products-tbody');
  const info = document.getElementById('products-pagination-info');
  if (!tbody) return;
  const q = productSearchQuery.toLowerCase().trim();

  const filtered = products.filter(p => {
    if (productCategoryFilter !== 'ALL' && p.category !== productCategoryFilter) return false;
    if (!q) return true;
    return `${p.name} ${p.category}`.toLowerCase().includes(q);
  });

  const maxShow = 120;
  const slice = filtered.slice(0, maxShow);

  if (!slice.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:24px;color:#6b7280;">No matching products found.</td></tr>`;
    if (info) info.textContent = '';
    return;
  }

  tbody.innerHTML = slice.map(p => `
    <tr>
      <td data-label="Product Name"><strong>${escapeHtml(p.name)}</strong></td>
      <td data-label="Category">${escapeHtml(p.category)}</td>
      <td data-label="Unit">${escapeHtml(p.unit)}</td>
      <td data-label="Default Rate"><strong>${formatMoney(p.rate)}</strong></td>
      <td data-label="GST %">${p.gst ?? 5}%</td>
      <td data-label="Actions">
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-outline btn-sm prod-edit" data-id="${escapeHtml(p.id)}">Edit</button>
          <button type="button" class="btn btn-crimson-solid btn-sm prod-add-bill" data-id="${escapeHtml(p.id)}">+ Add</button>
        </div>
      </td>
    </tr>
  `).join('');

  if (info) {
    info.textContent = filtered.length > maxShow
      ? `Showing first ${maxShow} of ${filtered.length} matching products. Type in search to narrow down.`
      : `Showing ${filtered.length} product(s).`;
  }
}

// ── PARTY RATES DIALOG ─────────────────────────────────────────────────────────
function openPartyRatesDialog(customerId) {
  const cust = customers.find(c => c.id === customerId);
  if (!cust) return;
  activePartyRatesCustomerId = customerId;
  selectedPartyRateProduct = null;

  document.getElementById('party-rates-subtitle').textContent = `Party: ${cust.name} ${cust.phone ? `(${cust.phone})` : ''}`;
  document.getElementById('pr-product-search').value = '';
  document.getElementById('pr-custom-rate').value = '';
  document.getElementById('pr-product-results').hidden = true;
  renderPartyRatesTable();
  openDialog('dialog-party-rates');
}

function renderPartyRatesTable() {
  const tbody = document.getElementById('party-rates-tbody');
  if (!tbody || !activePartyRatesCustomerId) return;
  const rates = Object.values(getRatesForCustomer(activePartyRatesCustomerId));
  if (!rates.length) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:#6b7280;">No special rates saved for this party yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = rates.map(r => `
    <tr>
      <td data-label="Product"><strong>${escapeHtml(r.productName)}</strong></td>
      <td data-label="Default">${formatMoney(r.defaultRate)}</td>
      <td data-label="Party Rate"><strong style="color:#991b1b;">${formatMoney(r.rate)}</strong></td>
      <td data-label="Action">
        <button type="button" class="btn btn-ghost btn-sm pr-del" data-pid="${escapeHtml(r.productId)}">Remove</button>
      </td>
    </tr>
  `).join('');
}

// ── SETTINGS DIALOG ────────────────────────────────────────────────────────────
function openSettingsDialog() {
  company = getCompanySettings();
  const setVal = (id, v) => { const e = document.getElementById(id); if (e) e.value = v || ''; };
  setVal('set-shop-name', company.shopName);
  setVal('set-legal-name', company.legalName);
  setVal('set-phone', company.phone);
  setVal('set-email', company.email);
  setVal('set-addr1', company.addressLine1);
  setVal('set-addr2', company.addressLine2);
  setVal('set-citypin', company.cityStatePin);
  setVal('set-gstin', company.gstin);
  setVal('set-bank-name', company.bankName);
  setVal('set-bank-ac', company.bankAccountNo);
  setVal('set-bank-ifsc', company.bankIfsc);
  setVal('set-upi', company.upiId);
  setVal('set-pi-terms', company.piTerms);

  const fb = getActiveFirebaseConfig();
  setVal('set-firebase-json', fb ? JSON.stringify(fb, null, 2) : '');
  setVal('set-gemini-keys', getCustomGeminiKeys().join('\n'));
  openDialog('dialog-settings');
}

// ── EXCEL EXPORT & IMPORT ──────────────────────────────────────────────────────
function exportRecordsExcel() {
  if (typeof XLSX === 'undefined') {
    showToast('Excel library not loaded (offline?)', 'error');
    return;
  }
  if (!records.length) {
    showToast('No records to export', 'error');
    return;
  }
  const rows = [['Doc No', 'Type', 'Date', 'Party', 'Phone', 'Items', 'Subtotal', 'Tax', 'Shipping', 'Total', 'Paid', 'Balance', 'Status']];
  for (const r of records) {
    const t = computeTotals(r);
    rows.push([
      r.docNumber,
      r.docType,
      r.date,
      r.billTo?.name || '',
      r.billTo?.phone || '',
      t.computedItems.map(i => `${i.title} (${i.qty} ${i.unit || ''})`).join(', '),
      t.subtotal,
      t.taxAmount,
      t.shippingAmount,
      t.grandTotal,
      t.totalPaid,
      t.outstandingAmount,
      r.status || 'Active'
    ]);
  }
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'PI & Invoices');
  XLSX.writeFile(wb, `365_Spicery_PI_Invoices_${todayISO()}.xlsx`);
  showToast('Excel downloaded!', 'success');
}

async function handleProductsExcelImport(file) {
  if (!file || typeof XLSX === 'undefined') return;
  try {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    const imported = [];
    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const jsonRows = XLSX.utils.sheet_to_json(ws, { defval: '' });
      for (const row of jsonRows) {
        const name = row['Product Name'] || row['Name'] || row['name'] || row['Item'] || row['PRODUCT NAME'] || '';
        if (!String(name).trim()) continue;
        const rateRaw = row['1 Kg Price (₹)'] ?? row['Rate'] ?? row['rate'] ?? row['Price'] ?? row['price'] ?? 0;
        const rate = parseFloat(String(rateRaw).replace(/[^0-9.]/g, '')) || 0;
        const unit = row['Unit'] || row['unit'] || 'kg';
        const gst = parseFloat(row['GST'] ?? row['GST %'] ?? 5) || 5;
        const cat = row['Category'] || row['category'] || sheetName;
        imported.push({ name: String(name).trim(), rate, unit: String(unit).trim(), gst, category: String(cat).trim() });
      }
    }
    if (!imported.length) {
      showToast('No valid product rows found in file', 'error');
      return;
    }
    const res = await bulkImportProducts(imported);
    products = getAllProducts(true);
    populateProductCategories();
    renderProductsTable();
    updateCountsAndBadges();
    showToast(`Imported: ${res.added} added, ${res.updated} updated!`, 'success');
  } catch (err) {
    showToast(`Import failed: ${err.message}`, 'error');
  }
}

// ── EVENT WIRING ───────────────────────────────────────────────────────────────
function wireEvents() {
  // Nav switching
  document.querySelectorAll('.nav-btn[data-view], .mnav-btn[data-view]').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('.subtab-btn[data-mobile-pane]').forEach(btn => {
    btn.addEventListener('click', () => switchMobilePane(btn.dataset.mobilePane));
  });

  // Close dialog buttons
  document.querySelectorAll('[data-close-dialog]').forEach(btn => {
    btn.addEventListener('click', () => closeDialog(btn.dataset.closeDialog));
  });

  // Top & Settings triggers
  document.getElementById('btn-new-top')?.addEventListener('click', () => {
    loadDocIntoForm(createBlankDoc(currentDoc.docType));
    switchView('create');
    switchMobilePane('editor');
  });
  document.getElementById('btn-open-settings')?.addEventListener('click', () => { closeMobileDrawer(); openSettingsDialog(); });
  document.getElementById('btn-avatar-settings')?.addEventListener('click', openSettingsDialog);
  document.getElementById('cloud-status-pill')?.addEventListener('click', () => { closeMobileDrawer(); openSettingsDialog(); });

  // Mobile Drawer & Hamburger
  document.getElementById('btn-mobile-drawer')?.addEventListener('click', openMobileDrawer);
  document.getElementById('btn-menu-toggle')?.addEventListener('click', () => {
    if (window.innerWidth <= 640) openMobileDrawer();
  });
  document.getElementById('btn-close-drawer')?.addEventListener('click', closeMobileDrawer);
  document.getElementById('drawer-backdrop')?.addEventListener('click', closeMobileDrawer);
  document.getElementById('btn-ai-key-shortcut')?.addEventListener('click', () => {
    closeMobileDrawer();
    openSettingsDialog();
    setTimeout(() => document.getElementById('set-gemini-keys')?.focus(), 100);
  });

  // Dashboard recent underline tabs
  document.querySelectorAll('.utab[data-dash-tab]').forEach(tab => {
    tab.addEventListener('click', () => {
      dashTabFilter = tab.dataset.dashTab;
      document.querySelectorAll('.utab[data-dash-tab]').forEach(t => t.classList.toggle('active', t === tab));
      renderDashboard();
    });
  });

  // Global search (⌘K + Mobile search toggle + Instant jump)
  const gsInput = document.getElementById('global-search-input');
  const gsResults = document.getElementById('global-search-results');
  const gsWrap = document.querySelector('.global-search-wrap');

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      gsInput?.focus();
    }
  });

  document.getElementById('btn-mobile-search')?.addEventListener('click', () => {
    if (!gsWrap) return;
    gsWrap.classList.toggle('mobile-open');
    if (gsWrap.classList.contains('mobile-open')) gsInput?.focus();
    else if (gsResults) gsResults.hidden = true;
  });

  gsInput?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    if (!q || q.length < 2) {
      if (gsResults) gsResults.hidden = true;
      return;
    }
    const recHits = records.filter(r =>
      `${r.docNumber} ${r.billTo?.name || ''} ${r.billTo?.phone || ''}`.toLowerCase().includes(q)
    ).slice(0, 4);
    const custHits = customers.filter(c =>
      `${c.name} ${c.phone || ''} ${c.cityStatePin || ''}`.toLowerCase().includes(q)
    ).slice(0, 3);
    const prodHits = findMatchingProducts(q, products, 4);

    const htmlParts = [];
    recHits.forEach(r => {
      htmlParts.push(`<button type="button" class="search-option" data-gtype="record" data-gid="${escapeHtml(r.id)}"><div><div class="search-option-title">${escapeHtml(r.docNumber)} • ${escapeHtml(r.billTo?.name || '')}</div><div class="search-option-meta">${r.docType} • ${escapeHtml(r.date)}</div></div><span class="search-option-price">${formatMoney(computeTotals(r).grandTotal)}</span></button>`);
    });
    custHits.forEach(c => {
      htmlParts.push(`<button type="button" class="search-option" data-gtype="customer" data-gid="${escapeHtml(c.id)}"><div><div class="search-option-title">👤 ${escapeHtml(c.name)}</div><div class="search-option-meta">${escapeHtml(c.phone || c.cityStatePin || 'Party')}</div></div><span class="search-option-meta">Open</span></button>`);
    });
    prodHits.forEach(p => {
      htmlParts.push(`<button type="button" class="search-option" data-gtype="product" data-gid="${escapeHtml(p.id)}"><div><div class="search-option-title">🌶️ ${escapeHtml(p.name)}</div><div class="search-option-meta">${escapeHtml(p.category)}</div></div><span class="search-option-price">${formatMoney(p.rate)}</span></button>`);
    });

    if (gsResults) {
      gsResults.innerHTML = htmlParts.length ? htmlParts.join('') : `<div style="padding:10px 12px;color:#6e655e;font-size:12.5px;">No matching documents, parties, or spices.</div>`;
      gsResults.hidden = false;
    }
  });

  gsResults?.addEventListener('click', (e) => {
    const opt = e.target.closest('.search-option[data-gtype]');
    if (!opt) return;
    const { gtype, gid } = opt.dataset;
    if (gtype === 'record') {
      const rec = records.find(r => r.id === gid);
      if (rec) { loadDocIntoForm(rec); switchView('create'); }
    } else if (gtype === 'customer') {
      const cust = customers.find(c => c.id === gid);
      if (cust) { applyCustomerToForm(cust); switchView('create'); }
    } else if (gtype === 'product') {
      const prod = products.find(p => p.id === gid);
      if (prod) { addCatalogProductToDoc(prod); switchView('create'); }
    }
    gsInput.value = '';
    gsResults.hidden = true;
    gsWrap?.classList.remove('mobile-open');
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.global-search-wrap') && !e.target.closest('#btn-mobile-search')) {
      if (gsResults) gsResults.hidden = true;
    }
  });

  // Dashboard quick actions
  document.getElementById('btn-dash-new-pi')?.addEventListener('click', () => {
    loadDocIntoForm(createBlankDoc('PI'));
    switchView('create');
    switchMobilePane('editor');
  });
  document.getElementById('btn-dash-new-inv')?.addEventListener('click', () => {
    loadDocIntoForm(createBlankDoc('INVOICE'));
    switchView('create');
    switchMobilePane('editor');
  });
  document.getElementById('btn-dash-voice')?.addEventListener('click', () => {
    loadDocIntoForm(createBlankDoc(currentDoc.docType));
    switchView('create');
    switchMobilePane('editor');
    setTimeout(() => document.getElementById('voice-order-text')?.focus(), 80);
  });
  document.getElementById('btn-dash-view-all')?.addEventListener('click', () => switchView('records'));
  document.getElementById('dash-recent-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const rec = records.find(r => r.id === btn.dataset.id);
    if (!rec) return;
    if (btn.classList.contains('dash-open')) {
      loadDocIntoForm(rec);
      switchView('create');
      switchMobilePane('editor');
    } else if (btn.classList.contains('dash-pdf')) {
      openPrintDocument(rec, company, 'A4');
    }
  });

  // Doc type toggle
  document.getElementById('seg-pi')?.addEventListener('click', () => {
    if (currentDoc.docType === 'PI') return;
    currentDoc.docType = 'PI';
    if (!currentDoc.id) currentDoc.docNumber = peekNextDocNumber('PI');
    loadDocIntoForm(currentDoc);
  });
  document.getElementById('seg-inv')?.addEventListener('click', () => {
    if (currentDoc.docType === 'INVOICE') return;
    currentDoc.docType = 'INVOICE';
    if (!currentDoc.id) currentDoc.docNumber = peekNextDocNumber('INVOICE');
    loadDocIntoForm(currentDoc);
  });

  // Form scalar inputs -> live preview sync
  const scalarIds = [
    'f-doc-number', 'f-doc-date', 'f-po-number', 'f-valid-until',
    'bill-name', 'bill-company', 'bill-phone', 'bill-gstin',
    'bill-addr1', 'bill-addr2', 'bill-citypin', 'bill-country',
    'f-include-shipping', 'f-same-as-billing',
    'ship-name', 'ship-company', 'ship-phone', 'ship-addr1', 'ship-citypin', 'ship-country',
    'f-order-discount-title', 'f-order-discount', 'f-shipping-cost',
    'f-tax-mode', 'f-manual-tax', 'f-total-paid', 'f-total-refunded',
    'f-show-payment-lines', 'f-doc-note'
  ];
  scalarIds.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', syncFormScalarsToDoc);
    el.addEventListener('change', syncFormScalarsToDoc);
  });

  // Saved customer picker (instant clickable dropdown + typing filter)
  const custSearchEl = document.getElementById('f-customer-search');
  const custDropEl = document.getElementById('customer-search-dropdown');

  const renderCustomerDropdown = (query = '') => {
    if (!custDropEl) return;
    const q = query.toLowerCase().trim();
    const list = customers.filter(c =>
      !q || `${c.name} ${c.company || ''} ${c.phone || ''} ${c.cityStatePin || ''}`.toLowerCase().includes(q)
    ).slice(0, 10);

    if (!list.length) {
      custDropEl.innerHTML = `<div style="padding:10px 12px;color:#6e655e;font-size:12.5px;">${customers.length ? 'No matching party found.' : 'No saved parties yet — enter Party Name below and save!'}</div>`;
    } else {
      custDropEl.innerHTML = list.map(c => {
        const rateCount = Object.keys(getRatesForCustomer(c.id)).length;
        return `
          <button type="button" class="search-option" data-cid="${escapeHtml(c.id)}">
            <div>
              <div class="search-option-title">${escapeHtml(c.name)}</div>
              <div class="search-option-meta">${escapeHtml(c.phone || c.cityStatePin || 'Saved party')}</div>
            </div>
            ${rateCount ? `<span class="badge badge-custom">${rateCount} rates</span>` : ''}
          </button>`;
      }).join('');
    }
    custDropEl.hidden = false;
  };

  custSearchEl?.addEventListener('focus', () => renderCustomerDropdown(custSearchEl.value));
  custSearchEl?.addEventListener('input', (e) => renderCustomerDropdown(e.target.value));
  custSearchEl?.addEventListener('change', (e) => {
    const val = e.target.value.trim();
    if (!val) return;
    const match = matchCustomerFromList(val, customers);
    if (match) {
      applyCustomerToForm(match);
      if (custDropEl) custDropEl.hidden = true;
      showToast(`Loaded ${match.name}`, 'success');
    }
  });
  custDropEl?.addEventListener('click', (e) => {
    const opt = e.target.closest('.search-option[data-cid]');
    if (!opt) return;
    const cust = customers.find(c => c.id === opt.dataset.cid);
    if (cust) {
      applyCustomerToForm(cust);
      custSearchEl.value = '';
      custDropEl.hidden = true;
      showToast(`Loaded ${cust.name}`, 'success');
    }
  });

  // Product search dropdown (in Create view)
  const prodSearchEl = document.getElementById('f-product-search');
  const prodResultsEl = document.getElementById('product-search-results');

  prodSearchEl?.addEventListener('input', (e) => {
    const q = e.target.value.trim();
    if (q.length < 2) {
      prodResultsEl.hidden = true;
      return;
    }
    const matches = findMatchingProducts(q, products, 12);
    if (!matches.length) {
      prodResultsEl.innerHTML = `<div style="padding:10px 12px;color:#6b7280;font-size:12.5px;">No catalog match. Click "+ Custom Item" to add manually.</div>`;
      prodResultsEl.hidden = false;
      return;
    }
    prodResultsEl.innerHTML = matches.map(m => {
      const custom = activeCustomerId ? getCustomRateForCustomerProduct(activeCustomerId, m.id) : null;
      return `
        <button type="button" class="search-option" data-pid="${escapeHtml(m.id)}">
          <div>
            <div class="search-option-title">${escapeHtml(m.name)}</div>
            <div class="search-option-meta">${escapeHtml(m.category)} • ${escapeHtml(m.unit)}</div>
          </div>
          <div class="search-option-price">
            ${custom ? `<span class="badge badge-custom" style="margin-right:4px;">Party</span>` : ''}
            ${formatMoney(custom ? custom.rate : m.rate)}
          </div>
        </button>
      `;
    }).join('');
    prodResultsEl.hidden = false;
  });

  prodResultsEl?.addEventListener('click', (e) => {
    const opt = e.target.closest('.search-option[data-pid]');
    if (!opt) return;
    const prod = products.find(p => p.id === opt.dataset.pid);
    if (prod) {
      addCatalogProductToDoc(prod);
      prodSearchEl.value = '';
      prodResultsEl.hidden = true;
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.product-adder')) {
      if (prodResultsEl) prodResultsEl.hidden = true;
    }
    if (!e.target.closest('.customer-picker-wrap')) {
      if (custDropEl) custDropEl.hidden = true;
    }
    if (!e.target.closest('.rate-add-box')) {
      const prRes = document.getElementById('pr-product-results');
      if (prRes) prRes.hidden = true;
    }
  });

  document.getElementById('btn-add-custom-item')?.addEventListener('click', addBlankCustomItem);

  // Delegated line-item editing
  const linesCont = document.getElementById('line-items-container');
  linesCont?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    if (isNaN(idx) || !currentDoc.items[idx]) return;
    const item = currentDoc.items[idx];
    if (e.target.classList.contains('li-title')) item.title = e.target.value;
    else if (e.target.classList.contains('li-qty')) item.qty = Number(e.target.value) || 0;
    else if (e.target.classList.contains('li-unit')) item.unit = e.target.value;
    else if (e.target.classList.contains('li-rate')) {
      item.rate = Number(e.target.value) || 0;
      item.isCustomRate = false;
    }
    else if (e.target.classList.contains('li-disc')) item.discountAmount = Number(e.target.value) || 0;

    // Update line total text without destroying focus
    const card = e.target.closest('.line-item-card');
    if (card) {
      const totals = computeTotals(currentDoc);
      const lineTotal = totals.computedItems[idx]?.finalLine ?? 0;
      const strong = card.querySelector('.line-item-extras strong');
      if (strong) strong.textContent = `Line Total: ${formatMoney(lineTotal)}`;
    }
    refreshLivePreview();
  });

  linesCont?.addEventListener('change', (e) => {
    const idx = Number(e.target.dataset.idx);
    if (isNaN(idx) || !currentDoc.items[idx]) return;
    if (e.target.classList.contains('li-candidate-select')) {
      const prod = products.find(p => p.id === e.target.value);
      if (prod) {
        const custRate = activeCustomerId ? getCustomRateForCustomerProduct(activeCustomerId, prod.id) : null;
        currentDoc.items[idx].productId = prod.id;
        currentDoc.items[idx].title = prod.name;
        currentDoc.items[idx].catalogRate = prod.rate;
        currentDoc.items[idx].rate = custRate ? custRate.rate : prod.rate;
        currentDoc.items[idx].isCustomRate = !!custRate;
        currentDoc.items[idx].ambiguous = false;
        renderLineItems();
        refreshLivePreview();
      }
    } else if (e.target.classList.contains('li-rate')) {
      currentDoc.items[idx].rate = Number(e.target.value) || 0;
      currentDoc.items[idx].isCustomRate = false;
      renderLineItems();
      refreshLivePreview();
    }
  });

  linesCont?.addEventListener('click', async (e) => {
    const decBtn = e.target.closest('.li-qty-dec');
    if (decBtn) {
      const idx = Number(decBtn.dataset.idx);
      const item = currentDoc.items[idx];
      if (item) {
        item.qty = Math.max(0.5, Math.round(((Number(item.qty) || 1) - 1) * 100) / 100);
        renderLineItems();
        refreshLivePreview();
      }
      return;
    }
    const incBtn = e.target.closest('.li-qty-inc');
    if (incBtn) {
      const idx = Number(incBtn.dataset.idx);
      const item = currentDoc.items[idx];
      if (item) {
        item.qty = Math.round(((Number(item.qty) || 0) + 1) * 100) / 100;
        renderLineItems();
        refreshLivePreview();
      }
      return;
    }

    const remBtn = e.target.closest('.li-remove');
    if (remBtn) {
      const idx = Number(remBtn.dataset.idx);
      currentDoc.items.splice(idx, 1);
      renderLineItems();
      refreshLivePreview();
      return;
    }

    const rememberBtn = e.target.closest('.li-remember');
    if (rememberBtn) {
      const idx = Number(rememberBtn.dataset.idx);
      const item = currentDoc.items[idx];
      if (!item || !item.productId) return;

      const partyName = document.getElementById('bill-name')?.value.trim();
      if (!partyName) {
        showToast('Pehle Party / Customer Name fill karo', 'error');
        document.getElementById('bill-name')?.focus();
        return;
      }
      // Ensure customer exists in DB first
      if (!activeCustomerId) {
        syncFormScalarsToDoc();
        const savedCust = await saveCustomer(currentDoc.billTo);
        activeCustomerId = savedCust.id;
        currentDoc.customerId = savedCust.id;
        customers = getAllCustomers();
        populateCustomersDatalist();
        updateMatchedCustomerBanner();
        updateCountsAndBadges();
      }
      await setCustomRateForCustomerProduct(activeCustomerId, item.productId, item.title, item.rate, item.catalogRate);
      item.isCustomRate = true;
      renderLineItems();
      showToast(`Saved ₹${item.rate} rate for ${partyName}!`, 'success');
    }
  });

  // Transactions
  document.getElementById('btn-add-tx')?.addEventListener('click', () => {
    currentDoc.transactions.push({ gateway: 'UPI', amount: 0, kind: 'sale', status: 'success' });
    renderTxRows();
    refreshLivePreview();
  });

  const txCont = document.getElementById('tx-rows-container');
  txCont?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.idx);
    if (isNaN(idx) || !currentDoc.transactions[idx]) return;
    if (e.target.classList.contains('tx-gateway')) currentDoc.transactions[idx].gateway = e.target.value;
    else if (e.target.classList.contains('tx-amount')) currentDoc.transactions[idx].amount = Number(e.target.value) || 0;
    refreshLivePreview();
  });
  txCont?.addEventListener('change', (e) => {
    const idx = Number(e.target.dataset.idx);
    if (isNaN(idx) || !currentDoc.transactions[idx]) return;
    if (e.target.classList.contains('tx-kind')) currentDoc.transactions[idx].kind = e.target.value;
    else if (e.target.classList.contains('tx-status')) currentDoc.transactions[idx].status = e.target.value;
    refreshLivePreview();
  });
  txCont?.addEventListener('click', (e) => {
    const btn = e.target.closest('.tx-remove');
    if (!btn) return;
    currentDoc.transactions.splice(Number(btn.dataset.idx), 1);
    renderTxRows();
    refreshLivePreview();
  });

  // Voice Controls
  document.getElementById('btn-mic-record')?.addEventListener('click', handleMicButtonClick);
  document.getElementById('btn-ai-parse-text')?.addEventListener('click', handleTextParseClick);

  // Save, Print, WhatsApp, Convert
  document.getElementById('doc-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await persistCurrentDocument();
  });

  const handlePrint = async (size) => {
    syncFormScalarsToDoc();
    openPrintDocument(currentDoc, company, size);
  };
  document.getElementById('btn-print-a4')?.addEventListener('click', () => handlePrint('A4'));
  document.getElementById('btn-full-print')?.addEventListener('click', () => handlePrint('A4'));

  document.getElementById('btn-zoom-out')?.addEventListener('click', () => setPreviewScale(previewScale - 0.1));
  document.getElementById('btn-zoom-in')?.addEventListener('click', () => setPreviewScale(previewScale + 0.1));
  document.getElementById('btn-zoom-reset')?.addEventListener('click', () => setPreviewScale(1));
  document.getElementById('btn-expand-preview')?.addEventListener('click', () => {
    refreshLivePreview();
    openDialog('dialog-preview-full');
  });

  document.getElementById('btn-whatsapp-share')?.addEventListener('click', () => {
    syncFormScalarsToDoc();
    let phoneInput = currentDoc.billTo?.phone || '';
    if (!normalizeWhatsAppPhone(phoneInput)) {
      const entered = prompt('Customer WhatsApp number daalo (e.g. 9876543210):', '');
      if (!entered) return;
      phoneInput = entered.trim();
      const phoneEl = document.getElementById('bill-phone');
      if (phoneEl) {
        phoneEl.value = phoneInput;
        syncFormScalarsToDoc();
      }
    }
    const waPhone = normalizeWhatsAppPhone(phoneInput);
    if (!waPhone) {
      showToast('Valid mobile number enter karo', 'error');
      return;
    }
    const txt = buildWhatsAppShareText(currentDoc, company);
    window.open(`https://wa.me/${waPhone}?text=${encodeURIComponent(txt)}`, '_blank', 'noopener');
  });

  document.getElementById('btn-whatsapp-owner')?.addEventListener('click', () => {
    syncFormScalarsToDoc();
    const txt = buildWhatsAppShareText(currentDoc, company);
    window.open(`https://wa.me/${OWNER_WHATSAPP_NUMBER}?text=${encodeURIComponent(txt)}`, '_blank', 'noopener');
  });

  document.getElementById('btn-convert-invoice')?.addEventListener('click', () => {
    syncFormScalarsToDoc();
    const converted = {
      ...JSON.parse(JSON.stringify(currentDoc)),
      id: null,
      docType: 'INVOICE',
      docNumber: peekNextDocNumber('INVOICE'),
      date: todayISO(),
      poNumber: currentDoc.poNumber || currentDoc.docNumber,
      status: 'Active'
    };
    loadDocIntoForm(converted);
    showToast(`Converted to Invoice ${converted.docNumber} — click Save Record!`, 'success');
  });

  // Records View Events
  document.getElementById('records-search')?.addEventListener('input', (e) => {
    recordSearchQuery = e.target.value;
    renderRecordsTable();
  });
  document.querySelectorAll('.chip[data-rec-filter]').forEach(ch => {
    ch.addEventListener('click', () => {
      recordFilterType = ch.dataset.recFilter;
      document.querySelectorAll('.chip[data-rec-filter]').forEach(x => x.classList.toggle('active', x === ch));
      renderRecordsTable();
    });
  });
  document.getElementById('btn-export-records-xlsx')?.addEventListener('click', exportRecordsExcel);

  document.getElementById('records-tbody')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const rec = records.find(r => r.id === btn.dataset.id);
    if (!rec) return;

    if (btn.classList.contains('rec-open')) {
      loadDocIntoForm(rec);
      switchView('create');
      switchMobilePane('editor');
    } else if (btn.classList.contains('rec-print')) {
      openPrintDocument(rec, company, 'A4');
    } else if (btn.classList.contains('rec-convert')) {
      const converted = {
        ...JSON.parse(JSON.stringify(rec)),
        id: null,
        docType: 'INVOICE',
        docNumber: peekNextDocNumber('INVOICE'),
        date: todayISO(),
        poNumber: rec.poNumber || rec.docNumber,
        status: 'Active'
      };
      loadDocIntoForm(converted);
      switchView('create');
      showToast('Converted PI → Invoice. Review & Save!', 'success');
    } else if (btn.classList.contains('rec-void')) {
      const reason = prompt(`Void ${rec.docNumber}? Reason:`, 'Cancelled');
      if (reason === null) return;
      await voidDocumentRecord(rec.id, reason || 'Cancelled');
      records = getAllRecords();
      renderRecordsTable();
      updateCountsAndBadges();
      showToast(`${rec.docNumber} marked Void`, 'success');
    }
  });

  // Customers View Events
  document.getElementById('customers-search')?.addEventListener('input', (e) => {
    customerSearchQuery = e.target.value;
    renderCustomersTable();
  });
  document.getElementById('btn-new-customer')?.addEventListener('click', () => {
    document.getElementById('customer-modal-form').reset();
    document.getElementById('cm-id').value = '';
    document.getElementById('cm-country').value = 'India';
    openDialog('dialog-customer');
  });
  document.getElementById('customer-modal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const g = id => document.getElementById(id).value;
    await saveCustomer({
      id: g('cm-id') || undefined,
      name: g('cm-name'),
      company: g('cm-company'),
      phone: g('cm-phone'),
      gstin: g('cm-gstin'),
      addressLine1: g('cm-addr1'),
      cityStatePin: g('cm-citypin'),
      country: g('cm-country') || 'India'
    });
    customers = getAllCustomers();
    populateCustomersDatalist();
    renderCustomersTable();
    updateCountsAndBadges();
    closeDialog('dialog-customer');
    showToast('Customer saved!', 'success');
  });

  document.getElementById('customers-tbody')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const cust = customers.find(c => c.id === btn.dataset.id);
    if (!cust) return;
    if (btn.classList.contains('cust-rates')) {
      openPartyRatesDialog(cust.id);
    } else if (btn.classList.contains('cust-edit')) {
      const s = (id, v) => { document.getElementById(id).value = v || ''; };
      s('cm-id', cust.id);
      s('cm-name', cust.name);
      s('cm-company', cust.company);
      s('cm-phone', cust.phone);
      s('cm-gstin', cust.gstin);
      s('cm-addr1', cust.addressLine1);
      s('cm-citypin', cust.cityStatePin);
      s('cm-country', cust.country || 'India');
      openDialog('dialog-customer');
    } else if (btn.classList.contains('cust-use')) {
      applyCustomerToForm(cust);
      switchView('create');
      switchMobilePane('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  // Party Rates Modal Search & Save
  const prSearch = document.getElementById('pr-product-search');
  const prResults = document.getElementById('pr-product-results');
  prSearch?.addEventListener('input', (e) => {
    const q = e.target.value.trim();
    if (q.length < 2) { prResults.hidden = true; return; }
    const matches = findMatchingProducts(q, products, 10);
    prResults.innerHTML = matches.map(m => `
      <button type="button" class="search-option" data-pid="${escapeHtml(m.id)}">
        <div class="search-option-title">${escapeHtml(m.name)}</div>
        <div class="search-option-price">${formatMoney(m.rate)}</div>
      </button>
    `).join('');
    prResults.hidden = !matches.length;
  });
  prResults?.addEventListener('click', (e) => {
    const opt = e.target.closest('.search-option[data-pid]');
    if (!opt) return;
    const prod = products.find(p => p.id === opt.dataset.pid);
    if (prod) {
      selectedPartyRateProduct = prod;
      prSearch.value = prod.name;
      document.getElementById('pr-custom-rate').value = prod.rate;
      prResults.hidden = true;
    }
  });
  document.getElementById('btn-save-party-rate')?.addEventListener('click', async () => {
    if (!activePartyRatesCustomerId || !selectedPartyRateProduct) {
      showToast('Pehle dropdown se product select karo', 'error');
      return;
    }
    const rate = Number(document.getElementById('pr-custom-rate').value);
    if (isNaN(rate) || rate < 0) {
      showToast('Valid rate enter karo', 'error');
      return;
    }
    await setCustomRateForCustomerProduct(
      activePartyRatesCustomerId,
      selectedPartyRateProduct.id,
      selectedPartyRateProduct.name,
      rate,
      selectedPartyRateProduct.rate
    );
    renderPartyRatesTable();
    renderCustomersTable();
    showToast('Party custom rate saved!', 'success');
  });
  document.getElementById('party-rates-tbody')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('.pr-del');
    if (!btn || !activePartyRatesCustomerId) return;
    await removeCustomRateForCustomerProduct(activePartyRatesCustomerId, btn.dataset.pid);
    renderPartyRatesTable();
    renderCustomersTable();
    showToast('Removed custom rate', 'success');
  });

  // Products View Events
  document.getElementById('products-search')?.addEventListener('input', (e) => {
    productSearchQuery = e.target.value;
    renderProductsTable();
  });
  document.getElementById('products-category-filter')?.addEventListener('change', (e) => {
    productCategoryFilter = e.target.value;
    renderProductsTable();
  });
  document.getElementById('btn-new-product')?.addEventListener('click', () => {
    document.getElementById('product-modal-form').reset();
    document.getElementById('pm-id').value = '';
    document.getElementById('pm-unit').value = 'kg';
    document.getElementById('pm-gst').value = 5;
    openDialog('dialog-product');
  });
  document.getElementById('product-modal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const g = id => document.getElementById(id).value;
    await saveProduct({
      id: g('pm-id') || undefined,
      name: g('pm-name'),
      category: g('pm-category'),
      unit: g('pm-unit'),
      rate: Number(g('pm-rate')) || 0,
      gst: Number(g('pm-gst')) || 5
    });
    products = getAllProducts(true);
    populateProductCategories();
    renderProductsTable();
    updateCountsAndBadges();
    closeDialog('dialog-product');
    showToast('Product saved!', 'success');
  });
  document.getElementById('products-tbody')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const prod = products.find(p => p.id === btn.dataset.id);
    if (!prod) return;
    if (btn.classList.contains('prod-edit')) {
      document.getElementById('pm-id').value = prod.id;
      document.getElementById('pm-name').value = prod.name;
      document.getElementById('pm-category').value = prod.category || '';
      document.getElementById('pm-unit').value = prod.unit || 'kg';
      document.getElementById('pm-rate').value = prod.rate ?? 0;
      document.getElementById('pm-gst').value = prod.gst ?? 5;
      openDialog('dialog-product');
    } else if (btn.classList.contains('prod-add-bill')) {
      addCatalogProductToDoc(prod);
      switchView('create');
      switchMobilePane('editor');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast(`Added ${prod.name}`, 'success');
    }
  });

  document.getElementById('btn-bulk-import-products')?.addEventListener('click', () => {
    document.getElementById('products-excel-input')?.click();
  });
  document.getElementById('products-excel-input')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) handleProductsExcelImport(e.target.files[0]);
    e.target.value = '';
  });

  // Settings Modal Events
  document.getElementById('btn-save-company-settings')?.addEventListener('click', async () => {
    const g = id => document.getElementById(id)?.value?.trim() ?? '';
    company = await saveCompanySettings({
      shopName: g('set-shop-name') || '365 Spicery',
      legalName: g('set-legal-name') || 'L. V. SPICES',
      phone: g('set-phone'),
      email: g('set-email') || '365@365spicery.com',
      addressLine1: g('set-addr1'),
      addressLine2: g('set-addr2'),
      cityStatePin: g('set-citypin'),
      gstin: g('set-gstin'),
      bankName: g('set-bank-name'),
      bankAccountNo: g('set-bank-ac'),
      bankIfsc: g('set-bank-ifsc'),
      upiId: g('set-upi'),
      piTerms: document.getElementById('set-pi-terms')?.value || ''
    });
    refreshLivePreview();
    showToast('Company details saved!', 'success');
  });

  document.getElementById('btn-connect-firebase')?.addEventListener('click', async () => {
    try {
      const raw = document.getElementById('set-firebase-json').value.trim();
      const parsed = JSON.parse(raw);
      if (!parsed.apiKey || !parsed.projectId) throw new Error('apiKey and projectId required');
      saveFirebaseConfigToStorage(parsed);
      const ok = await syncWithCloud(() => {
        records = getAllRecords();
        customers = getAllCustomers();
        products = getAllProducts(true);
        updateCountsAndBadges();
        renderRecordsTable();
        renderCustomersTable();
      });
      showToast(ok ? `Connected to ${parsed.projectId}!` : 'Saved config, check Firestore rules', ok ? 'success' : 'error');
    } catch (err) {
      showToast(`Invalid Firebase JSON: ${err.message}`, 'error');
    }
  });

  document.getElementById('btn-clear-firebase')?.addEventListener('click', async () => {
    saveFirebaseConfigToStorage(null);
    document.getElementById('set-firebase-json').value = '';
    await syncWithCloud();
    showToast('Disconnected Firebase (Local Mode active)', 'success');
  });

  document.getElementById('btn-save-gemini-keys')?.addEventListener('click', () => {
    const raw = document.getElementById('set-gemini-keys').value;
    const list = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    saveCustomGeminiKeys(list);
    updateCountsAndBadges();
    showToast(`Saved ${list.length} custom AI key(s)`, 'success');
  });

  document.getElementById('btn-download-backup')?.addEventListener('click', () => {
    const blob = new Blob([exportFullBackupJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `365_Spicery_PI_Backup_${todayISO()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Full backup downloaded!', 'success');
  });

  document.getElementById('btn-trigger-restore')?.addEventListener('click', () => {
    document.getElementById('restore-backup-input')?.click();
  });
  document.getElementById('restore-backup-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      restoreFullBackupJson(txt);
      company = getCompanySettings();
      products = getAllProducts(true);
      customers = getAllCustomers();
      records = getAllRecords();
      populateCustomersDatalist();
      populateProductCategories();
      updateCountsAndBadges();
      loadDocIntoForm(createBlankDoc(currentDoc.docType));
      showToast('Backup restored successfully!', 'success');
    } catch (err) {
      showToast(err.message || 'Restore failed', 'error');
    }
    e.target.value = '';
  });
}

// ── BOOTSTRAP ──────────────────────────────────────────────────────────────────
async function init() {
  injectTemplateStyleOnce();
  installDialogLightDismissFallback();

  onCloudStatusChange((isConn, projectId) => {
    const pill = document.getElementById('cloud-status-pill');
    const txt = document.getElementById('cloud-status-text');
    if (pill) pill.className = `footer-status-btn ${isConn ? 'online' : 'offline'}`;
    if (txt) txt.textContent = isConn ? `Cloud (${projectId})` : 'Saved locally';
  });

  populateCustomersDatalist();
  populateProductCategories();
  updateCountsAndBadges();
  loadDocIntoForm(createBlankDoc('INVOICE'));
  renderDashboard();
  wireEvents();

  checkCloudAiAvailability().then(info => {
    cloudAiInfo = info;
    updateCountsAndBadges();
  });

  // Attempt Firebase sync if already configured
  await syncWithCloud((what) => {
    records = getAllRecords();
    customers = getAllCustomers();
    if (what === 'products' || what === 'all') products = getAllProducts(true);
    populateCustomersDatalist();
    updateCountsAndBadges();
    if (document.getElementById('view-records')?.classList.contains('active')) renderRecordsTable();
    if (document.getElementById('view-customers')?.classList.contains('active')) renderCustomersTable();
  });
}

document.addEventListener('DOMContentLoaded', init);
