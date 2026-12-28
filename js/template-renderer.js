// template-renderer.js — Pixel-exact Invoice & Proforma Invoice Renderer
// Matches the 365 Spicery / L. V. SPICES Shopify Order Printer layout + matching PI layout

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatMoney(val) {
  const num = Number(val) || 0;
  const neg = num < 0;
  const abs = Math.abs(num);
  const formatted = abs.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  return `${neg ? '-' : ''}₹ ${formatted}`;
}

export function formatDisplayDate(isoDate) {
  if (!isoDate) return '';
  const d = new Date(isoDate + 'T00:00:00');
  if (isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  });
}

export function computeTotals(docData) {
  const items = Array.isArray(docData.items) ? docData.items : [];
  let subtotal = 0;
  let lineDiscountTotal = 0;
  let computedTax = 0;

  const computedItems = items.map(item => {
    const qty = Math.max(0, Number(item.qty) || 0);
    const rate = Math.max(0, Number(item.rate) || 0);
    const origRate = item.originalRate !== undefined && item.originalRate !== '' ? Math.max(0, Number(item.originalRate) || 0) : rate;
    const discPerLine = Math.max(0, Number(item.discountAmount) || 0);

    const originalLineTotal = Math.round(qty * origRate * 100) / 100;
    const grossLine = Math.round(qty * rate * 100) / 100;
    const finalLine = Math.max(0, Math.round((grossLine - discPerLine) * 100) / 100);

    subtotal += finalLine;
    if (discPerLine > 0) lineDiscountTotal += discPerLine;

    const gstPct = Math.max(0, Number(item.gstPercent) || 0);
    if (docData.taxMode === 'exclusive') {
      computedTax += (finalLine * gstPct) / 100;
    }

    return {
      ...item,
      qty,
      rate,
      origRate,
      discPerLine,
      originalLineTotal,
      finalLine,
      hasStrike: originalLineTotal > finalLine
    };
  });

  subtotal = Math.round(subtotal * 100) / 100;
  const orderDiscount = Math.max(0, Number(docData.orderDiscount) || 0);
  const discountedSubtotal = Math.max(0, subtotal - orderDiscount);

  let taxAmount = 0;
  if (docData.taxMode === 'manual') {
    taxAmount = Math.max(0, Number(docData.manualTax) || 0);
  } else if (docData.taxMode === 'exclusive') {
    // Scale proportionally if orderDiscount applies
    const ratio = subtotal > 0 ? discountedSubtotal / subtotal : 1;
    taxAmount = Math.round(computedTax * ratio * 100) / 100;
  } else {
    taxAmount = 0;
  }

  const shippingAmount = Math.max(0, Number(docData.shippingCost) || 0);
  const shippingDisplay = shippingAmount < 1 ? 0 : shippingAmount;
  const grandTotal = Math.round((discountedSubtotal + taxAmount + shippingDisplay) * 100) / 100;
  const totalPaid = Math.max(0, Number(docData.totalPaid) || 0);
  const totalRefunded = Math.max(0, Number(docData.totalRefunded) || 0);
  const outstandingAmount = Math.round((grandTotal - totalPaid - totalRefunded) * 100) / 100;

  return {
    computedItems,
    subtotal,
    orderDiscount,
    taxAmount,
    shippingAmount: shippingDisplay,
    isFreeShipping: shippingAmount < 1,
    grandTotal,
    totalPaid,
    totalRefunded,
    outstandingAmount
  };
}

function renderAddressLines(addr) {
  if (!addr) return '';
  const name = String(addr.name || '').trim();
  const company = String(addr.company || '').trim();
  const lines = [
    name,
    (company && company.toLowerCase() !== name.toLowerCase()) ? company : '',
    addr.addressLine1,
    addr.addressLine2,
    addr.cityStatePin,
    addr.country
  ].map(v => String(v || '').trim()).filter(Boolean);

  return lines.map(l => escapeHtml(l)).join('<br />');
}

export const DOCUMENT_TEMPLATE_CSS = `
  .doc-sheet {
    --font-size: 11px;
    --font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;
    --h1-font-size: 1.25rem;
    --h2-font-size: 0.75rem;
    --h3-font-size: 0.75rem;
    --table-border-color: #e3e3e3;
    --table-tfoot-border-color: #000;
    --table-cell-padding: 0.5em;
    --hr-color: #000;
    font-size: var(--font-size);
    line-height: normal;
    color: #111111;
    background: #ffffff;
    font-family: var(--font-family);
    width: 100%;
    box-sizing: border-box;
  }
  .doc-sheet h1 { font-size: var(--h1-font-size); margin: 0; font-weight: 700; color: #000; }
  .doc-sheet h2, .doc-sheet h3 { font-weight: bold; color: #000; }
  .doc-sheet h2, .doc-sheet h3, .doc-sheet p { margin: 1rem 0 0.5rem 0; }
  .doc-sheet h2 { font-size: var(--h2-font-size); }
  .doc-sheet h3 { font-size: var(--h3-font-size); }
  .doc-sheet .address p { margin: 0; }
  .doc-sheet b, .doc-sheet strong { font-weight: bold; }
  .doc-sheet .columns {
    display: grid;
    grid-auto-columns: minmax(0, 1fr);
    grid-auto-flow: column;
    gap: 12px;
    word-break: break-word;
  }
  .doc-sheet hr {
    clear: both;
    overflow: hidden;
    margin: 1.5em 0;
    border: 0;
    border-top: 1px solid var(--hr-color);
  }
  .doc-sheet .subduedText { color: #616161; }
  .doc-sheet table, .doc-sheet td, .doc-sheet th {
    border-spacing: 0;
    border-collapse: collapse;
    font-size: 1em;
  }
  .doc-sheet .table-tabular {
    border: 1px solid var(--table-border-color);
    margin: 0;
    width: 100%;
    border-spacing: 0;
    border-collapse: collapse;
  }
  .doc-sheet .table-tabular th, .doc-sheet .table-tabular td {
    padding: var(--table-cell-padding);
    vertical-align: top;
  }
  .doc-sheet .table-tabular th {
    text-align: left;
    border-bottom: 1px solid var(--table-border-color);
    font-weight: 700;
    background: #ffffff;
    color: #000;
  }
  .doc-sheet .table-tabular td {
    border-bottom: 1px solid var(--table-border-color);
  }
  .doc-sheet .pi-bank-box {
    margin-top: 1.25em;
    padding: 0.75em;
    border: 1px solid var(--table-border-color);
    background: #fafafa;
  }
  .doc-sheet .void-watermark {
    display: inline-block;
    border: 2px solid #dc2626;
    color: #dc2626;
    padding: 2px 8px;
    font-weight: 800;
    font-size: 10px;
    letter-spacing: 0.08em;
    margin-left: 8px;
    vertical-align: middle;
  }
  @media (max-width: 480px) {
    .doc-sheet .columns-addresses {
      grid-auto-flow: row;
      grid-template-columns: 1fr;
    }
  }
`;

export function renderDocumentHtml(docData, company) {
  const isPI = docData.docType === 'PI';
  const title = isPI ? 'Proforma Invoice' : 'Invoice';
  const numLabel = isPI ? `PI ${escapeHtml(docData.docNumber || 'PI-1001')}` : `Order ${escapeHtml(docData.docNumber || '#10001')}`;
  const totals = computeTotals(docData);

  const fromHtml = [
    company.shopName,
    company.legalName,
    company.addressLine1,
    company.addressLine2,
    company.cityStatePin,
    company.country,
    company.phone,
    company.gstin ? `GSTIN: ${company.gstin}` : ''
  ].map(v => String(v || '').trim()).filter(Boolean).map(escapeHtml).join('<br />');

  const billHtml = renderAddressLines(docData.billTo);
  const shipSource = docData.sameAsBilling ? docData.billTo : docData.shipTo;
  const shipHtml = renderAddressLines(shipSource);

  const showShippingAddress = !!(docData.includeShipping !== false && shipHtml);
  const showPaymentSummary = isPI
    ? (totals.totalPaid > 0 || docData.showPaymentLines)
    : (docData.showPaymentLines || totals.totalPaid !== totals.grandTotal);

  const itemRowsHtml = totals.computedItems.length
    ? totals.computedItems.map(item => {
        const qtyLabel = item.unit ? `${item.qty} ${escapeHtml(item.unit)}` : `${item.qty}`;
        const rateHint = item.qty > 0 && item.unit
          ? `<span class="subduedText" style="font-size: 0.9em;"> (${formatMoney(item.rate)}/${escapeHtml(item.unit)})</span>`
          : '';
        const discountHtml = item.discPerLine > 0
          ? `<span class="subduedText"><br />${escapeHtml(item.discountTitle || 'Discount')} (-${formatMoney(item.discPerLine)})</span>`
          : '';

        return `
          <tr>
            <td style="white-space: nowrap;">${qtyLabel}</td>
            <td>${escapeHtml(item.title || 'Unnamed Item')}${rateHint}${discountHtml}</td>
            <td style="text-align: right; white-space: nowrap;">
              ${item.hasStrike ? `<span class="subduedText"><s>${formatMoney(item.originalLineTotal)}</s></span> ` : ''}
              ${formatMoney(item.finalLine)}
            </td>
          </tr>
        `;
      }).join('')
    : `
      <tr>
        <td colspan="3" class="subduedText" style="text-align: center; padding: 1.5em;">
          No items added yet. Use the form or Voice AI to add items.
        </td>
      </tr>
    `;

  const transactions = Array.isArray(docData.transactions)
    ? docData.transactions.filter(t => t && (t.gateway || t.amount))
    : [];

  const bankConfigured = isPI && (company.bankName || company.bankAccountNo || company.upiId);

  return `
    <div class="doc-sheet">
      <div class="columns">
        <div>
          <h1>${title}${docData.status === 'Void' ? '<span class="void-watermark">VOID / CANCELLED</span>' : ''}</h1>
        </div>
        <div>
          <p style="text-align: right; margin: 0;">
            ${numLabel}<br />
            ${docData.poNumber ? `PO # ${escapeHtml(docData.poNumber)}<br />` : ''}
            ${isPI && docData.validUntil ? `Valid Until: ${escapeHtml(formatDisplayDate(docData.validUntil))}<br />` : ''}
            ${escapeHtml(formatDisplayDate(docData.date))}
          </p>
        </div>
      </div>

      <div class="columns columns-addresses" style="margin-top: 1.5em;">
        <div class="address">
          <strong>From</strong><br />
          ${fromHtml}
        </div>
        ${billHtml ? `
          <div class="address">
            <strong>Bill to</strong><br />
            ${billHtml}
            ${docData.billTo?.phone ? `<br />${escapeHtml(docData.billTo.phone)}` : ''}
            ${docData.billTo?.gstin ? `<br />GSTIN: ${escapeHtml(docData.billTo.gstin)}` : ''}
          </div>
        ` : ''}
        ${showShippingAddress ? `
          <div class="address">
            <strong>Ship to</strong><br />
            ${shipHtml}
            ${shipSource?.phone ? `<br />${escapeHtml(shipSource.phone)}` : ''}
          </div>
        ` : ''}
      </div>

      <hr />
      <h2>Order Details</h2>
      <table class="table-tabular" style="margin: 1em 0 0 0;">
        <thead>
          <tr>
            <th style="width: 15%;">Qty</th>
            <th>Item</th>
            <th style="text-align: right; width: 28%;">Price</th>
          </tr>
        </thead>
        <tbody>
          ${itemRowsHtml}
          <tr>
            <td colspan="2" style="text-align: right;">Subtotal</td>
            <td style="text-align: right;">${formatMoney(totals.subtotal)}</td>
          </tr>
          ${totals.orderDiscount > 0 ? `
            <tr>
              <td colspan="2" style="text-align: right;"><span class="subduedText">${escapeHtml(docData.orderDiscountTitle || 'DISCOUNT')}</span></td>
              <td style="text-align: right;">-${formatMoney(totals.orderDiscount)}</td>
            </tr>
          ` : ''}
          <tr>
            <td colspan="2" style="text-align: right;">Tax${docData.taxMode === 'exclusive' ? ' (GST)' : ''}</td>
            <td style="text-align: right;">${formatMoney(totals.taxAmount)}</td>
          </tr>
          ${docData.includeShipping !== false ? `
            <tr>
              <td colspan="2" style="text-align: right;">Shipping</td>
              <td style="text-align: right;">${totals.isFreeShipping ? 'FREE' : formatMoney(totals.shippingAmount)}</td>
            </tr>
          ` : ''}
          <tr>
            <td colspan="2" style="text-align: right;"><strong>Total</strong></td>
            <td style="text-align: right;"><strong>${formatMoney(totals.grandTotal)}</strong></td>
          </tr>
          ${showPaymentSummary ? `
            <tr>
              <td colspan="2" style="text-align: right;">${isPI ? 'Advance Paid' : 'Total Paid'}</td>
              <td style="text-align: right;">${formatMoney(totals.totalPaid)}</td>
            </tr>
            ${totals.totalRefunded > 0 ? `
              <tr>
                <td colspan="2" style="text-align: right;">Total Refunded</td>
                <td style="text-align: right;">-${formatMoney(totals.totalRefunded)}</td>
              </tr>
            ` : ''}
            <tr>
              <td colspan="2" style="text-align: right;"><strong>${isPI ? 'Balance Payable' : 'Outstanding Amount'}</strong></td>
              <td style="text-align: right;"><strong>${formatMoney(totals.outstandingAmount)}</strong></td>
            </tr>
          ` : ''}
        </tbody>
      </table>

      ${transactions.length > 0 ? `
        <h2>Transaction Details</h2>
        <table class="table-tabular" style="margin: 0 0 1.5em 0;">
          <thead>
            <tr>
              <th>Type</th>
              <th>Amount</th>
              <th>Kind</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            ${transactions.map(t => `
              <tr>
                <td>${escapeHtml(t.gateway || 'Bank / UPI')}</td>
                <td>${formatMoney(t.amount)}</td>
                <td>${escapeHtml(t.kind || 'sale')}</td>
                <td>${escapeHtml(t.status || 'success')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : ''}

      ${bankConfigured ? `
        <div class="pi-bank-box">
          <strong>Bank &amp; Payment Details (For Proforma Settlement)</strong><br />
          ${company.bankAccountName ? `Account Name: ${escapeHtml(company.bankAccountName)} &nbsp;|&nbsp; ` : ''}
          ${company.bankName ? `Bank: ${escapeHtml(company.bankName)}` : ''}
          ${company.bankAccountNo ? `<br />A/C No: ${escapeHtml(company.bankAccountNo)}` : ''}
          ${company.bankIfsc ? ` &nbsp;|&nbsp; IFSC: ${escapeHtml(company.bankIfsc)}` : ''}
          ${company.upiId ? `<br />UPI ID: ${escapeHtml(company.upiId)}` : ''}
          ${company.piTerms ? `<div class="subduedText" style="margin-top: 0.5em; white-space: pre-line;">${escapeHtml(company.piTerms)}</div>` : ''}
        </div>
      ` : ''}

      ${docData.note ? `
        <h2>Note</h2>
        <p style="white-space: pre-line;">${escapeHtml(docData.note)}</p>
      ` : ''}

      <p style="margin-bottom: 0; margin-top: 1.5em;">
        ${escapeHtml(company.invFooterNote || `If you have any questions, please send an email to ${company.email || '365@365spicery.com'}`)}
      </p>
    </div>
  `;
}

export function openPrintDocument(docData, company, pageSize = 'A4') {
  const bodyHtml = renderDocumentHtml(docData, company);
  const title = `${docData.docType === 'PI' ? 'Proforma_Invoice' : 'Invoice'}_${docData.docNumber || 'Doc'}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const pageCss = pageSize === '4_x_6'
    ? '@page { size: 4in 6in; margin: 0.35in; } body { padding: 0; }'
    : '@page { size: A4 portrait; margin: 14mm; } body { padding: 0; }';

  const fullHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    ${pageCss}
    html, body { margin: 0; background: #fff; color: #111; }
    ${DOCUMENT_TEMPLATE_CSS}
    .doc-sheet .columns-addresses { grid-auto-flow: column !important; grid-template-columns: none !important; }
  </style>
</head>
<body>
  ${bodyHtml}
  <script>
    window.onload = function() {
      setTimeout(function() { window.print(); }, 150);
    };
  <\/script>
</body>
</html>`;

  const pw = window.open('', '_blank', 'width=900,height=1000');
  if (pw) {
    pw.document.open();
    pw.document.write(fullHtml);
    pw.document.close();
    return true;
  }

  // Fallback: print via hidden iframe if popups are blocked on mobile/desktop
  let iframe = document.getElementById('print-fallback-frame');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = 'print-fallback-frame';
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);
  }
  const doc = iframe.contentWindow.document;
  doc.open();
  doc.write(fullHtml);
  doc.close();
  setTimeout(() => {
    iframe.contentWindow.focus();
    iframe.contentWindow.print();
  }, 250);
  return true;
}

export function buildWhatsAppShareText(docData, company) {
  const isPI = docData.docType === 'PI';
  const totals = computeTotals(docData);
  const label = isPI ? 'PROFORMA INVOICE (PI)' : 'INVOICE';
  const itemsText = totals.computedItems.map((it, idx) =>
    `${idx + 1}. ${it.title} — ${it.qty} ${it.unit || ''} = ${formatMoney(it.finalLine)}`
  ).join('\n');

  const lines = [
    `*${company.shopName} (${company.legalName})*`,
    `*${label}:* ${docData.docNumber}`,
    `*Date:* ${formatDisplayDate(docData.date)}`,
    docData.billTo?.name ? `*Party:* ${docData.billTo.name}` : '',
    '',
    '*Items:*',
    itemsText || 'No items',
    '',
    `*Subtotal:* ${formatMoney(totals.subtotal)}`,
    totals.orderDiscount > 0 ? `*Discount:* -${formatMoney(totals.orderDiscount)}` : '',
    totals.taxAmount > 0 ? `*Tax:* ${formatMoney(totals.taxAmount)}` : '',
    `*Shipping:* ${totals.isFreeShipping ? 'FREE' : formatMoney(totals.shippingAmount)}`,
    `*Total:* ${formatMoney(totals.grandTotal)}`,
    totals.outstandingAmount > 0 ? `*Balance Due:* ${formatMoney(totals.outstandingAmount)}` : '',
    '',
    `Queries: ${company.email || '365@365spicery.com'} | ${company.phone || ''}`
  ].filter(Boolean);

  return lines.join('\n');
}
