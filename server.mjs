import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export async function loadCatalogue(requestPage, requestWcPage = bridgeWcRequest) {
  async function readPages(path) {
    const items = [];
    for (let page = 1; page <= 100; page++) {
      const result = await requestPage(path, page);
      if (result.page !== page || !Array.isArray(result.items) ||
          !Number.isInteger(result.total_pages) || result.total_pages < 0) {
        throw new Error('Invalid catalogue response');
      }
      items.push(...result.items);
      if (page >= result.total_pages) return items;
    }
    throw new Error('Catalogue exceeded pagination limit');
  }

const categoryMap = await loadWcCategoryMap(requestWcPage);

const products = [];
  for (const product of await readPages('products')) {
    if (product.type === 'simple') products.push({ ...product, categories: categoryMap.get(product.id) ?? product.categories });
    if (product.type !== 'variable') continue;
    for (const variation of await readPages('products/' + product.id + '/variations')) {
      const inheritsStock = !variation.managing_stock && product.managing_stock;
      products.push({
        ...variation,
        parent_id: product.id,
        categories: categoryMap.get(product.id) ?? product.categories,
        name: product.name + ' \u2014 ' + Object.values(variation.attributes ?? {}).filter(Boolean).join(' / '),
        stock_quantity: inheritsStock ? product.stock_quantity : variation.stock_quantity,
        stock_status: inheritsStock ? product.stock_status : variation.stock_status,
        stock_pool: inheritsStock ? product.id : variation.id,
      });
    }
  }
  return products;
}

async function loadWcCategoryMap(requestWcPage) {
  const map = new Map();
  try {
    for (let page = 1; page <= 100; page++) {
      const items = await requestWcPage(page);
      if (!Array.isArray(items) || items.length === 0) break;
      for (const p of items) map.set(p.id, p.categories ?? []);
      if (items.length < 50) break;
    }
  } catch (err) {
    console.error('Could not load WooCommerce categories (falling back to no categories):', err.message);
  }
  return map;
}

function bridgeWcRequest(page) {
  const { RUA_WP_USER, RUA_WP_APP_PASSWORD } = process.env;
  if (!RUA_WP_USER || !RUA_WP_APP_PASSWORD) throw new Error('Catalogue credentials missing');
  const auth = Buffer.from(RUA_WP_USER + ':' + RUA_WP_APP_PASSWORD).toString('base64');
  return fetch('https://ruahome.in/wp-json/wc/v3/products?per_page=50&page=' + page + '&_fields=id,categories', {
    headers: { Authorization: 'Basic ' + auth },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  }).then(response => {
    if (!response.ok) throw new Error('WooCommerce categories unavailable: HTTP ' + response.status + ' ' + response.statusText);
    return response.json();
  });
}

function bridgeRequest(path, page) {
  const { RUA_WP_USER, RUA_WP_APP_PASSWORD } = process.env;
  console.error('WP user:', JSON.stringify(RUA_WP_USER), 'pw length:', RUA_WP_APP_PASSWORD ? RUA_WP_APP_PASSWORD.length : 0, 'pw has spaces:', RUA_WP_APP_PASSWORD ? RUA_WP_APP_PASSWORD.includes(' ') : false);
  if (!RUA_WP_USER || !RUA_WP_APP_PASSWORD) throw new Error('Catalogue credentials missing');
  const auth = Buffer.from(RUA_WP_USER + ':' + RUA_WP_APP_PASSWORD).toString('base64');
  return fetch('https://ruahome.in/wp-json/rua-sales/v1/' + path + '?per_page=50&page=' + page, {
    headers: { Authorization: 'Basic ' + auth },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  }).then(response => {
    if (!response.ok) throw new Error('Catalogue unavailable: HTTP ' + response.status + ' ' + response.statusText);
    return response.json();
  });
}

function staffDirectory() {
  let raw;
  try { raw = JSON.parse(process.env.RUA_STAFF || '[]'); } catch { raw = []; }
  return raw.map(s => ({ id: s.id, name: s.name, passwordHash: createHash('sha256').update(String(s.password)).digest('hex') }));
}

function managerDirectory() {
  let raw;
  try { raw = JSON.parse(process.env.RUA_MANAGERS || '[]'); } catch { raw = []; }
  return raw.map(s => ({ id: s.id, name: s.name, passwordHash: createHash('sha256').update(String(s.password)).digest('hex') }));
}

// Orders booked through this app are tagged with payment_method 'rua-sales-app'
// (see createWooOrder below). This fetches recent WooCommerce orders and keeps
// only those, for the manager/dispatch Orders screen.
async function fetchRuaOrders(status) {
  const auth = wcAuthHeader();
  const params = new URLSearchParams({ per_page: '100', orderby: 'date', order: 'desc' });
  if (status) params.set('status', status);
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders?' + params.toString(), {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('WooCommerce orders unavailable: HTTP ' + response.status);
  const items = await response.json();
  const metaValue = (order, key) => order.meta_data?.find(m => m.key === key)?.value || '';
  return items
    .filter(o => o.payment_method === 'rua-sales-app')
    .map(o => ({
      id: o.id,
      orderNumber: metaValue(o, 'rua_order_number') || ('#' + o.id),
      shop: metaValue(o, 'rua_shop') || o.billing?.first_name || '',
      shopPhone: o.billing?.phone || '',
      staffName: metaValue(o, 'rua_staff_name') || '',
      otpVerifiedAt: metaValue(o, 'rua_otp_verified_at') || null,
      status: o.status,
      dateCreated: o.date_created,
      total: o.total,
      lineItems: (o.line_items || []).map(li => ({ name: li.name, quantity: li.quantity, total: li.total })),
      orderLatitude: metaValue(o, 'rua_order_latitude') || null,
      orderLongitude: metaValue(o, 'rua_order_longitude') || null,
      poUrl: metaValue(o, 'rua_po_url') || null,
      poPendingApproval: metaValue(o, 'rua_po_pending_approval') === 'yes',
      poApprovedBy: metaValue(o, 'rua_po_approved_by') || null,
      poApprovedAt: metaValue(o, 'rua_po_approved_at') || null,
    }));
}

// Signed-PO orders are a hard gate, not just a flag for managers to notice:
// nothing can move one of these out of 'processing' -- cancelling included --
// until approvePoOrder below has cleared rua_po_pending_approval. That needs
// an extra read of the order's current meta first, which ordinary (non-PO)
// status changes don't pay for.
async function updateWooOrderStatus(id, status) {
  const current = await fetchWooOrderRaw(id);
  if (metaValue(current, 'rua_po_pending_approval') === 'yes') {
    throw conflict('This order has a signed PO pending manager approval -- approve it before changing its status.');
  }
  const auth = wcAuthHeader();
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders/' + encodeURIComponent(id), {
    method: 'PUT',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('WooCommerce order update failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  }
  return response.json();
}

// Clears the PO approval gate so the order can then be dispatched through the
// normal status flow. managerName is whoever is logged into the Orders screen
// (see orders.html) -- recorded as an audit trail, same idea as staffName on
// the order itself.
async function approvePoOrder(id, managerName) {
  const original = await fetchWooOrderRaw(id);
  if (!metaValue(original, 'rua_po_url')) throw badRequest('This order has no signed PO attached');
  const auth = wcAuthHeader();
  const approvedAt = new Date().toISOString();
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders/' + encodeURIComponent(id), {
    method: 'PUT',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customer_note: (original.customer_note || '') + '\n\nSigned PO approved for dispatch by ' + managerName + ' at ' + approvedAt + '.',
      meta_data: [
        { key: 'rua_po_pending_approval', value: '' },
        { key: 'rua_po_approved_by', value: managerName },
        { key: 'rua_po_approved_at', value: approvedAt },
      ],
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('PO approval failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  }
  return response.json();
}

const otpStore = new Map();
const verifiedOtpStore = new Map();

function normalizeIndianMobile(phone) {
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) return '91' + digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  throw new Error('Invalid phone number: ' + phone);
}

function splitIndianMobile(phone) {
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) return { countryCode: '+91', phoneNumber: digits };
  if (digits.length === 12 && digits.startsWith('91')) return { countryCode: '+91', phoneNumber: digits.slice(2) };
  throw new Error('Invalid phone number: ' + phone);
}

function formatOrderSummary(order) {
  if (!order || !Array.isArray(order.lines) || !order.lines.length) return null;
  // WhatsApp template variables reject tabs, newlines, and 3+ consecutive spaces
  // (Interakt: "Body's variable value should not contain any tabs, newline or
  // more than 2 consecutive spaces"), so multiple items must be joined on one
  // line rather than with '\n'.
  const itemLines = order.lines
  .map(l => (l.name || 'Item') + ' x' + l.qty + ' - ' + '\u20B9' + Number(l.total || 0).toFixed(2))
  .join(', ');
  const total = order.lines.reduce((sum, l) => sum + Number(l.total || 0), 0);
  return { itemLines, total: '\u20B9' + total.toFixed(2) };
}

// Sends one WhatsApp template message via Interakt and returns the parsed response.
// Throws (with the template name in the message) on any non-2xx response.
async function sendInteraktTemplate(INTERAKT_API_KEY, countryCode, phoneNumber, template) {
  const response = await fetch('https://api.interakt.ai/v1/public/message/', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + INTERAKT_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ countryCode, phoneNumber, type: 'Template', template }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error('Interakt send failed (' + template.name + '): ' + (result.message || ('HTTP ' + response.status)));
  }
  return result;
}

// Sends the order confirmation as two separate WhatsApp templates, in order:
//   1) INTERAKT_WA_ORDER_TEMPLATE_NAME -- a Utility template carrying the order
//      details (items + total) and a line telling the customer an OTP follows.
//      Best-effort: if this fails, we still go on to send the OTP (below),
//      since verifying the order is more important than the courtesy message.
//   2) INTERAKT_WA_TEMPLATE_NAME -- the Authentication-category template
//      carrying only the OTP code (Meta locks this template's body text, so
//      it can never carry order details itself -- that's why step 1 exists
//      as a separate message).
async function sendOtpViaInterakt(phone, code, order) {
  const { INTERAKT_API_KEY, INTERAKT_WA_TEMPLATE_NAME, INTERAKT_WA_ORDER_TEMPLATE_NAME, INTERAKT_WA_LANGUAGE_CODE } = process.env;
  if (!INTERAKT_API_KEY) {
    throw new Error('Interakt credentials missing: set INTERAKT_API_KEY');
  }
  if (!INTERAKT_WA_TEMPLATE_NAME) {
    throw new Error('Interakt credentials missing: set INTERAKT_WA_TEMPLATE_NAME (the Authentication OTP template, e.g. order_verification_otp)');
  }
  const { countryCode, phoneNumber } = splitIndianMobile(phone);
  const summary = formatOrderSummary(order);
  const languageCode = INTERAKT_WA_LANGUAGE_CODE || 'en';

  let orderDetailsSent = false;
  let orderDetailsWarning;
  if (summary && INTERAKT_WA_ORDER_TEMPLATE_NAME) {
    try {
      await sendInteraktTemplate(INTERAKT_API_KEY, countryCode, phoneNumber, {
        name: INTERAKT_WA_ORDER_TEMPLATE_NAME,
        languageCode,
        bodyValues: [summary.itemLines, summary.total],
      });
      orderDetailsSent = true;
    } catch (err) {
      orderDetailsWarning = err.message;
      console.error('Order-details WhatsApp template failed (continuing to send OTP):', err.message);
    }
  }

  // The OTP itself must go through -- let a failure here fail the request, but
  // log the reason first, since otherwise a failure here is invisible: it only
  // ever surfaced as a 'whatsapp' entry missing from the client's JSON response.
  try {
    await sendInteraktTemplate(INTERAKT_API_KEY, countryCode, phoneNumber, {
      name: INTERAKT_WA_TEMPLATE_NAME,
      languageCode,
      bodyValues: [code],
      buttonValues: { '0': [code] },
    });
  } catch (err) {
    console.error('OTP WhatsApp template failed:', err.message);
    throw err;
  }

  return { sent: true, provider: 'interakt-whatsapp', orderDetailsSent, orderDetailsWarning };
}

async function sendOtpViaMsg91(phone, code) {
  const { MSG91_AUTH_KEY, MSG91_TEMPLATE_ID, MSG91_OTP_VAR_NAME } = process.env;
  if (!MSG91_AUTH_KEY || !MSG91_TEMPLATE_ID) {
    throw new Error('MSG91 credentials missing: set MSG91_AUTH_KEY and MSG91_TEMPLATE_ID');
  }
  const varName = MSG91_OTP_VAR_NAME || 'OTP';
  const mobile = normalizeIndianMobile(phone);
  const response = await fetch('https://control.msg91.com/api/v5/flow', {
    method: 'POST',
    headers: { authkey: MSG91_AUTH_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      template_id: MSG91_TEMPLATE_ID,
      short_url: '0',
      recipients: [{ mobiles: mobile, [varName]: code }],
    }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.type === 'error') {
    throw new Error('MSG91 send failed: ' + (result.message || ('HTTP ' + response.status)));
  }
  return { sent: true, provider: 'msg91' };
}

async function sendOtp(phone, order) {
  const code = String(100000 + Math.floor(Math.random() * 900000));
  otpStore.set(phone, { code, expires: Date.now() + 300000 });
  const provider = process.env.OTP_PROVIDER;
  if (!provider || provider === 'console') {
    console.error('SIMULATED OTP for', phone, ':', code);
    return { simulated: true };
  }
  if (provider === 'msg91') {
    return sendOtpViaMsg91(phone, code);
  }
  if (provider === 'interakt') {
    return sendOtpViaInterakt(phone, code, order);
  }
  if (provider === 'both') {
    const [wa, sms] = await Promise.allSettled([
      sendOtpViaInterakt(phone, code, order),
      sendOtpViaMsg91(phone, code),
    ]);
    const sentOn = [];
    const failures = [];
    if (wa.status === 'fulfilled') {
      sentOn.push('whatsapp');
      // sendOtpViaInterakt's order-details outcome is informational only (the OTP
      // itself already went through) -- surface it as a warning rather than a
      // channel failure, so it doesn't look like the OTP failed to send.
      if (wa.value && wa.value.orderDetailsWarning) {
        failures.push('whatsapp order-details message: ' + wa.value.orderDetailsWarning);
      }
    } else {
      failures.push('whatsapp: ' + wa.reason.message);
    }
    if (sms.status === 'fulfilled') sentOn.push('sms'); else failures.push('sms: ' + sms.reason.message);
    if (!sentOn.length) throw new Error('Could not send OTP on any channel -- ' + failures.join('; '));
    return { sent: true, channels: sentOn, warnings: failures.length ? failures : undefined };
  }
  throw new Error('Unsupported OTP_PROVIDER: ' + provider);
}

function verifyOtp(phone, code) {
  const entry = otpStore.get(phone);
  if (!entry || Date.now() > entry.expires) return false;
  const ok = entry.code === String(code);
  if (ok) {
    otpStore.delete(phone);
    verifiedOtpStore.set(phone, Date.now());
  }
  return ok;
}

// Server-side record that this phone completed OTP verification, consumed once
// the matching order is created. This is what lets an order carry proof (date/time
// + phone) that the customer approved it, independent of anything the client sends.
function consumeOtpVerification(phone) {
  const at = verifiedOtpStore.get(phone);
  if (!at || Date.now() - at > 15 * 60 * 1000) return null; // 15 min to complete the order after OTP
  verifiedOtpStore.delete(phone);
  return new Date(at).toISOString();
}

// --- Order-confirmation link (no code to share) ---------------------------
// Instead of reading out a 6-digit code, the customer taps a one-time link on
// their own phone, which shows the actual order and a Confirm button. The
// token is long and random (never typed or spoken by anyone), single-use, and
// expires -- so there's nothing a staff member could coach a customer through
// or intercept. This runs alongside the OTP path; ORDER_CONFIRMATION_METHOD
// picks which one the sales app uses, so the link channel can be wired up and
// tested without touching the existing OTP flow.
const confirmationStore = new Map(); // token -> { phone, lines, createdAt, expires, confirmedAt }
const confirmedByPhone = new Map(); // phone -> confirmedAt (ms), mirrors verifiedOtpStore

function createConfirmationToken(phone, order) {
  const token = randomBytes(32).toString('hex');
  confirmationStore.set(token, {
    phone,
    lines: Array.isArray(order?.lines) ? order.lines : [],
    createdAt: Date.now(),
    expires: Date.now() + 30 * 60 * 1000, // 30 min to open and tap the link
    confirmedAt: null,
  });
  return token;
}

function getConfirmation(token) {
  const entry = confirmationStore.get(token);
  if (!entry || Date.now() > entry.expires) return null;
  return entry;
}

// Marks a token confirmed. Idempotent -- tapping an already-confirmed link
// (e.g. the customer taps twice, or re-opens the page) still reports success
// rather than an error.
function confirmToken(token) {
  const entry = getConfirmation(token);
  if (!entry) return null;
  if (!entry.confirmedAt) {
    entry.confirmedAt = Date.now();
    confirmedByPhone.set(entry.phone, entry.confirmedAt);
  }
  return entry;
}

// Mirrors consumeOtpVerification: the proof an order carries that the
// customer approved it, independent of anything the client sends. A slightly
// longer window than OTP's (20 vs 15 min) since tapping a link the customer
// has to actually open takes a bit longer than reading out a code.
function consumeConfirmation(phone) {
  const at = confirmedByPhone.get(phone);
  if (!at || Date.now() - at > 20 * 60 * 1000) return null;
  confirmedByPhone.delete(phone);
  return new Date(at).toISOString();
}

function confirmationSummary(entry) {
  const total = (entry.lines || []).reduce((sum, l) => sum + Number(l.total || 0), 0);
  return {
    lines: (entry.lines || []).map(l => ({ name: l.name || 'Item', qty: l.qty, total: Number(l.total || 0) })),
    total,
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderConfirmPage(token, entry) {
  if (!entry) {
    return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>RUA HOME order confirmation</title>' +
      '<style>body{font:16px system-ui;background:#fff;color:#111;margin:0;padding:24px}main{max-width:420px;margin:40px auto;text-align:center}' +
      'h1{font-size:20px}p{color:#555}</style><main><h1>This confirmation link has expired or was already used</h1>' +
      '<p>Ask the RUA HOME sales executive to send a new one.</p></main></html>';
  }
  const summary = confirmationSummary(entry);
  const rows = summary.lines.map(l =>
    '<tr><td>' + escapeHtml(l.name) + ' &times;' + escapeHtml(l.qty) + '</td><td style="text-align:right">₹' + l.total.toFixed(2) + '</td></tr>'
  ).join('');
  const already = !!entry.confirmedAt;
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Confirm your RUA HOME order</title>' +
    '<style>body{font:16px system-ui;background:#fff;color:#111;margin:0}main{max-width:420px;margin:auto;padding:24px}' +
    'table{width:100%;border-collapse:collapse;margin:16px 0}td{padding:8px 0;border-bottom:1px solid #eee}' +
    '.total{font-weight:bold;font-size:18px}button{background:#1a8f3c;color:white;border:0;border-radius:8px;padding:14px;font:inherit;width:100%;margin-top:12px}' +
    'button:disabled{background:#999}#status{margin-top:12px;font-weight:bold}</style>' +
    '<main><h2>Confirm your RUA HOME order</h2>' +
    '<p>Please review the items below. Only tap Confirm if this matches what you agreed with the RUA HOME sales executive.</p>' +
    '<table>' + rows + '<tr><td class="total">Total</td><td class="total" style="text-align:right">₹' + summary.total.toFixed(2) + '</td></tr></table>' +
    '<button id="confirmBtn"' + (already ? ' disabled' : '') + '>' + (already ? 'Already confirmed' : 'Confirm this order') + '</button>' +
    '<p id="status">' + (already ? 'You already confirmed this order.' : '') + '</p>' +
    '<script>' +
    'document.getElementById("confirmBtn").onclick = async () => {' +
    'const btn = document.getElementById("confirmBtn"); btn.disabled = true;' +
    'try {' +
    'const r = await fetch("/api/confirm/" + ' + JSON.stringify(token) + ', { method: "POST" });' +
    'if (!r.ok) throw new Error("failed");' +
    'btn.textContent = "Confirmed"; document.getElementById("status").textContent = "Thank you -- your order is confirmed.";' +
    '} catch { btn.disabled = false; document.getElementById("status").textContent = "Could not confirm. Check your connection and try again."; }' +
    '};' +
    '</script></main></html>';
}

// Printable order summary for a dispatched order -- opened from the Orders
// screen (orders.html) so admin/dispatch staff have something to hand over or
// file without needing wp-admin access. This is NOT the invoice -- invoices
// are generated separately -- it's just the order details (shop, items,
// total) in a print-friendly page. Built straight from the WooCommerce order
// (no separate records to keep in sync); the shop's GST number is a
// best-effort lookup by billing phone and is simply omitted if it fails or
// isn't on file, since the page should still render either way.
function renderOrderHtml(order, shop) {
  const metaValue = (key) => order.meta_data?.find(m => m.key === key)?.value || '';
  const orderNumber = metaValue('rua_order_number') || ('#' + order.id);
  const shopName = metaValue('rua_shop') || order.billing?.first_name || '';
  const address = order.billing?.address_1 || shop?.address || '';
  const phone = order.billing?.phone || '';
  const gst = shop?.gst || '';
  const rows = (order.line_items || []).map(li =>
    '<tr><td>' + escapeHtml(li.name) + '</td><td style="text-align:center">' + escapeHtml(li.quantity) +
    '</td><td style="text-align:right">₹' + Number(li.total).toFixed(2) + '</td></tr>'
  ).join('');
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Order ' + escapeHtml(orderNumber) + ' — RUA HOME</title>' +
    '<style>body{font:15px system-ui;color:#111;margin:0}main{max-width:640px;margin:auto;padding:24px}' +
    'header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #111;padding-bottom:12px;margin-bottom:16px}' +
    'h1{font-size:20px;margin:0}table{width:100%;border-collapse:collapse;margin:16px 0}' +
    'th{text-align:left;border-bottom:2px solid #111;padding:8px 6px}td{padding:8px 6px;border-bottom:1px solid #ddd}' +
    '.total{font-weight:bold;font-size:17px}.muted{color:#555}' +
    '#printBtn{background:#111;color:white;border:0;border-radius:8px;padding:10px 16px;font:inherit;cursor:pointer}' +
    '@media print{#printBtn{display:none}}</style>' +
    '<main><header><div><h1>RUA HOME</h1><div class="muted">ruahome.in</div></div>' +
    '<div><button id="printBtn" type="button" onclick="window.print()">Print / Save as PDF</button></div></header>' +
    '<p><b>Order ' + escapeHtml(orderNumber) + '</b><br>' +
    'Date: ' + new Date(order.date_created).toLocaleString('en-IN') + '<br>Status: ' + escapeHtml(order.status) + '</p>' +
    '<p><b>Store</b><br>' + escapeHtml(shopName) +
    (address ? '<br>' + escapeHtml(address) : '') +
    (phone ? '<br>' + escapeHtml(phone) : '') +
    (gst ? '<br>GSTIN: ' + escapeHtml(gst) : '') + '</p>' +
    '<table><tr><th>Item</th><th style="text-align:center">Qty</th><th style="text-align:right">Amount</th></tr>' +
    rows + '<tr><td colspan="2" class="total">Total</td><td class="total" style="text-align:right">₹' + Number(order.total).toFixed(2) + '</td></tr></table>' +
    '</main></html>';
}

function publicBaseUrl(req) {
  if (process.env.RUA_PUBLIC_URL) return process.env.RUA_PUBLIC_URL.replace(/\/$/, '');
  const host = req?.headers?.host;
  if (!host) throw new Error('Cannot determine public URL: set RUA_PUBLIC_URL');
  return 'https://' + host;
}

async function sendConfirmationLinkViaInterakt(phone, token) {
  const { INTERAKT_API_KEY, INTERAKT_WA_LINK_TEMPLATE_NAME, INTERAKT_WA_LANGUAGE_CODE } = process.env;
  if (!INTERAKT_API_KEY) throw new Error('Interakt credentials missing: set INTERAKT_API_KEY');
  if (!INTERAKT_WA_LINK_TEMPLATE_NAME) {
    throw new Error('Interakt credentials missing: set INTERAKT_WA_LINK_TEMPLATE_NAME (the Utility template carrying the confirmation link)');
  }
  const { countryCode, phoneNumber } = splitIndianMobile(phone);
  // The approved WhatsApp template's URL button carries a dynamic suffix --
  // just the token -- appended to the button's own base URL (.../confirm/)
  // on Meta's side, so the button value sent here is the bare token, not a
  // full link. This is the path-based form (Meta has no equivalent of
  // Airtel DLT's "must end in ?" rule), kept separate from the query-string
  // link used for SMS below.
  await sendInteraktTemplate(INTERAKT_API_KEY, countryCode, phoneNumber, {
    name: INTERAKT_WA_LINK_TEMPLATE_NAME,
    languageCode: INTERAKT_WA_LANGUAGE_CODE || 'en',
    bodyValues: [],
    buttonValues: { '0': [token] },
  });
  return { sent: true, provider: 'interakt-whatsapp' };
}

async function sendConfirmationLinkViaMsg91(phone, link) {
  const { MSG91_AUTH_KEY, MSG91_LINK_TEMPLATE_ID, MSG91_LINK_VAR_NAME } = process.env;
  if (!MSG91_AUTH_KEY || !MSG91_LINK_TEMPLATE_ID) {
    throw new Error('MSG91 credentials missing: set MSG91_AUTH_KEY and MSG91_LINK_TEMPLATE_ID');
  }
  const varName = MSG91_LINK_VAR_NAME || 'link';
  const mobile = normalizeIndianMobile(phone);
  const response = await fetch('https://control.msg91.com/api/v5/flow', {
    method: 'POST',
    headers: { authkey: MSG91_AUTH_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      template_id: MSG91_LINK_TEMPLATE_ID,
      short_url: '0',
      recipients: [{ mobiles: mobile, [varName]: link }],
    }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.type === 'error') {
    throw new Error('MSG91 send failed: ' + (result.message || ('HTTP ' + response.status)));
  }
  return { sent: true, provider: 'msg91' };
}

async function sendConfirmationLink(phone, order, req) {
  const token = createConfirmationToken(phone, order);
  // Query-string form (/confirm?t=<token>), not a path segment -- Airtel's DLT
  // "Dynamic URL" whitelisting requires the fixed part of the link to end in
  // '?', so this is the form that can actually be registered and sent as SMS.
  const link = publicBaseUrl(req) + '/confirm?t=' + token;
  const provider = process.env.CONFIRMATION_PROVIDER;
  if (!provider || provider === 'console') {
    console.error('SIMULATED confirmation link for', phone, ':', link);
    return { token, simulated: true, link };
  }
  if (provider === 'msg91') { await sendConfirmationLinkViaMsg91(phone, link); return { token }; }
  if (provider === 'interakt') { await sendConfirmationLinkViaInterakt(phone, token); return { token }; }
  if (provider === 'both') {
    const [wa, sms] = await Promise.allSettled([
      sendConfirmationLinkViaInterakt(phone, token),
      sendConfirmationLinkViaMsg91(phone, link),
    ]);
    const sentOn = [];
    const failures = [];
    if (wa.status === 'fulfilled') sentOn.push('whatsapp'); else failures.push('whatsapp: ' + wa.reason.message);
    if (sms.status === 'fulfilled') sentOn.push('sms'); else failures.push('sms: ' + sms.reason.message);
    if (!sentOn.length) throw new Error('Could not send confirmation link on any channel -- ' + failures.join('; '));
    return { token, channels: sentOn, warnings: failures.length ? failures : undefined };
  }
  throw new Error('Unsupported CONFIRMATION_PROVIDER: ' + provider);
}

async function readOrders() {
  try { return JSON.parse(await readFile(new URL('./orders.json', import.meta.url), 'utf8')); } catch { return []; }
}

async function writeOrder(order) {
  const orders = await readOrders();
  orders.push(order);
  await writeFile(new URL('./orders.json', import.meta.url), JSON.stringify(orders, null, 2));
  return orders.length;
}

async function nextOrderNumber() {
  const orders = await readOrders();
  const year = new Date().getFullYear();
  const countThisYear = orders.filter(o => new Date(o.receivedAt || 0).getFullYear() === year).length;
  return String(countThisYear + 1).padStart(3, '0') + '_' + year;
}

function wcAuthHeader() {
  const { RUA_WP_USER, RUA_WP_APP_PASSWORD } = process.env;
  if (!RUA_WP_USER || !RUA_WP_APP_PASSWORD) throw new Error('WooCommerce credentials missing');
  return 'Basic ' + Buffer.from(RUA_WP_USER + ':' + RUA_WP_APP_PASSWORD).toString('base64');
}

function shopUsername(digits) {
  return 'rua_' + digits;
}

function shopEmail(digits) {
  return 'rua.' + digits + '@shop.ruahome.in';
}

function metaValue(customer, key) {
  const entry = (customer.meta_data || []).find(m => m.key === key);
  return entry ? entry.value : '';
}

function customerToShop(customer) {
  return {
    customerId: customer.id,
    name: customer.first_name || '',
    address: customer.billing?.address_1 || '',
    phone: customer.billing?.phone || '',
    secondaryPhone: metaValue(customer, 'rua_secondary_phone'),
    gst: metaValue(customer, 'rua_gst_number'),
    panUrl: metaValue(customer, 'rua_pan_url'),
    aadhaarUrl: metaValue(customer, 'rua_aadhaar_url'),
    latitude: metaValue(customer, 'rua_latitude') ? Number(metaValue(customer, 'rua_latitude')) : null,
    longitude: metaValue(customer, 'rua_longitude') ? Number(metaValue(customer, 'rua_longitude')) : null,
  };
}

async function findShopByPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length !== 10) return null;
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/customers?search=' + encodeURIComponent(shopUsername(digits)) + '&per_page=5', {
    headers: { Authorization: wcAuthHeader() },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Shop lookup failed: HTTP ' + response.status);
  const customers = await response.json();
  const match = customers.find(c => c.username === shopUsername(digits));
  return match ? customerToShop(match) : null;
}

// All registered stores, optionally narrowed by a phone or name search term --
// backs the "Registered stores" browser on the Orders screen (orders.html),
// so staff can look up a store's documents without first finding one of its
// orders. Stores are WooCommerce customers whose username is "rua_<phone>"
// (see shopUsername); everything else on the account is a different kind of
// customer and is filtered out. The WooCommerce customers list is paged in
// from most-recently-registered first, capped at 1000 records -- comfortably
// above this pilot's store count -- so one slow store list can't page forever.
async function listShops(search) {
  const auth = wcAuthHeader();
  const shops = [];
  for (let page = 1; page <= 10; page++) {
    const response = await fetch('https://ruahome.in/wp-json/wc/v3/customers?per_page=100&page=' + page + '&orderby=registered_date&order=desc', {
      headers: { Authorization: auth },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Store list failed: HTTP ' + response.status);
    const customers = await response.json();
    for (const c of customers) {
      if (c.username && c.username.startsWith('rua_')) shops.push(customerToShop(c));
    }
    if (customers.length < 100) break;
  }
  const term = String(search || '').trim().toLowerCase();
  if (!term) return shops;
  const digits = term.replace(/\D/g, '');
  return shops.filter(s =>
    (digits && ((s.phone || '').includes(digits) || (s.secondaryPhone || '').includes(digits))) ||
    (s.name || '').toLowerCase().includes(term)
  );
}

async function uploadShopPhoto(dataUrl, filenamePrefix) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || '');
  if (!match) throw new Error('Invalid photo data');
  const mimeType = match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 6 * 1024 * 1024) throw new Error('Photo is too large');
  const ext = (mimeType.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), filenamePrefix + '-' + Date.now() + '.' + ext);
  const response = await fetch('https://ruahome.in/wp-json/wp/v2/media', {
    method: 'POST',
    headers: { Authorization: wcAuthHeader() },
    body: form,
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('Photo upload failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  }
  const media = await response.json();
  return media.source_url;
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

async function upsertShop(shop) {
  const digits = String(shop.phone || '').replace(/\D/g, '');
  if (digits.length !== 10) throw badRequest('Enter a valid 10-digit primary phone number');
  if (!shop.name || !shop.name.trim()) throw badRequest('Shop name is required');
  if (!shop.address || !shop.address.trim()) throw badRequest('Shop address is required');

  const existing = await findShopByPhone(digits).catch(() => null);
  const payload = {
    first_name: shop.name,
    billing: { first_name: shop.name, phone: digits, address_1: shop.address },
    meta_data: [
      { key: 'rua_secondary_phone', value: shop.secondaryPhone || '' },
      { key: 'rua_gst_number', value: shop.gst || '' },
      { key: 'rua_pan_url', value: shop.panUrl || '' },
      { key: 'rua_aadhaar_url', value: shop.aadhaarUrl || '' },
      { key: 'rua_latitude', value: shop.latitude != null ? String(shop.latitude) : '' },
      { key: 'rua_longitude', value: shop.longitude != null ? String(shop.longitude) : '' },
    ],
  };
  const auth = wcAuthHeader();
  const response = existing
    ? await fetch('https://ruahome.in/wp-json/wc/v3/customers/' + existing.customerId, {
        method: 'PUT',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
    : await fetch('https://ruahome.in/wp-json/wc/v3/customers', {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          username: shopUsername(digits),
          email: shopEmail(digits),
          password: createHash('sha256').update(digits + '-rua-shop-' + Date.now()).digest('hex').slice(0, 24),
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('Shop save failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  }
  return customerToShop(await response.json());
}

// The device's own geolocation at the moment the order was submitted -- a plain
// number check here, not stock proof-of-presence, but enough to flag a bogus or
// mistyped coordinate before it goes into the order record.
function validCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

async function createWooOrder(order) {
  const { RUA_WP_USER, RUA_WP_APP_PASSWORD } = process.env;
  if (!RUA_WP_USER || !RUA_WP_APP_PASSWORD) throw new Error('WooCommerce credentials missing');
  const auth = Buffer.from(RUA_WP_USER + ':' + RUA_WP_APP_PASSWORD).toString('base64');
  const lineItems = (order.lines || []).map(l => {
    const item = { quantity: l.qty, total: Number(l.total).toFixed(2) };
    if (l.parentId) { item.product_id = l.parentId; item.variation_id = l.id; }
    else { item.product_id = l.id; }
    return item;
  });
  const lat = Number(order.latitude), lng = Number(order.longitude);
  const hasLocation = validCoord(lat, lng);
  const locationNote = hasLocation ? ' Submitted near https://maps.google.com/?q=' + lat + ',' + lng + '.' : '';
  // Signed-PO orders carry no customer OTP/link proof at all -- the uploaded
  // photo is the proof instead, so the note and meta reflect that rather than
  // claiming "no OTP verification record found" as if something were missing.
  const confirmationNote = order.useSignedPo
    ? ' Signed PO photo attached -- pending manager approval before dispatch.'
    : (order.otpVerifiedAt ? '. Customer OTP verified at ' + order.otpVerifiedAt + ' for ' + (order.phone || 'the mobile number on file') + '.' : ' -- NOTE: no OTP verification record found for this order.');
  const payload = {
    status: 'processing',
    payment_method: 'rua-sales-app',
    payment_method_title: 'RUA Sales App (wholesale)',
    set_paid: false,
    billing: { first_name: order.shop || 'Wholesale customer', phone: order.phone || '' },
    line_items: lineItems,
    customer_note: 'Order ' + (order.orderNumber || '') + ' booked via RUA Sales App by ' + (order.staffName || ('staff #' + order.staffId)) + confirmationNote + locationNote,
    meta_data: [
      { key: 'rua_order_number', value: order.orderNumber ?? '' },
      { key: 'rua_staff_id', value: String(order.staffId ?? '') },
      { key: 'rua_staff_name', value: order.staffName ?? '' },
      { key: 'rua_shop', value: order.shop ?? '' },
      { key: 'rua_otp_verified_at', value: order.otpVerifiedAt ?? '' },
      { key: 'rua_otp_phone', value: order.otpVerifiedAt ? (order.phone ?? '') : '' },
      { key: 'rua_client_order_id', value: order.clientOrderId ?? '' },
      { key: 'rua_order_latitude', value: hasLocation ? String(lat) : '' },
      { key: 'rua_order_longitude', value: hasLocation ? String(lng) : '' },
      { key: 'rua_po_url', value: order.poUrl ?? '' },
      // 'yes' gates dispatch (see updateWooOrderStatus) until a manager calls
      // the approve-po endpoint, which clears this back to ''.
      { key: 'rua_po_pending_approval', value: order.useSignedPo ? 'yes' : '' },
      ],
  };
  if (order.shopCustomerId) payload.customer_id = order.shopCustomerId;
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('WooCommerce order create failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  }
  return response.json();
}

async function fetchWooOrderRaw(id) {
  const auth = wcAuthHeader();
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders/' + encodeURIComponent(id), {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('WooCommerce order fetch failed: HTTP ' + response.status);
  return response.json();
}

// Sales staff can still edit or cancel their own order as long as it has not
// yet been dispatched (i.e. its WooCommerce status is still 'processing').
// Managers mark an order dispatched by moving it out of 'processing' from the
// /orders screen; once that happens these actions are refused.
function assertEditableByStaff(order, staffId) {
  if (metaValue(order, 'rua_staff_id') !== String(staffId)) {
    throw forbidden('You can only change your own orders');
  }
  if (order.status !== 'processing') {
    throw conflict('This order has already been dispatched or closed and can no longer be changed');
  }
}

function forbidden(message) { const err = new Error(message); err.statusCode = 403; return err; }
function conflict(message) { const err = new Error(message); err.statusCode = 409; return err; }

async function cancelOrderWithNote(id, note) {
  const original = await fetchWooOrderRaw(id);
  const auth = wcAuthHeader();
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders/' + encodeURIComponent(id), {
    method: 'PUT',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'cancelled', customer_note: (original.customer_note || '') + '\n\n' + note }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('WooCommerce order cancel failed: HTTP ' + response.status + ' ' + text.slice(0, 300));
  }
  return response.json();
}

async function cancelStaffOrder(id, staffId) {
  const original = await fetchWooOrderRaw(id);
  assertEditableByStaff(original, staffId);
  return cancelOrderWithNote(id, 'Cancelled by ' + (metaValue(original, 'rua_staff_name') || ('staff #' + staffId)) + ' before dispatch.');
}

// WooCommerce's REST API has no reliable way to remove a line item from an
// existing order (setting quantity to 0 is rejected by some store versions),
// so an edit is done as: create a fresh order with the new line items
// (carrying forward the order number, shop, staff and OTP proof), then
// cancel the original and note which order replaced it.
async function editStaffOrder(id, staffId, newLines) {
  const original = await fetchWooOrderRaw(id);
  assertEditableByStaff(original, staffId);
  if (!Array.isArray(newLines) || !newLines.length) throw badRequest('Order must have at least one item');
  const lineItems = newLines.map(l => {
    const item = { quantity: l.qty, total: Number(l.total).toFixed(2) };
    if (l.parentId) { item.product_id = l.parentId; item.variation_id = l.id; }
    else { item.product_id = l.id; }
    return item;
  });
  const orderNumber = metaValue(original, 'rua_order_number');
  const staffName = metaValue(original, 'rua_staff_name');
  const payload = {
    status: 'processing',
    payment_method: 'rua-sales-app',
    payment_method_title: 'RUA Sales App (wholesale)',
    set_paid: false,
    billing: original.billing,
    line_items: lineItems,
    customer_note: 'Order ' + orderNumber + ' (edited by ' + staffName + ', replaces order #' + original.id + ') booked via RUA Sales App.' +
      (metaValue(original, 'rua_otp_verified_at') ? ' Customer OTP verified at ' + metaValue(original, 'rua_otp_verified_at') + '.' : ' -- NOTE: no OTP verification record found for this order.'),
    meta_data: [
      { key: 'rua_order_number', value: orderNumber },
      { key: 'rua_staff_id', value: metaValue(original, 'rua_staff_id') },
      { key: 'rua_staff_name', value: staffName },
      { key: 'rua_shop', value: metaValue(original, 'rua_shop') },
      { key: 'rua_otp_verified_at', value: metaValue(original, 'rua_otp_verified_at') },
      { key: 'rua_otp_phone', value: metaValue(original, 'rua_otp_phone') },
      { key: 'rua_edited_from', value: String(original.id) },
    ],
  };
  if (original.customer_id) payload.customer_id = original.customer_id;
  const auth = wcAuthHeader();
  const createRes = await fetch('https://ruahome.in/wp-json/wc/v3/orders', {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!createRes.ok) {
    const text = await createRes.text().catch(() => '');
    throw new Error('Could not save edited order: HTTP ' + createRes.status + ' ' + text.slice(0, 300));
  }
  const newOrder = await createRes.json();
  await cancelOrderWithNote(original.id, 'Edited by ' + staffName + '; replaced by order ' + orderNumber + ' (#' + newOrder.id + ').');
  return newOrder;
}

// Orders for the sales app's own "my pending orders" screen: only this
// staff member's orders that are still 'processing' (i.e. not yet
// dispatched), with enough per-line detail (product/variation ids) that the
// staff member can adjust quantities, remove items, or add new ones.
async function fetchMyOrders(staffId) {
  const auth = wcAuthHeader();
  const params = new URLSearchParams({ per_page: '100', orderby: 'date', order: 'desc', status: 'processing' });
  const response = await fetch('https://ruahome.in/wp-json/wc/v3/orders?' + params.toString(), {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('WooCommerce orders unavailable: HTTP ' + response.status);
  const items = await response.json();
  return items
    .filter(o => o.payment_method === 'rua-sales-app' && metaValue(o, 'rua_staff_id') === String(staffId))
    .map(o => ({
      id: o.id,
      orderNumber: metaValue(o, 'rua_order_number') || ('#' + o.id),
      shop: metaValue(o, 'rua_shop') || o.billing?.first_name || '',
      status: o.status,
      dateCreated: o.date_created,
      total: o.total,
      poPendingApproval: metaValue(o, 'rua_po_pending_approval') === 'yes',
      lineItems: (o.line_items || []).map(li => ({
        productId: li.product_id,
        variationId: li.variation_id || null,
        name: li.name,
        quantity: li.quantity,
        total: li.total,
      })),
    }));
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > maxBytes) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

export function createApp(requestPage = bridgeRequest, requestWcPage = bridgeWcRequest) {
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
      return;
    }
    try {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await readFile(new URL('./index.html', import.meta.url)));
      } else if (req.method === 'GET' && req.url === '/orders') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(await readFile(new URL('./orders.html', import.meta.url)));
      } else if (req.method === 'GET' && /^\/confirm\/[0-9a-f]{64}$/.test(req.url)) {
        // Path form, e.g. /confirm/<token> -- used by the WhatsApp template's
        // dynamic URL button (Meta appends the token after the base URL).
        const token = req.url.split('/')[2];
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderConfirmPage(token, getConfirmation(token)));
      } else if (req.method === 'GET' && req.url.startsWith('/confirm?')) {
        // Query-string form, e.g. /confirm?t=<token> -- used by the SMS link,
        // since Airtel's DLT "Dynamic URL" whitelisting requires the fixed
        // part of the URL to end in '?' rather than carry a path segment.
        const token = new URL(req.url, 'http://internal').searchParams.get('t') || '';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderConfirmPage(token, getConfirmation(token)));
      } else if (req.method === 'GET' && /^\/order\/\d+$/.test(req.url)) {
        const id = req.url.split('/')[2];
        const order = await fetchWooOrderRaw(id);
        const shop = order.billing?.phone ? await findShopByPhone(order.billing.phone).catch(() => null) : null;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderOrderHtml(order, shop));
      } else if (req.method === 'GET' && req.url === '/api/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ confirmationMethod: process.env.ORDER_CONFIRMATION_METHOD === 'link' ? 'link' : 'otp' }));
      } else if (req.method === 'GET' && req.url === '/api/catalogue') {
        const products = await loadCatalogue(requestPage, requestWcPage);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(products));
      } else if (req.method === 'GET' && req.url === '/api/staff') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(staffDirectory()));
      } else if (req.method === 'GET' && req.url === '/api/managers') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(managerDirectory()));
      } else if (req.method === 'GET' && (req.url === '/api/orders' || req.url.startsWith('/api/orders?'))) {
        const query = new URL(req.url, 'http://internal');
        const list = await fetchRuaOrders(query.searchParams.get('status') || undefined);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(list));
      } else if (req.method === 'POST' && /^\/api\/orders\/\d+\/status$/.test(req.url)) {
        const id = req.url.split('/')[3];
        const body = await readJsonBody(req);
        const updated = await updateWooOrderStatus(id, String(body.status || ''));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, status: updated.status }));
      } else if (req.method === 'POST' && /^\/api\/orders\/\d+\/approve-po$/.test(req.url)) {
        const id = req.url.split('/')[3];
        const body = await readJsonBody(req);
        const managerName = String(body.managerName || '').trim();
        if (!managerName) throw badRequest('managerName is required');
        const updated = await approvePoOrder(id, managerName);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, status: updated.status }));
      } else if (req.method === 'GET' && req.url.startsWith('/api/my-orders?')) {
        const query = new URL(req.url, 'http://internal');
        const staffId = query.searchParams.get('staffId');
        if (!staffId) throw badRequest('staffId is required');
        const list = await fetchMyOrders(staffId);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(list));
      } else if (req.method === 'PUT' && /^\/api\/orders\/\d+$/.test(req.url)) {
        const id = req.url.split('/')[3];
        const body = await readJsonBody(req);
        const updated = await editStaffOrder(id, String(body.staffId ?? ''), body.lines);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, id: updated.id }));
      } else if (req.method === 'DELETE' && /^\/api\/orders\/\d+(\?.*)?$/.test(req.url)) {
        const query = new URL(req.url, 'http://internal');
        const id = query.pathname.split('/')[3];
        const staffId = query.searchParams.get('staffId');
        if (!staffId) throw badRequest('staffId is required');
        await cancelStaffOrder(id, staffId);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      } else if (req.method === 'GET' && req.url.startsWith('/api/shop?')) {
        const query = new URL(req.url, 'http://internal');
        const shop = await findShopByPhone(query.searchParams.get('phone'));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(shop || {}));
      } else if (req.method === 'GET' && req.url.startsWith('/api/shops')) {
        const query = new URL(req.url, 'http://internal');
        const shops = await listShops(query.searchParams.get('search'));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(shops));
      } else if (req.method === 'POST' && req.url === '/api/shop') {
        const body = await readJsonBody(req);
        const digits = String(body.phone || '').replace(/\D/g, '');
        const existing = digits.length === 10 ? await findShopByPhone(digits).catch(() => null) : null;
        let panUrl = existing?.panUrl || '';
        let aadhaarUrl = existing?.aadhaarUrl || '';
        if (body.panPhoto) panUrl = await uploadShopPhoto(body.panPhoto, 'pan-' + digits);
        if (body.aadhaarPhoto) aadhaarUrl = await uploadShopPhoto(body.aadhaarPhoto, 'aadhaar-' + digits);
        const latitude = body.latitude != null ? Number(body.latitude) : (existing?.latitude ?? null);
        const longitude = body.longitude != null ? Number(body.longitude) : (existing?.longitude ?? null);
        const shop = await upsertShop({
          name: body.name,
          address: body.address,
          phone: digits,
          secondaryPhone: body.secondaryPhone,
          gst: body.gst,
          panUrl,
          aadhaarUrl,
          latitude,
          longitude,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(shop));
      } else if (req.method === 'POST' && req.url === '/api/otp/send') {
        const body = await readJsonBody(req);
        const order = Array.isArray(body.lines) ? { lines: body.lines } : null;
        const result = await sendOtp(String(body.phone || ''), order);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
      } else if (req.method === 'POST' && req.url === '/api/otp/verify') {
        const body = await readJsonBody(req);
        const ok = verifyOtp(String(body.phone || ''), String(body.code || ''));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok }));
      } else if (req.method === 'POST' && req.url === '/api/confirm/request') {
        const body = await readJsonBody(req);
        const order = Array.isArray(body.lines) ? { lines: body.lines } : null;
        const result = await sendConfirmationLink(String(body.phone || ''), order, req);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
      } else if (req.method === 'GET' && req.url.startsWith('/api/confirm/status?')) {
        const query = new URL(req.url, 'http://internal');
        const entry = getConfirmation(query.searchParams.get('token') || '');
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ confirmed: !!entry?.confirmedAt, confirmedAt: entry?.confirmedAt ? new Date(entry.confirmedAt).toISOString() : null }));
      } else if (req.method === 'POST' && /^\/api\/confirm\/[0-9a-f]{64}$/.test(req.url)) {
        const token = req.url.split('/')[3];
        const entry = confirmToken(token);
        if (!entry) throw badRequest('This confirmation link has expired or is invalid');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      } else if (req.method === 'POST' && req.url === '/api/orders') {
        const body = await readJsonBody(req);
        const clientOrderId = body.clientOrderId ? String(body.clientOrderId) : null;
        if (clientOrderId) {
          // Same order submitted twice (double-tap on Confirm, a dropped response that
          // the client retried, or the same queued order synced more than once) --
          // return the order already on record instead of creating a second WooCommerce order.
          const existing = (await readOrders()).find(o => o.clientOrderId === clientOrderId);
          if (existing) {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
              ok: true,
              orderNumber: existing.orderNumber,
              synced: !!existing.wooOrderId,
              duplicate: true,
            }));
            return;
          }
        }
        // Three ways an order can carry proof it's genuine: a typed-and-matched
        // OTP, a tapped confirmation link, or (useSignedPo) a photo of a signed
        // & sealed PO -- the last one skips customer verification entirely and
        // is checked by a manager instead (see approvePoOrder), so it carries
        // no otpVerifiedAt at all.
        const useSignedPo = body.confirmationMethod === 'po';
        const otpVerifiedAt = useSignedPo ? null : (consumeOtpVerification(String(body.phone || '')) || consumeConfirmation(String(body.phone || '')));
        const orderNumber = await nextOrderNumber();
        let poUrl = null;
        if (useSignedPo) {
          if (!body.poPhoto) throw badRequest('Attach a photo of the signed PO');
          poUrl = await uploadShopPhoto(body.poPhoto, 'po-' + orderNumber);
        }
        const order = { ...body, orderNumber, receivedAt: new Date().toISOString(), otpVerifiedAt, useSignedPo, poUrl };
        delete order.poPhoto; // the base64 image itself never needs to sit in orders.json -- poUrl is the lasting record
        let wooOrder = null, wooError = null;
        try { wooOrder = await createWooOrder(order); }
        catch (err) { wooError = err.message; console.error('WooCommerce order error:', err); }
        order.wooOrderId = wooOrder?.id ?? null;
        await writeOrder(order);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          ok: true,
          orderNumber,
          synced: !!wooOrder,
          warning: wooError ? 'Order saved locally but could not sync to WooCommerce yet: ' + wooError : undefined,
        }));
      }else {
        res.writeHead(404).end();
      }
    }
    catch(err) {
      console.error('Request error:', err);
      if (res.headersSent) res.end();
      else res.writeHead(err.statusCode || 503, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ error: err.statusCode ? err.message : 'Catalogue unavailable' }));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(process.env.PORT || 3000, process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
}
