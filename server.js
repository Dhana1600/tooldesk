require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { downloadImageToPublic } = require('./lib/image-downloader');

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';

app.set('trust proxy', 1);

const DATA_DIR = path.join(__dirname, 'data');
const IMAGES_DIR = path.join(__dirname, 'public', 'images');
const CATALOG_PATH = path.join(DATA_DIR, 'catalog.json');
const PRODUCTS_CACHE_PATH = path.join(DATA_DIR, 'products.json');
const ORDERS_PATH = path.join(DATA_DIR, 'orders.json');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const OVERRIDES_PATH = path.join(DATA_DIR, 'product-overrides.json');
const USERS_PATH = path.join(DATA_DIR, 'users.json');
const SESSIONS_PATH = path.join(DATA_DIR, 'sessions.json');
const AUDIT_LOG_PATH = path.join(DATA_DIR, 'audit.log');

const SESSION_COOKIE_NAME = 'tooldesk_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const ALLOWED_ORDER_STATUSES = new Set([
  'PENDING',
  'PENDING_REVIEW',
  'PAID',
  'REJECTED',
  'QUEUED',
  'NOTIFIED',
  'FULFILLED',
  'SUPPLIER_FAILED',
  'CANCELLED',
]);

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

fs.mkdirSync(DATA_DIR, { recursive: true });

// Serialize file writes so concurrent orders, syncs, or settings updates do not race.
let writeQueue = Promise.resolve();
function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

function appendAudit(entry) {
  try {
    fs.appendFileSync(AUDIT_LOG_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (err) {
    console.error('AUDIT_LOG_ERR:', err.message);
  }
}

function getEnvDefaultSettings() {
  const rawMarkup = process.env.MARKUP_PERCENT;
  const parsedMarkup = rawMarkup !== undefined && String(rawMarkup).trim() !== '' ? Number(rawMarkup) : 20;
  const markupPercent = Number.isFinite(parsedMarkup) && parsedMarkup >= 0 ? parsedMarkup : 20;

  const autoPurchaseEnabled =
    String(process.env.AUTO_PURCHASE_ENABLED || 'false').trim().toLowerCase() === 'true';

  const rawMax = process.env.AUTO_PURCHASE_MAX_AMOUNT;
  const parsedMax = rawMax !== undefined && String(rawMax).trim() !== '' ? Number(rawMax) : 50;
  const autoPurchaseMaxAmount = Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 50;

  const parsedInterval = Number(process.env.SUPPLIER_SYNC_INTERVAL_MINUTES);
  const supplierSyncIntervalMinutes = Math.max(
    5,
    Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval : 15
  );

  return {
    markupPercent,
    autoPurchaseEnabled,
    autoPurchaseMaxAmount,
    supplierSyncIntervalMinutes,
  };
}

function normalizeSettings(input, fallback) {
  const base = fallback || getEnvDefaultSettings();
  const markupNum = input && input.markupPercent !== undefined ? Number(input.markupPercent) : base.markupPercent;
  const maxNum = input && input.autoPurchaseMaxAmount !== undefined ? Number(input.autoPurchaseMaxAmount) : base.autoPurchaseMaxAmount;
  const intervalNum =
    input && input.supplierSyncIntervalMinutes !== undefined
      ? Number(input.supplierSyncIntervalMinutes)
      : base.supplierSyncIntervalMinutes;

  return {
    markupPercent: Number.isFinite(markupNum) && markupNum >= 0 ? Number(markupNum.toFixed(2)) : base.markupPercent,
    autoPurchaseEnabled:
      input && typeof input.autoPurchaseEnabled === 'boolean'
        ? input.autoPurchaseEnabled
        : base.autoPurchaseEnabled,
    autoPurchaseMaxAmount:
      Number.isFinite(maxNum) && maxNum >= 0 ? Number(maxNum.toFixed(2)) : base.autoPurchaseMaxAmount,
    supplierSyncIntervalMinutes: Math.max(
      5,
      Number.isFinite(intervalNum) && intervalNum > 0 ? Math.floor(intervalNum) : base.supplierSyncIntervalMinutes
    ),
  };
}

function loadInitialSettingsSync() {
  const defaults = getEnvDefaultSettings();
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const raw = fs.readFileSync(SETTINGS_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      return normalizeSettings(parsed, defaults);
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, `${JSON.stringify(defaults, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn('Could not read data/settings.json, using env defaults:', err.message);
  }
  return defaults;
}

let runtimeSettings = loadInitialSettingsSync();
let supplierSyncTimer = null;

function getSettings() {
  return { ...runtimeSettings };
}

function getSupplierBaseUrl() {
  return String(process.env.SUPPLIER_API_BASE_URL || 'https://canboso.com')
    .trim()
    .replace(/\/+$/, '');
}

function getSupplierApiKey() {
  return String(process.env.SUPPLIER_API_KEY || '').trim();
}

function getSupplierProductsUrl() {
  return String(process.env.SUPPLIER_PRODUCTS_URL || '').trim();
}

function getTelegramChatId() {
  return String(
    process.env.TELEGRAM_CHAT_ID ||
      process.env.TELEGRAM_ADMIN_CHAT_ID ||
      process.env.ADMIN_CHAT_ID ||
      ''
  ).trim();
}

function getSupplierHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    'x-api-key': apiKey,
  };
}

function calculateSellPrice(basePrice, markupPercent) {
  return Number((basePrice * (1 + markupPercent / 100)).toFixed(2));
}

async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
}

async function readJsonArray(filePath, fallback = []) {
  const parsed = await readJsonFile(filePath, fallback);
  return Array.isArray(parsed) ? parsed : fallback;
}

async function readProductOverrides() {
  const parsed = await readJsonFile(OVERRIDES_PATH, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

async function writeJsonFile(filePath, data) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

/**
 * Merge a catalog item with persistent admin overrides and compute sellPrice/price/inStock.
 * @param {object} item
 * @param {Record<string, object>} overridesMap
 * @param {number} markupPercent
 * @returns {object}
 */
function resolveProductWithOverrides(item, overridesMap, markupPercent) {
  const override = overridesMap[item.id] || {};
  const supplierPrice = Number(item.supplierPrice ?? item.price) || 0;
  const stock = typeof item.stock === 'number' ? item.stock : 0;

  const hidden = override.hidden !== undefined ? Boolean(override.hidden) : Boolean(item.hidden);
  const featured = override.featured !== undefined ? Boolean(override.featured) : Boolean(item.featured ?? item.hot);
  const category =
    typeof override.category === 'string' && override.category.trim()
      ? override.category.trim().toLowerCase()
      : String(item.category || 'productivity').trim().toLowerCase();

  const hasCustomPrice =
    override.customSellPrice !== undefined &&
    override.customSellPrice !== null &&
    override.customSellPrice !== '' &&
    Number.isFinite(Number(override.customSellPrice)) &&
    Number(override.customSellPrice) >= 0;

  const customSellPrice = hasCustomPrice ? Number(Number(override.customSellPrice).toFixed(2)) : null;
  const computedSellPrice = item.supplierPrice !== undefined
    ? calculateSellPrice(supplierPrice, markupPercent)
    : Number((Number(item.price) || 0).toFixed(2));
  const sellPrice = customSellPrice !== null ? customSellPrice : computedSellPrice;
  const rawCustomImage = override.customImage !== undefined ? override.customImage : item.customImage;
  const customImage =
    typeof rawCustomImage === 'string' && rawCustomImage.trim()
      ? rawCustomImage.trim()
      : null;

  return {
    raw: item,
    hidden,
    featured,
    customSellPrice,
    computedSellPrice,
    customImage,
    supplierPrice,
    publicProduct: {
      id: item.id,
      name: item.name,
      category,
      icon: item.icon || item.name.slice(0, 2).toUpperCase(),
      badge: featured ? 'Featured' : (item.badge || 'Digital Key'),
      hot: featured,
      featured,
      cycle: item.cycle || 'Digital License',
      description: item.description || '',
      features: Array.isArray(item.features) ? item.features : [],
      stock,
      sold: typeof item.sold === 'number' ? item.sold : 0,
      inStock: stock > 0,
      price: sellPrice,
      sellPrice,
      customImage,
    },
  };
}

function toAdminProductView(resolved) {
  return {
    ...resolved.publicProduct,
    supplierPrice: resolved.supplierPrice,
    computedSellPrice: resolved.computedSellPrice,
    customSellPrice: resolved.customSellPrice,
    customImage: resolved.customImage,
    hidden: resolved.hidden,
    source: resolved.raw.source || 'local',
  };
}

async function refreshProductsCacheFile() {
  try {
    const settings = getSettings();
    const [catalog, overrides] = await Promise.all([
      readJsonArray(CATALOG_PATH, []),
      readProductOverrides(),
    ]);
    if (catalog.length === 0) return [];
    const publicList = catalog
      .map((item) => resolveProductWithOverrides(item, overrides, settings.markupPercent))
      .filter((r) => !r.hidden)
      .map((r) => r.publicProduct);
    await enqueueWrite(() => writeJsonFile(PRODUCTS_CACHE_PATH, publicList));
    return publicList;
  } catch (err) {
    console.warn('Could not refresh data/products.json:', err.message);
    return [];
  }
}

async function loadCatalogOrFallback() {
  const catalog = await readJsonArray(CATALOG_PATH, []);
  if (catalog.length > 0) return catalog;
  return readJsonArray(PRODUCTS_CACHE_PATH, []);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatOrderMessage(order) {
  const safeNotes = order.notes ? escapeHtml(order.notes) : '<i>None provided</i>';
  const unitPrice = Number(order.unitPrice ?? order.sellPrice ?? 0);
  const quantity = Number(order.quantity ?? order.qty ?? 1) || 1;
  const totalAmount = Number(order.totalAmount ?? order.sellPrice ?? unitPrice * quantity);
  const paymentMethod = order.paymentMethod || 'Binance Pay';

  return [
    '<b>New ToolDesk Reseller Order</b>',
    '',
    `<b>Order ID:</b> <code>${escapeHtml(order.orderId)}</code>`,
    `<b>Tool:</b> ${escapeHtml(order.toolName || order.productName)}`,
    `<b>Qty:</b> <code>${escapeHtml(quantity)}</code>`,
    `<b>Payment Method:</b> <code>${escapeHtml(paymentMethod)}</code>`,
    `<b>Unit Price:</b> <code>$${escapeHtml(unitPrice.toFixed(2))}</code> (+${escapeHtml(order.markupPercent ?? 20)}%)`,
    `<b>Total:</b> <code>$${escapeHtml(totalAmount.toFixed(2))}</code>`,
    `<b>Buyer Name:</b> ${escapeHtml(order.buyerName)}`,
    `<b>Contact:</b> <code>${escapeHtml(order.buyerContact)}</code>`,
    `<b>Status:</b> <code>${escapeHtml(order.status)}</code>`,
    `<b>Notes:</b> ${safeNotes}`,
    `<b>Created:</b> <code>${escapeHtml(order.createdAt)}</code>`,
  ].join('\n');
}

async function sendTelegramHtml(htmlText) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = getTelegramChatId();

  if (!botToken || !chatId) {
    return { sent: false, messageId: null, error: 'Telegram credentials not configured.' };
  }

  try {
    const telegramUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
    const response = await fetch(telegramUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10000),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok) {
      const description = data && data.description ? data.description : 'Telegram API request failed.';
      console.error('Telegram API error:', description);
      return { sent: false, messageId: null, error: description };
    }

    return {
      sent: true,
      messageId: data.result && data.result.message_id ? data.result.message_id : null,
      error: null,
    };
  } catch (error) {
    console.error('Error sending Telegram notification:', error);
    return { sent: false, messageId: null, error: error.message || 'Network error' };
  }
}

async function fetchSupplierJson(endpointPath, options = {}) {
  const apiKey = getSupplierApiKey();
  if (!apiKey) {
    return { ok: false, status: null, data: null, error: 'SUPPLIER_API_KEY is not configured.' };
  }

  const baseUrl = getSupplierBaseUrl();
  const url = `${baseUrl}${endpointPath}`;

  try {
    const response = await fetch(url, {
      ...options,
      headers: {
        ...getSupplierHeaders(apiKey),
        ...(options.headers || {}),
      },
      signal: options.signal || AbortSignal.timeout(15000),
    });

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch (_e) {
      parsed = text;
    }

    if (response.status === 401) {
      console.error(`Supplier API 401 Unauthorized on ${endpointPath}: verify SUPPLIER_API_KEY.`);
    } else if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      console.warn(
        `Supplier API 429 Rate Limited on ${endpointPath}${retryAfter ? ` (retry-after: ${retryAfter}s)` : ''}.`
      );
    }

    const ok = response.ok && !(parsed && typeof parsed === 'object' && parsed.ok === false);
    const error = ok
      ? null
      : (parsed && typeof parsed === 'object' && (parsed.message || parsed.error)) ||
        `Supplier API returned HTTP ${response.status}`;

    return { ok, status: response.status, data: parsed, error };
  } catch (error) {
    const msg = error.message || 'Network error reaching supplier API.';
    console.error(`Supplier API network error on ${endpointPath}:`, msg);
    return { ok: false, status: null, data: null, error: msg };
  }
}

function parseNumericPrice(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (typeof val === 'string') {
    const cleaned = val.replace(/,/g, '').match(/[0-9]+(?:\.[0-9]+)?/);
    if (!cleaned) return null;
    const num = Number(cleaned[0]);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }
  if (val && typeof val === 'object') {
    const nested =
      val.amount ??
      val.value ??
      val.price ??
      val.usd ??
      val.price_usd ??
      val.cost ??
      val.unit_price ??
      val.unitPrice;
    if (nested !== undefined && nested !== null) {
      return parseNumericPrice(nested);
    }
  }
  return null;
}

function extractSupplierPrice(raw) {
  if (!raw || typeof raw !== 'object') return 0;

  const majorCandidates = [
    raw.supplierPrice,
    raw.price,
    raw.cost,
    raw.unitPrice,
    raw.unit_price,
    raw.amount,
    raw.price_usd,
    raw.cost_price,
    raw.costPrice,
    raw.data && raw.data.price,
    raw.data && raw.data.amount,
    raw.pricing && raw.pricing.price,
    raw.pricing && raw.pricing.amount,
  ];

  let zeroMatched = false;
  for (const candidate of majorCandidates) {
    if (candidate === undefined || candidate === null) continue;
    const parsed = parseNumericPrice(candidate);
    if (parsed !== null) {
      if (parsed > 0) return Number(parsed.toFixed(2));
      zeroMatched = true;
    }
  }

  const centsCandidates = [
    raw.price_cents,
    raw.priceCents,
    raw.amount_cents,
    raw.amountCents,
    raw.cost_cents,
    raw.costCents,
    raw.unit_price_cents,
    raw.unitPriceCents,
    raw.price && raw.price.cents,
    raw.price && raw.price.amount_cents,
    raw.pricing && raw.pricing.price_cents,
    raw.pricing && raw.pricing.amount_cents,
    raw.data && raw.data.price_cents,
  ];

  for (const candidate of centsCandidates) {
    if (candidate === undefined || candidate === null) continue;
    const cents = parseNumericPrice(candidate);
    if (cents !== null && cents > 0) {
      return Number((cents / 100).toFixed(2));
    }
  }

  return zeroMatched ? 0 : 0;
}

function inferCategory(name, rawCategory) {
  const provided = String(rawCategory || '').trim().toLowerCase();
  if (provided) return provided;

  const lowerName = String(name || '').toLowerCase();
  if (
    lowerName.includes('api') ||
    lowerName.includes('cursor') ||
    lowerName.includes('github') ||
    lowerName.includes('copilot') ||
    lowerName.includes('claude') ||
    lowerName.includes('codex') ||
    lowerName.includes('dev')
  ) {
    return 'devtools';
  }
  if (
    lowerName.includes('vpn') ||
    lowerName.includes('rdp') ||
    lowerName.includes('remote') ||
    lowerName.includes('proxy') ||
    lowerName.includes('desk')
  ) {
    return 'remote';
  }
  return 'productivity';
}

function mapSupplierProduct(raw, index, baseUrl) {
  const rawId = raw.id ?? raw.product_id ?? raw.productId ?? raw.slug ?? raw.code ?? `supplier-${index + 1}`;
  const id = String(rawId).trim();
  const name = String(raw.name ?? raw.title ?? raw.product_name ?? raw.service ?? id).trim();
  const category = inferCategory(name, raw.category ?? raw.type);
  const supplierPrice = extractSupplierPrice(raw);

  const rawStock =
    (raw.availability && raw.availability.available) ??
    raw.stock ??
    raw.quantity ??
    raw.available ??
    raw.in_stock;
  let stock = 50;
  if (typeof rawStock === 'boolean') {
    stock = rawStock ? 99 : 0;
  } else if (rawStock !== undefined && rawStock !== null && String(rawStock).trim() !== '') {
    const parsedStock = Number(rawStock);
    stock = Number.isFinite(parsedStock) && parsedStock >= 0 ? Math.floor(parsedStock) : 0;
  }

  const soldCount = raw.availability && typeof raw.availability.sold === 'number' ? raw.availability.sold : 0;
  const productTypeLabel =
    typeof raw.productType === 'string' && raw.productType.trim()
      ? raw.productType.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
      : null;

  const features = Array.isArray(raw.features)
    ? raw.features.map((f) => String(f).trim()).filter(Boolean)
    : ['Instant digital delivery', '24/7 automated dispatch'];

  return {
    id,
    supplierProductId: raw.id ?? raw.product_id ?? raw.productId ?? id,
    name,
    category,
    icon: typeof raw.icon === 'string' && raw.icon.trim() ? raw.icon.trim().slice(0, 4) : name.slice(0, 2).toUpperCase(),
    badge:
      typeof raw.badge === 'string' && raw.badge.trim()
        ? raw.badge.trim()
        : soldCount >= 50
          ? 'Best Seller'
          : productTypeLabel || 'Instant Key',
    hot: Boolean(raw.hot || raw.featured || soldCount >= 50),
    supplierPrice,
    stock,
    sold: soldCount,
    cycle: String(raw.cycle ?? raw.duration ?? raw.validity ?? productTypeLabel ?? 'Digital License').trim(),
    autoFulfillUrl: `${baseUrl}/api/v2/telegram-buyer/purchase`,
    source: 'supplier',
    description: String(raw.description ?? raw.details ?? raw.summary ?? 'Automated digital utility license.').trim(),
    features,
  };
}

async function syncSupplierCatalog() {
  let payload = null;
  let status = null;

  if (getSupplierApiKey()) {
    const result = await fetchSupplierJson('/api/v2/telegram-buyer/products', { method: 'GET' });
    if (!result.ok) {
      return { ok: false, status: result.status, error: result.error };
    }
    payload = result.data;
    status = result.status;
  } else if (getSupplierProductsUrl()) {
    try {
      const adminKey = process.env.ADMIN_SYNC_KEY || '';
      const res = await fetch(getSupplierProductsUrl(), {
        headers: adminKey ? { 'x-admin-key': adminKey, 'x-admin-sync-key': adminKey } : {},
        signal: AbortSignal.timeout(15000),
      });
      status = res.status;
      if (!res.ok) {
        return { ok: false, status: res.status, error: `SUPPLIER_PRODUCTS_URL returned HTTP ${res.status}` };
      }
      payload = await res.json();
    } catch (err) {
      return { ok: false, status: null, error: err.message || 'Network error fetching SUPPLIER_PRODUCTS_URL.' };
    }
  } else {
    return { ok: false, status: null, error: 'SUPPLIER_API_KEY is not configured.' };
  }

  const rawItems = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? (Array.isArray(payload.products)
          ? payload.products
          : Array.isArray(payload.items)
            ? payload.items
            : Array.isArray(payload.data)
              ? payload.data
              : Array.isArray(payload.result)
                ? payload.result
                : null)
      : null;

  if (!rawItems) {
    return { ok: false, status, error: 'Unexpected supplier products response format.' };
  }

  const baseUrl = getSupplierBaseUrl();
  const mappedCatalog = rawItems.map((item, idx) => mapSupplierProduct(item, idx, baseUrl));
  const { markupPercent } = getSettings();
  const overrides = await readProductOverrides();
  const resolved = mappedCatalog.map((item) => resolveProductWithOverrides(item, overrides, markupPercent));
  const publicProducts = resolved.filter((r) => !r.hidden).map((r) => r.publicProduct);

  await enqueueWrite(async () => {
    await writeJsonFile(CATALOG_PATH, mappedCatalog);
    await writeJsonFile(PRODUCTS_CACHE_PATH, publicProducts);
  });

  return {
    ok: true,
    syncedAt: new Date().toISOString(),
    count: mappedCatalog.length,
    markupPercent,
    products: publicProducts,
  };
}

function triggerAutoFulfillWebhook(payload) {
  const webhookUrl = process.env.AUTO_FULFILL_WEBHOOK_URL;
  if (!webhookUrl || !String(webhookUrl).trim()) {
    return false;
  }

  setImmediate(async () => {
    try {
      const response = await fetch(String(webhookUrl).trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        console.error(`Auto-fulfill webhook returned HTTP ${response.status} for ${payload.orderId}`);
      }
    } catch (error) {
      console.error(`Auto-fulfill webhook error for ${payload.orderId}:`, error.message || error);
    }
  });

  return true;
}

async function updateOrderRecord(orderId, updater) {
  let updatedOrder = null;
  await enqueueWrite(async () => {
    const orders = await readJsonArray(ORDERS_PATH, []);
    const idx = orders.findIndex((o) => String(o.orderId) === String(orderId) || String(o.id) === String(orderId));
    if (idx !== -1) {
      orders[idx] = updater(orders[idx]);
      updatedOrder = orders[idx];
      await writeJsonFile(ORDERS_PATH, orders);
    }
  });
  return updatedOrder;
}

function triggerSupplierPurchase(orderRecord, matchedProduct) {
  const settings = getSettings();
  const apiKey = getSupplierApiKey();
  if (!settings.autoPurchaseEnabled || !apiKey) {
    return false;
  }

  const supplierProductId = matchedProduct
    ? (matchedProduct.supplierProductId ?? matchedProduct.id)
    : orderRecord.productId;

  setImmediate(async () => {
    const attemptedAt = new Date().toISOString();
    const result = await fetchSupplierJson('/api/v2/telegram-buyer/purchase', {
      method: 'POST',
      body: JSON.stringify({
        product_id: supplierProductId,
        productId: supplierProductId,
        quantity: orderRecord.quantity || 1,
        orderId: orderRecord.orderId,
        buyerName: orderRecord.buyerName,
        buyerContact: orderRecord.buyerContact,
        notes: orderRecord.notes,
      }),
    });

    const newStatus = result.ok ? 'FULFILLED' : 'SUPPLIER_FAILED';

    await updateOrderRecord(orderRecord.orderId, (existing) => ({
      ...existing,
      status: newStatus,
      updatedAt: new Date().toISOString(),
      supplierPurchase: {
        attemptedAt,
        ok: result.ok,
        httpStatus: result.status,
        error: result.error,
        response: result.data,
      },
    }));

    const summarySnippet = result.data && typeof result.data === 'object'
      ? JSON.stringify(result.data).slice(0, 600)
      : String(result.data || result.error || 'No details').slice(0, 600);

    const followUpHtml = result.ok
      ? [
          '<b>Supplier Auto-Purchase FULFILLED</b>',
          '',
          `<b>Order ID:</b> <code>${escapeHtml(orderRecord.orderId)}</code>`,
          `<b>Tool:</b> ${escapeHtml(orderRecord.toolName)}`,
          `<b>Status:</b> <code>${escapeHtml(newStatus)}</code>`,
          `<b>Supplier Details:</b> <code>${escapeHtml(summarySnippet)}</code>`,
        ].join('\n')
      : [
          '<b>Supplier Auto-Purchase SUPPLIER_FAILED</b>',
          '',
          `<b>Order ID:</b> <code>${escapeHtml(orderRecord.orderId)}</code>`,
          `<b>Tool:</b> ${escapeHtml(orderRecord.toolName)}`,
          `<b>Status:</b> <code>${escapeHtml(newStatus)}</code>`,
          `<b>Error:</b> <code>${escapeHtml(result.error || 'Unknown error')}</code>`,
        ].join('\n');

    await sendTelegramHtml(followUpHtml);
  });

  return true;
}

function matchAdminKey(req, allowIfUnset) {
  const expectedKey = process.env.ADMIN_SYNC_KEY;
  if (!expectedKey || !String(expectedKey).trim()) {
    return allowIfUnset;
  }

  const headerKey =
    req.get('x-admin-sync-key') ||
    req.get('x-admin-key') ||
    (req.get('authorization') || '').replace(/^Bearer\s+/i, '');

  const expectedBuf = Buffer.from(String(expectedKey).trim(), 'utf8');
  const providedBuf = Buffer.from(String(headerKey || '').trim(), 'utf8');

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function isAuthorizedSyncRequest(req) {
  return matchAdminKey(req, true);
}

function requireAdminAuth(req, res, next) {
  if (!matchAdminKey(req, false)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized: invalid or missing ADMIN_SYNC_KEY.' });
  }
  return next();
}

function normalizeCatalogItem(raw, index) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Catalog item at index ${index} must be an object.`);
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const category = typeof raw.category === 'string' ? raw.category.trim().toLowerCase() : 'productivity';
  const supplierPrice = Number(raw.supplierPrice ?? raw.price ?? 0);
  const stock = raw.stock === undefined ? 0 : Number(raw.stock);

  if (!id || !name || !category) {
    throw new Error(`Catalog item at index ${index} requires non-empty id, name, and category.`);
  }
  if (!Number.isFinite(supplierPrice) || supplierPrice < 0) {
    throw new Error(`Catalog item "${id}" must have a valid non-negative supplierPrice.`);
  }
  if (!Number.isFinite(stock) || stock < 0) {
    throw new Error(`Catalog item "${id}" must have a valid non-negative stock count.`);
  }

  const normalized = {
    id,
    name,
    category,
    icon: typeof raw.icon === 'string' && raw.icon.trim() ? raw.icon.trim().slice(0, 4) : name.slice(0, 2).toUpperCase(),
    badge: typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim() : 'Digital Key',
    hot: Boolean(raw.hot),
    supplierPrice: Number(supplierPrice.toFixed(2)),
    stock: Math.floor(stock),
    sold: typeof raw.sold === 'number' ? raw.sold : 0,
    cycle: typeof raw.cycle === 'string' && raw.cycle.trim() ? raw.cycle.trim() : 'Digital License',
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    features: Array.isArray(raw.features) ? raw.features.map((f) => String(f).trim()).filter(Boolean) : [],
  };

  if (typeof raw.autoFulfillUrl === 'string' && raw.autoFulfillUrl.trim()) {
    normalized.autoFulfillUrl = raw.autoFulfillUrl.trim();
  }
  if (raw.supplierProductId !== undefined) {
    normalized.supplierProductId = raw.supplierProductId;
  }

  return normalized;
}

function buildCategoriesSummary(publicProducts) {
  const counts = new Map();
  for (const product of publicProducts) {
    const cat = product.category || 'productivity';
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function sortProducts(list, sortKey) {
  const copy = [...list];
  if (sortKey === 'price_asc') {
    copy.sort((a, b) => a.sellPrice - b.sellPrice || Number(b.inStock) - Number(a.inStock));
  } else if (sortKey === 'price_desc') {
    copy.sort((a, b) => b.sellPrice - a.sellPrice || Number(b.inStock) - Number(a.inStock));
  } else if (sortKey === 'name_asc') {
    copy.sort((a, b) => a.name.localeCompare(b.name));
  } else {
    copy.sort((a, b) => Number(b.featured) - Number(a.featured) || Number(b.inStock) - Number(a.inStock));
  }
  return copy;
}

// Customer authentication & session helpers
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;

  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function toPublicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    telegramHandle: user.telegramHandle || '',
    createdAt: user.createdAt,
  };
}

function parseCookies(req) {
  const header = req.headers && req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;

  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch (_e) {
        cookies[key] = val;
      }
    }
  });
  return cookies;
}

function hashSessionToken(rawToken) {
  const secret = process.env.SESSION_SECRET || '';
  return crypto
    .createHmac('sha256', secret || 'tooldesk-session-hash')
    .update(String(rawToken))
    .digest('hex');
}

function isSecureCookieRequest(req) {
  return Boolean(req.secure || req.get('x-forwarded-proto') === 'https');
}

function setSessionCookie(res, rawToken, req) {
  const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecureCookieRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res, req) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecureCookieRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

async function createUserSession(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const now = Date.now();

  await enqueueWrite(async () => {
    const sessions = await readJsonArray(SESSIONS_PATH, []);
    const active = sessions.filter((s) => s && s.expiresAt && s.expiresAt > now);
    active.push({
      tokenHash,
      userId,
      createdAt: new Date(now).toISOString(),
      expiresAt: now + SESSION_TTL_MS,
    });
    await writeJsonFile(SESSIONS_PATH, active);
  });

  return rawToken;
}

async function removeUserSession(rawToken) {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  await enqueueWrite(async () => {
    const sessions = await readJsonArray(SESSIONS_PATH, []);
    const filtered = sessions.filter((s) => s && s.tokenHash !== tokenHash && s.expiresAt > Date.now());
    await writeJsonFile(SESSIONS_PATH, filtered);
  });
}

async function getAuthenticatedUser(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return null;

  const tokenHash = hashSessionToken(rawToken);
  const now = Date.now();
  const [sessions, users] = await Promise.all([
    readJsonArray(SESSIONS_PATH, []),
    readJsonArray(USERS_PATH, []),
  ]);

  const session = sessions.find((s) => s && s.tokenHash === tokenHash && s.expiresAt > now);
  if (!session) return null;

  const user = users.find((u) => u && u.id === session.userId);
  return user || null;
}

async function requireCustomerAuth(req, res, next) {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({ ok: false, error: 'Authentication required. Please log in.' });
    }
    req.customerUser = user;
    return next();
  } catch (error) {
    console.error('Customer auth check failed:', error);
    return res.status(500).json({ ok: false, error: 'Authentication error.' });
  }
}

function toCustomerOrderView(order) {
  return {
    id: order.id || order.orderId,
    orderId: order.orderId || order.id,
    clientOrderRef: order.clientOrderRef || order.orderId,
    productId: order.productId || null,
    productName: order.productName || order.toolName,
    toolName: order.toolName || order.productName,
    quantity: order.quantity || order.qty || 1,
    qty: order.qty || order.quantity || 1,
    unitPrice: order.unitPrice ?? order.sellPrice,
    sellPrice: order.sellPrice ?? order.totalAmount,
    totalAmount: order.totalAmount ?? order.sellPrice,
    paymentMethod: order.paymentMethod || 'Binance Pay',
    buyerName: order.buyerName,
    buyerContact: order.buyerContact,
    notes: order.notes || '',
    status: order.status,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt || null,
  };
}

app.post('/api/auth/signup', async (req, res) => {
  const { name, email, password, telegramHandle } = req.body || {};

  const trimmedName = typeof name === 'string' ? name.trim() : '';
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const rawPassword = typeof password === 'string' ? password : '';
  const trimmedTelegram = typeof telegramHandle === 'string' ? telegramHandle.trim() : '';

  if (!trimmedName || !normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({ ok: false, error: 'Please provide your name and a valid email address.' });
  }
  if (rawPassword.length < 6) {
    return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters long.' });
  }

  try {
    let createdUser = null;
    let duplicateFound = false;

    await enqueueWrite(async () => {
      const users = await readJsonArray(USERS_PATH, []);
      if (users.some((u) => u && String(u.email).toLowerCase() === normalizedEmail)) {
        duplicateFound = true;
        return;
      }

      createdUser = {
        id: `usr_${crypto.randomUUID()}`,
        name: trimmedName,
        email: normalizedEmail,
        telegramHandle: trimmedTelegram,
        passwordHash: hashPassword(rawPassword),
        createdAt: new Date().toISOString(),
      };
      users.push(createdUser);
      await writeJsonFile(USERS_PATH, users);
    });

    if (duplicateFound) {
      return res.status(409).json({ ok: false, error: 'An account with this email already exists.' });
    }

    const token = await createUserSession(createdUser.id);
    setSessionCookie(res, token, req);

    return res.status(201).json({ ok: true, user: toPublicUser(createdUser) });
  } catch (error) {
    console.error('Signup error:', error);
    return res.status(500).json({ ok: false, error: 'Failed to create account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const rawPassword = typeof password === 'string' ? password : '';

  if (!normalizedEmail || !rawPassword) {
    return res.status(400).json({ ok: false, error: 'Email and password are required.' });
  }

  try {
    const users = await readJsonArray(USERS_PATH, []);
    const user = users.find((u) => u && String(u.email).toLowerCase() === normalizedEmail);

    if (!user || !verifyPassword(rawPassword, user.passwordHash)) {
      return res.status(401).json({ ok: false, error: 'Invalid email or password.' });
    }

    const token = await createUserSession(user.id);
    setSessionCookie(res, token, req);

    return res.json({ ok: true, user: toPublicUser(user) });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ ok: false, error: 'Failed to log in.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const cookies = parseCookies(req);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    await removeUserSession(rawToken);
    clearSessionCookie(res, req);
    return res.json({ ok: true });
  } catch (error) {
    console.error('Logout error:', error);
    clearSessionCookie(res, req);
    return res.json({ ok: true });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      return res.json({ authenticated: false, user: null });
    }
    return res.json({ authenticated: true, user: toPublicUser(user) });
  } catch (error) {
    console.error('Auth me error:', error);
    return res.json({ authenticated: false, user: null });
  }
});

app.get('/api/my-orders', requireCustomerAuth, async (req, res) => {
  try {
    const user = req.customerUser;
    const userEmail = String(user.email || '').toLowerCase();
    const orders = await readJsonArray(ORDERS_PATH, []);

    const userOrders = orders
      .filter((order) => {
        if (order.userId && order.userId === user.id) return true;
        if (order.buyerEmail && String(order.buyerEmail).toLowerCase() === userEmail) return true;
        if (order.buyerContact && String(order.buyerContact).trim().toLowerCase() === userEmail) return true;
        return false;
      })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(toCustomerOrderView);

    return res.json({ ok: true, orders: userOrders });
  } catch (error) {
    console.error('My orders error:', error);
    return res.status(500).json({ ok: false, error: 'Failed to load your orders.' });
  }
});

async function handleHealth(_req, res) {
  const settings = getSettings();
  const [catalog, orders] = await Promise.all([
    loadCatalogOrFallback(),
    readJsonArray(ORDERS_PATH, []),
  ]);
  res.json({
    ok: true,
    productsCount: catalog.length,
    ordersCount: orders.length,
    markupPercent: settings.markupPercent,
    supplierConfigured: Boolean(getSupplierApiKey() || getSupplierProductsUrl()),
    autoPurchaseEnabled: settings.autoPurchaseEnabled,
    autoPurchaseMaxAmount: settings.autoPurchaseMaxAmount,
    syncIntervalMinutes: settings.supplierSyncIntervalMinutes,
  });
}

app.get('/health', handleHealth);
app.get('/api/health', handleHealth);

app.get('/api/products', async (req, res) => {
  try {
    const settings = getSettings();
    const [catalog, overrides] = await Promise.all([
      loadCatalogOrFallback(),
      readProductOverrides(),
    ]);

    const visibleProducts = catalog
      .map((item) => resolveProductWithOverrides(item, overrides, settings.markupPercent))
      .filter((r) => !r.hidden)
      .map((r) => r.publicProduct);

    const hasStorefrontQuery =
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.q !== undefined ||
      req.query.category !== undefined ||
      req.query.inStock !== undefined ||
      req.query.sort !== undefined ||
      req.query.envelope !== undefined;

    // Preserve plain array response when called with no query params (used by Telegram bot)
    if (!hasStorefrontQuery) {
      return res.json(visibleProducts);
    }

    const categories = buildCategoriesSummary(visibleProducts);
    const queryText = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const categoryFilter = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
    const inStockOnly = req.query.inStock === 'true' || req.query.inStock === '1';
    const sortKey = typeof req.query.sort === 'string' ? req.query.sort.trim() : 'featured';

    let filtered = visibleProducts;
    if (queryText) {
      filtered = filtered.filter((item) =>
        item.name.toLowerCase().includes(queryText) ||
        item.category.toLowerCase().includes(queryText) ||
        item.description.toLowerCase().includes(queryText) ||
        item.id.toLowerCase().includes(queryText)
      );
    }
    if (categoryFilter && categoryFilter !== 'all') {
      filtered = filtered.filter((item) => item.category === categoryFilter);
    }
    if (inStockOnly) {
      filtered = filtered.filter((item) => item.inStock);
    }

    const sorted = sortProducts(filtered, sortKey);
    const total = sorted.length;

    const hasPaginationParams = req.query.page !== undefined || req.query.limit !== undefined;
    let page = 1;
    let limit = total || 12;
    let totalPages = 1;
    let pagedProducts = sorted;

    if (hasPaginationParams) {
      const parsedLimit = Number(req.query.limit);
      const parsedPage = Number(req.query.page);
      limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(100, Math.floor(parsedLimit)) : 12;
      totalPages = Math.max(1, Math.ceil(total / limit));
      page = Number.isFinite(parsedPage) && parsedPage > 0 ? Math.min(totalPages, Math.floor(parsedPage)) : 1;
      const start = (page - 1) * limit;
      pagedProducts = sorted.slice(start, start + limit);
    }

    return res.json({
      ok: true,
      markupPercent: settings.markupPercent,
      totalVisible: visibleProducts.length,
      categories,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
      products: pagedProducts,
    });
  } catch (error) {
    console.error('Failed to load catalog:', error);
    return res.status(500).json({ ok: false, error: 'Failed to load product catalog.' });
  }
});

// Admin API endpoints (strictly protected by ADMIN_SYNC_KEY)
app.get('/api/admin/overview', requireAdminAuth, async (_req, res) => {
  try {
    const settings = getSettings();
    const [catalog, overrides, orders] = await Promise.all([
      loadCatalogOrFallback(),
      readProductOverrides(),
      readJsonArray(ORDERS_PATH, []),
    ]);

    const resolved = catalog.map((item) => resolveProductWithOverrides(item, overrides, settings.markupPercent));
    const visibleCount = resolved.filter((r) => !r.hidden).length;
    const hiddenCount = resolved.length - visibleCount;
    const inStockCount = resolved.filter((r) => !r.hidden && r.publicProduct.inStock).length;

    let balance = null;
    let balanceError = null;
    if (getSupplierApiKey()) {
      const balRes = await fetchSupplierJson('/api/v2/telegram-buyer/balance', { method: 'GET' });
      if (balRes.ok) {
        balance = balRes.data;
      } else {
        balanceError = balRes.error;
      }
    }

    const sortedOrders = [...orders].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    res.json({
      ok: true,
      settings,
      supplierConfigured: Boolean(getSupplierApiKey()),
      balance,
      balanceError,
      stats: {
        totalProducts: resolved.length,
        visibleProducts: visibleCount,
        hiddenProducts: hiddenCount,
        inStockProducts: inStockCount,
        totalOrders: orders.length,
        fulfilledOrders: orders.filter((o) => String(o.status).toUpperCase() === 'FULFILLED').length,
        pendingOrders: orders.filter((o) => {
          const st = String(o.status).toUpperCase();
          return st === 'PENDING' || st === 'PENDING_REVIEW' || st === 'QUEUED' || st === 'NOTIFIED' || st === 'RECEIVED';
        }).length,
      },
      orders: sortedOrders,
    });
  } catch (error) {
    console.error('Admin overview error:', error);
    res.status(500).json({ ok: false, error: 'Failed to load admin overview.' });
  }
});

app.get('/api/admin/products', requireAdminAuth, async (req, res) => {
  try {
    const settings = getSettings();
    const [catalog, overrides] = await Promise.all([
      loadCatalogOrFallback(),
      readProductOverrides(),
    ]);

    let items = catalog.map((item) =>
      toAdminProductView(resolveProductWithOverrides(item, overrides, settings.markupPercent))
    );

    const queryText = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const visibility = typeof req.query.visibility === 'string' ? req.query.visibility.trim().toLowerCase() : 'all';
    const inStockOnly = req.query.inStock === 'true' || req.query.inStock === '1';

    if (queryText) {
      items = items.filter(
        (p) =>
          p.name.toLowerCase().includes(queryText) ||
          p.category.toLowerCase().includes(queryText) ||
          p.id.toLowerCase().includes(queryText)
      );
    }
    if (visibility === 'visible') {
      items = items.filter((p) => !p.hidden);
    } else if (visibility === 'hidden') {
      items = items.filter((p) => p.hidden);
    }
    if (inStockOnly) {
      items = items.filter((p) => p.inStock);
    }

    const total = items.length;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 15));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, Number(req.query.page) || 1));
    const start = (page - 1) * limit;

    res.json({
      ok: true,
      markupPercent: settings.markupPercent,
      pagination: { page, limit, total, totalPages },
      products: items.slice(start, start + limit),
    });
  } catch (error) {
    console.error('Admin products error:', error);
    res.status(500).json({ ok: false, error: 'Failed to load admin products.' });
  }
});

app.put('/api/admin/settings', requireAdminAuth, async (req, res) => {
  try {
    const previous = getSettings();
    const updated = normalizeSettings(req.body || {}, previous);

    runtimeSettings = updated;
    await enqueueWrite(() => writeJsonFile(SETTINGS_PATH, updated));
    await refreshProductsCacheFile();

    if (updated.supplierSyncIntervalMinutes !== previous.supplierSyncIntervalMinutes) {
      rescheduleSupplierSyncInterval();
    }

    return res.json({ ok: true, settings: getSettings() });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message || 'Invalid settings payload.' });
  }
});

app.patch('/api/admin/products/:id', requireAdminAuth, async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim();
    const catalog = await loadCatalogOrFallback();
    const targetItem = catalog.find((item) => item.id === productId);

    if (!targetItem) {
      return res.status(404).json({ ok: false, error: `Product "${productId}" not found.` });
    }

    const { hidden, featured, customSellPrice, customImage, category } = req.body || {};
    let updatedOverrides = null;

    await enqueueWrite(async () => {
      const overrides = await readProductOverrides();
      const next = { ...(overrides[productId] || {}) };

      if (hidden !== undefined) {
        next.hidden = Boolean(hidden);
      }
      if (featured !== undefined) {
        next.featured = Boolean(featured);
      }
      if (category !== undefined) {
        const trimmedCat = String(category).trim().toLowerCase();
        if (trimmedCat) {
          next.category = trimmedCat;
        } else {
          delete next.category;
        }
      }
      if (customSellPrice !== undefined) {
        if (customSellPrice === null || customSellPrice === '') {
          delete next.customSellPrice;
        } else {
          const parsed = Number(customSellPrice);
          if (!Number.isFinite(parsed) || parsed < 0) {
            throw new Error('customSellPrice must be a non-negative number or null.');
          }
          next.customSellPrice = Number(parsed.toFixed(2));
        }
      }
      if (customImage !== undefined) {
        if (customImage === null || String(customImage).trim() === '') {
          delete next.customImage;
        } else {
          const trimmedImg = String(customImage).trim();
          const isValidImg =
            trimmedImg.startsWith('/') ||
            trimmedImg.startsWith('images/') ||
            /^https?:\/\//i.test(trimmedImg);
          if (!isValidImg) {
            throw new Error('customImage must be a relative /images/... path or http(s) URL.');
          }
          next.customImage = trimmedImg;
        }
      }

      overrides[productId] = next;
      updatedOverrides = overrides;
      await writeJsonFile(OVERRIDES_PATH, overrides);
    });

    await refreshProductsCacheFile();
    const settings = getSettings();
    const resolved = resolveProductWithOverrides(targetItem, updatedOverrides, settings.markupPercent);
    return res.json({ ok: true, product: toAdminProductView(resolved) });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message || 'Failed to update product override.' });
  }
});

app.post('/api/admin/products/:id/download-image', requireAdminAuth, async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim();
    const { imageUrl } = req.body || {};

    const catalog = await loadCatalogOrFallback();
    const targetItem = catalog.find((item) => item.id === productId);
    if (!targetItem) {
      return res.status(404).json({ ok: false, error: `Product "${productId}" not found.` });
    }

    const downloadResult = await downloadImageToPublic({
      url: imageUrl,
      filenameBase: `tool-${productId}`,
      imagesDir: IMAGES_DIR,
    });

    let updatedOverrides = null;
    await enqueueWrite(async () => {
      const overrides = await readProductOverrides();
      overrides[productId] = {
        ...(overrides[productId] || {}),
        customImage: downloadResult.publicPath,
      };
      updatedOverrides = overrides;
      await writeJsonFile(OVERRIDES_PATH, overrides);
    });

    await refreshProductsCacheFile();
    const settings = getSettings();
    const resolved = resolveProductWithOverrides(targetItem, updatedOverrides, settings.markupPercent);

    return res.json({
      ok: true,
      imagePath: downloadResult.publicPath,
      bytes: downloadResult.bytes,
      product: toAdminProductView(resolved),
    });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message || 'Failed to download product image.',
    });
  }
});

app.post('/api/admin/sync', requireAdminAuth, async (_req, res) => {
  if (!getSupplierApiKey() && !getSupplierProductsUrl()) {
    return res.status(400).json({ ok: false, error: 'SUPPLIER_API_KEY is not configured in .env.' });
  }

  const result = await syncSupplierCatalog();
  if (!result.ok) {
    return res.status(result.status || 502).json(result);
  }
  return res.json(result);
});

app.patch('/api/admin/orders/:orderId', requireAdminAuth, async (req, res) => {
  const orderId = String(req.params.orderId || '').trim();
  const { status, adminNote } = req.body || {};

  let normalizedStatus = null;
  if (status !== undefined) {
    normalizedStatus = String(status).trim().toUpperCase();
    if (!ALLOWED_ORDER_STATUSES.has(normalizedStatus)) {
      return res.status(400).json({
        ok: false,
        error: `Invalid status. Allowed values: ${Array.from(ALLOWED_ORDER_STATUSES).join(', ')}.`,
      });
    }
  }

  const updated = await updateOrderRecord(orderId, (existing) => ({
    ...existing,
    status: normalizedStatus || existing.status,
    ...(adminNote !== undefined ? { adminNote: String(adminNote).trim() } : {}),
    updatedAt: new Date().toISOString(),
  }));

  if (!updated) {
    return res.status(404).json({ ok: false, error: `Order "${orderId}" not found.` });
  }

  appendAudit({
    ts: updated.updatedAt,
    action: 'STATUS_UPDATED',
    orderId: updated.orderId,
    status: updated.status,
    adminNote: updated.adminNote || '',
  });

  return res.json({ ok: true, order: updated });
});

// Bot & supplier sync endpoints
async function handleCatalogOrProductsSync(req, res) {
  if (!isAuthorizedSyncRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing admin sync key.' });
  }

  try {
    const { markupPercent } = getSettings();
    const incomingItems = Array.isArray(req.body)
      ? req.body
      : req.body && Array.isArray(req.body.products)
        ? req.body.products
        : req.body && Array.isArray(req.body.items)
          ? req.body.items
          : null;

    let updatedCatalog;
    if (incomingItems) {
      updatedCatalog = incomingItems.map((item, idx) => normalizeCatalogItem(item, idx));
      await enqueueWrite(() => writeJsonFile(CATALOG_PATH, updatedCatalog));
    } else {
      const existing = await loadCatalogOrFallback();
      updatedCatalog = existing.map((item, idx) => normalizeCatalogItem(item, idx));
    }

    const overrides = await readProductOverrides();
    const publicProducts = updatedCatalog
      .map((item) => resolveProductWithOverrides(item, overrides, markupPercent))
      .filter((r) => !r.hidden)
      .map((r) => r.publicProduct);

    await enqueueWrite(() => writeJsonFile(PRODUCTS_CACHE_PATH, publicProducts));

    return res.json({
      ok: true,
      syncedAt: new Date().toISOString(),
      count: updatedCatalog.length,
      markupPercent,
      products: publicProducts,
    });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error.message || 'Invalid catalog payload.',
    });
  }
}

app.post('/api/catalog/sync', handleCatalogOrProductsSync);
app.post('/api/products/sync', handleCatalogOrProductsSync);

app.get('/api/supplier/balance', async (req, res) => {
  if (!isAuthorizedSyncRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing admin sync key.' });
  }

  if (!getSupplierApiKey()) {
    return res.status(400).json({ ok: false, error: 'SUPPLIER_API_KEY is not configured in .env.' });
  }

  const result = await fetchSupplierJson('/api/v2/telegram-buyer/balance', { method: 'GET' });
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error, details: result.data });
  }
  return res.json({ ok: true, balance: result.data });
});

app.get('/api/supplier/products/raw', async (req, res) => {
  if (!isAuthorizedSyncRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing admin sync key.' });
  }

  if (!getSupplierApiKey()) {
    return res.status(400).json({ ok: false, error: 'SUPPLIER_API_KEY is not configured in .env.' });
  }

  const result = await fetchSupplierJson('/api/v2/telegram-buyer/products', { method: 'GET' });
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error, details: result.data });
  }
  return res.json({ ok: true, raw: result.data });
});

app.get('/api/supplier/orders', async (req, res) => {
  if (!isAuthorizedSyncRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing admin sync key.' });
  }

  if (!getSupplierApiKey()) {
    return res.status(400).json({ ok: false, error: 'SUPPLIER_API_KEY is not configured in .env.' });
  }

  const result = await fetchSupplierJson('/api/v2/telegram-buyer/orders', { method: 'GET' });
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error, details: result.data });
  }
  return res.json({ ok: true, orders: result.data });
});

app.post('/api/supplier/sync', async (req, res) => {
  if (!isAuthorizedSyncRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing admin sync key.' });
  }

  if (!getSupplierApiKey() && !getSupplierProductsUrl()) {
    return res.status(400).json({
      ok: false,
      error: 'SUPPLIER_API_KEY is not configured in .env.',
    });
  }

  const result = await syncSupplierCatalog();
  if (!result.ok) {
    return res.status(result.status || 502).json(result);
  }
  return res.json(result);
});

app.get('/api/orders', async (req, res) => {
  try {
    if (process.env.ADMIN_SYNC_KEY && !isAuthorizedSyncRequest(req)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    const orders = await readJsonArray(ORDERS_PATH, []);
    return res.json(orders.map(toCustomerOrderView));
  } catch (error) {
    console.error('Failed to read orders:', error);
    return res.status(500).json({ ok: false, error: 'Failed to load orders.' });
  }
});

app.post('/api/orders', async (req, res) => {
  const body = req.body || {};
  const headerRef = req.headers['idempotency-key'] || req.headers['x-client-order-ref'];
  const clientOrderRef = String(
    body.clientOrderRef || body.idempotencyKey || headerRef || ''
  ).trim();

  const rawProductId = body.productId || body.toolId || body.itemId;
  const trimmedProductId = typeof rawProductId === 'string' || typeof rawProductId === 'number'
    ? String(rawProductId).trim()
    : '';
  const trimmedToolName = String(body.toolName || body.productName || '').trim();

  const isBotOrRefOrder = Boolean(
    clientOrderRef ||
      body.telegramUserId ||
      (body.channel && String(body.channel).toLowerCase() !== 'web')
  );

  const trimmedBuyerName = String(
    body.buyerName || body.customerName || (isBotOrRefOrder ? body.telegramUsername || 'Customer' : '')
  ).trim();
  const trimmedBuyerContact = String(
    body.buyerContact ||
      body.email ||
      (isBotOrRefOrder && body.telegramUserId ? `tg:${body.telegramUserId}` : '')
  ).trim();
  const trimmedNotes = typeof body.notes === 'string' ? body.notes.trim() : '';

  if (!isBotOrRefOrder && (!trimmedBuyerName || !trimmedBuyerContact)) {
    return res.status(400).json({
      ok: false,
      error: 'Missing required fields: buyerName and buyerContact are required.',
    });
  }

  try {
    // Idempotency check BEFORE stock or other side effects to prevent false 409 conflicts
    if (clientOrderRef) {
      const existingOrders = await readJsonArray(ORDERS_PATH, []);
      const existing = existingOrders.find(
        (o) => o && o.clientOrderRef && String(o.clientOrderRef) === clientOrderRef
      );
      if (existing) {
        return res.status(200).json({
          ok: true,
          idempotentReplay: true,
          ...existing,
        });
      }
    }

    const settings = getSettings();
    const [catalog, overrides, sessionUser] = await Promise.all([
      loadCatalogOrFallback(),
      readProductOverrides(),
      getAuthenticatedUser(req).catch(() => null),
    ]);

    const matchedProduct = catalog.find((item) => {
      if (trimmedProductId && String(item.id) === trimmedProductId) return true;
      if (trimmedToolName && String(item.name || '').toLowerCase() === trimmedToolName.toLowerCase()) return true;
      return false;
    });

    if (matchedProduct) {
      const resolved = resolveProductWithOverrides(matchedProduct, overrides, settings.markupPercent);
      if (resolved.hidden) {
        return res.status(404).json({ ok: false, error: `${matchedProduct.name} is currently unavailable.` });
      }
      // Enforce stock check on direct web checkouts without idempotency/bot overrides
      if (!isBotOrRefOrder && !resolved.publicProduct.inStock) {
        return res.status(409).json({ ok: false, error: `${matchedProduct.name} is currently out of stock.` });
      }
    }

    const qtyRaw = Number(body.quantity ?? body.qty ?? 1);
    const quantity = Number.isInteger(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
    const paymentMethod = String(body.paymentMethod || 'Binance Pay').trim() || 'Binance Pay';

    let resolvedToolName;
    let resolvedProductId = trimmedProductId || null;
    let unitPrice;
    let autoFulfillUrl = null;

    if (matchedProduct) {
      const resolved = resolveProductWithOverrides(matchedProduct, overrides, settings.markupPercent);
      resolvedProductId = matchedProduct.id;
      resolvedToolName = matchedProduct.name;
      unitPrice = resolved.publicProduct.sellPrice;
      autoFulfillUrl = matchedProduct.autoFulfillUrl || null;
    } else {
      const rawInputPrice = body.unitPrice ?? body.price ?? body.totalAmount;
      const numericInput = Number(String(rawInputPrice ?? '').replace(/[^0-9.]/g, ''));
      if (!trimmedToolName && !trimmedProductId) {
        return res.status(400).json({
          ok: false,
          error: 'productId or toolName is required.',
        });
      }
      if (!isBotOrRefOrder && (!Number.isFinite(numericInput) || numericInput <= 0)) {
        return res.status(400).json({
          ok: false,
          error: 'Valid productId or toolName and positive price are required.',
        });
      }
      resolvedToolName = trimmedToolName || 'Digital Tool';
      unitPrice = Number.isFinite(numericInput) && numericInput > 0
        ? calculateSellPrice(numericInput, settings.markupPercent)
        : 0;
    }

    const totalAmount = Number.isFinite(Number(body.totalAmount)) && !matchedProduct
      ? Number(Number(body.totalAmount).toFixed(2))
      : Number((unitPrice * quantity).toFixed(2));

    const orderId = `TD-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const createdAt = new Date().toISOString();
    const maxAmount = settings.autoPurchaseMaxAmount;
    const supplierCost = matchedProduct ? Number(matchedProduct.supplierPrice) : null;
    const withinSpendCap = supplierCost !== null && Number.isFinite(supplierCost) && supplierCost <= maxAmount;
    const autoPurchaseWanted = Boolean(
      settings.autoPurchaseEnabled && getSupplierApiKey() && (matchedProduct || resolvedProductId)
    );
    const autoPurchaseScheduled = Boolean(autoPurchaseWanted && withinSpendCap);

    const orderRecord = {
      id: orderId,
      orderId,
      clientOrderRef: clientOrderRef || orderId,
      ...(sessionUser ? { userId: sessionUser.id, buyerEmail: sessionUser.email } : {}),
      productId: resolvedProductId,
      productName: resolvedToolName,
      toolName: resolvedToolName,
      quantity,
      qty: quantity,
      unitPrice,
      sellPrice: totalAmount,
      totalAmount,
      markupPercent: settings.markupPercent,
      paymentMethod,
      buyerName: trimmedBuyerName || 'Customer',
      buyerContact: trimmedBuyerContact,
      channel: body.channel || 'web',
      telegramUserId: body.telegramUserId || null,
      telegramUsername: body.telegramUsername || '',
      notes: trimmedNotes || `Qty: ${quantity} | Payment Method: ${paymentMethod}`,
      status: 'PENDING',
      telegramNotified: false,
      autoPurchaseTriggered: autoPurchaseScheduled,
      ...(autoPurchaseWanted && !withinSpendCap
        ? {
            autoPurchaseSkippedReason: `Supplier cost ($${Number(supplierCost || 0).toFixed(2)}) exceeds AUTO_PURCHASE_MAX_AMOUNT ($${maxAmount.toFixed(2)}).`,
          }
        : {}),
      autoFulfillTriggered: Boolean(process.env.AUTO_FULFILL_WEBHOOK_URL && String(process.env.AUTO_FULFILL_WEBHOOK_URL).trim()),
      createdAt,
      updatedAt: createdAt,
    };

    let duplicateOrder = null;
    await enqueueWrite(async () => {
      const orders = await readJsonArray(ORDERS_PATH, []);
      if (clientOrderRef) {
        const existing = orders.find(
          (o) => o && o.clientOrderRef && String(o.clientOrderRef) === clientOrderRef
        );
        if (existing) {
          duplicateOrder = existing;
          return;
        }
      }

      orders.push(orderRecord);
      await writeJsonFile(ORDERS_PATH, orders);

      if (matchedProduct && typeof matchedProduct.stock === 'number' && matchedProduct.stock > 0) {
        const latestCatalog = await readJsonArray(CATALOG_PATH, []);
        const idx = latestCatalog.findIndex((item) => item.id === matchedProduct.id);
        if (idx !== -1 && typeof latestCatalog[idx].stock === 'number' && latestCatalog[idx].stock > 0) {
          latestCatalog[idx].stock = Math.max(0, latestCatalog[idx].stock - quantity);
          await writeJsonFile(CATALOG_PATH, latestCatalog);
        }
      }
    });

    if (duplicateOrder) {
      return res.status(200).json({
        ok: true,
        idempotentReplay: true,
        ...duplicateOrder,
      });
    }

    appendAudit({
      ts: createdAt,
      action: 'ORDER_CREATED',
      orderId,
      clientOrderRef: orderRecord.clientOrderRef,
      productId: resolvedProductId,
      quantity,
      paymentMethod,
      totalAmount,
      status: orderRecord.status,
    });

    const telegramResult = await sendTelegramHtml(formatOrderMessage(orderRecord));
    if (telegramResult.sent) {
      orderRecord.telegramNotified = true;
      orderRecord.status = isBotOrRefOrder ? 'PENDING' : 'NOTIFIED';
      if (telegramResult.messageId) {
        orderRecord.telegramMessageId = telegramResult.messageId;
      }
      await updateOrderRecord(orderId, (existing) => ({
        ...existing,
        telegramNotified: true,
        status: orderRecord.status,
        ...(telegramResult.messageId ? { telegramMessageId: telegramResult.messageId } : {}),
      }));
    } else if (!isBotOrRefOrder) {
      orderRecord.status = 'QUEUED';
      await updateOrderRecord(orderId, (existing) => ({
        ...existing,
        status: 'QUEUED',
      }));
    }

    triggerAutoFulfillWebhook({
      ...orderRecord,
      autoFulfillUrl,
    });

    if (autoPurchaseScheduled) {
      triggerSupplierPurchase(orderRecord, matchedProduct);
    }

    return res.status(201).json({
      ok: true,
      ...orderRecord,
      message: orderRecord.telegramNotified
        ? `Order ${orderRecord.orderId} confirmed and sent to Telegram!`
        : `Order ${orderRecord.orderId} saved and queued for fulfillment.`,
    });
  } catch (error) {
    console.error('Order processing error:', error);
    return res.status(500).json({
      ok: false,
      error: 'Internal server error while saving order. Please use the direct Telegram button.',
    });
  }
});

app.post('/api/orders/:id/status', async (req, res) => {
  if (!isAuthorizedSyncRequest(req)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  const orderId = String(req.params.id || '').trim();
  const status = String((req.body && req.body.status) || '').trim().toUpperCase();
  const proofRef = String((req.body && req.body.proofRef) || '').trim();
  const adminId = String((req.body && req.body.adminId) || '').trim();
  const adminNote = req.body && req.body.adminNote !== undefined ? String(req.body.adminNote).trim() : undefined;

  if (!['PENDING', 'PENDING_REVIEW', 'PAID', 'REJECTED'].includes(status)) {
    return res.status(400).json({ ok: false, error: 'Invalid status. Allowed: PENDING, PENDING_REVIEW, PAID, REJECTED.' });
  }

  const updated = await updateOrderRecord(orderId, (existing) => ({
    ...existing,
    status,
    ...(proofRef ? { proofRef } : {}),
    ...(adminId ? { adminId } : {}),
    ...(adminNote !== undefined ? { adminNote } : {}),
    updatedAt: new Date().toISOString(),
  }));

  if (!updated) {
    return res.status(404).json({ ok: false, error: 'Order not found' });
  }

  appendAudit({
    ts: updated.updatedAt,
    action: 'STATUS_UPDATED',
    orderId: updated.orderId || orderId,
    status,
    proofRef,
    adminId,
  });

  return res.json({ ok: true, order: updated });
});

function rescheduleSupplierSyncInterval() {
  if (supplierSyncTimer) {
    clearInterval(supplierSyncTimer);
    supplierSyncTimer = null;
  }

  if (!getSupplierApiKey() && !getSupplierProductsUrl()) {
    return null;
  }

  const { supplierSyncIntervalMinutes } = getSettings();
  supplierSyncTimer = setInterval(() => {
    syncSupplierCatalog()
      .then((result) => {
        if (!result.ok) {
          console.warn(`Scheduled supplier sync failed: ${result.error}`);
        }
      })
      .catch((err) => {
        console.warn('Scheduled supplier sync error:', err.message || err);
      });
  }, supplierSyncIntervalMinutes * 60 * 1000);

  supplierSyncTimer.unref();
  return supplierSyncTimer;
}

function startSupplierSyncScheduler() {
  // Always keep data/products.json populated from data/catalog.json at startup
  refreshProductsCacheFile().catch(() => {});

  if (!getSupplierApiKey() && !getSupplierProductsUrl()) {
    return null;
  }

  syncSupplierCatalog()
    .then((result) => {
      if (result.ok) {
        console.log(`Initial supplier sync complete: ${result.count} products loaded.`);
      } else {
        console.warn(`Initial supplier sync skipped/failed: ${result.error}`);
      }
    })
    .catch((err) => {
      console.warn('Initial supplier sync error:', err.message || err);
    });

  return rescheduleSupplierSyncInterval();
}

app.listen(PORT, HOST, () => {
  console.log(`ToolDesk server running at http://${HOST}:${PORT}`);
  startSupplierSyncScheduler();
});
