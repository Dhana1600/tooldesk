import express from "express";
import crypto from "crypto";

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 8080;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_ADMIN_CHAT_ID =
  process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.ADMIN_CHAT_ID || "";
const ADMIN_SYNC_KEY = process.env.ADMIN_SYNC_KEY || "";

// In-memory store (replace with DB/persistence if needed)
const ordersByRef = new Map();
const orders = [];

// Sample / synced catalog fallback if no upstream product sync is attached
let products = [
  {
    id: "cursor-ultra-50x",
    name: "CURSOR ULTRA 50X 1 MONTH (2D warranty)",
    price: 87.05,
    stock: 50,
    sold: 0,
    description: "Full warranty digital tool."
  }
];

async function sendTelegramAlert(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_ADMIN_CHAT_ID) return;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_ADMIN_CHAT_ID,
          text
        })
      }
    );
    if (!res.ok) {
      const errBody = await res.text();
      console.error("Telegram API error:", res.status, errBody);
    }
  } catch (err) {
    console.error("Telegram alert failed:", err.message);
  }
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, productsCount: products.length, ordersCount: orders.length });
});

app.get("/api/products", (_req, res) => {
  res.json(products);
});

app.post("/api/products/sync", (req, res) => {
  if (ADMIN_SYNC_KEY && req.headers["x-admin-key"] !== ADMIN_SYNC_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const incoming = Array.isArray(req.body?.products)
    ? req.body.products
    : Array.isArray(req.body)
      ? req.body
      : null;

  if (!incoming) {
    return res.status(400).json({ error: "products array is required" });
  }
  products = incoming;
  return res.json({ ok: true, count: products.length });
});

app.get("/api/orders", (_req, res) => {
  res.json(orders);
});

app.post("/api/orders", async (req, res) => {
  const body = req.body || {};
  const headerRef = req.headers["idempotency-key"] || req.headers["x-client-order-ref"];
  const clientOrderRef = String(
    body.clientOrderRef || body.idempotencyKey || headerRef || ""
  ).trim();

  if (clientOrderRef && ordersByRef.has(clientOrderRef)) {
    return res.status(200).json(ordersByRef.get(clientOrderRef));
  }

  const productId = body.productId || body.toolId || body.itemId;
  if (!productId) {
    return res.status(400).json({ error: "productId is required" });
  }

  const matchedProduct = products.find((p) => String(p.id) === String(productId));
  const qtyRaw = Number(body.quantity ?? body.qty ?? 1);
  const quantity = Number.isInteger(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
  const paymentMethod = String(body.paymentMethod || "Binance Pay").trim() || "Binance Pay";
  const buyerName = String(body.buyerName || body.customerName || "Customer").trim();
  const buyerContact = String(body.buyerContact || body.email || "").trim();
  const productName = String(
    body.productName || matchedProduct?.name || matchedProduct?.title || "Digital Tool"
  ).trim();

  const unitPrice = Number(matchedProduct?.price ?? body.unitPrice ?? 0);
  const totalAmount = Number.isFinite(Number(body.totalAmount))
    ? Number(body.totalAmount)
    : Number.isFinite(unitPrice)
      ? Number((unitPrice * quantity).toFixed(2))
      : 0;

  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  const orderId = `TD-${Date.now()}-${suffix}`;

  const order = {
    id: orderId,
    orderId,
    clientOrderRef: clientOrderRef || orderId,
    productId,
    productName,
    quantity,
    qty: quantity,
    unitPrice,
    totalAmount,
    paymentMethod,
    buyerName,
    buyerContact,
    channel: body.channel || "web",
    telegramUserId: body.telegramUserId || null,
    telegramUsername: body.telegramUsername || "",
    notes: body.notes || `Qty: ${quantity} | Payment Method: ${paymentMethod}`,
    status: "PENDING",
    createdAt: new Date().toISOString()
  };

  orders.unshift(order);
  if (clientOrderRef) {
    ordersByRef.set(clientOrderRef, order);
  }

  void sendTelegramAlert(
    [
      "New ToolDesk Reseller Order",
      `Order ID: ${order.id}`,
      `Tool: ${order.productName}`,
      `Qty: ${order.quantity}`,
      `Payment Method: ${order.paymentMethod}`,
      `Total: $${order.totalAmount.toFixed(2)}`,
      `Buyer Name: ${order.buyerName}`,
      `Contact: ${order.buyerContact}`,
      `Status: ${order.status}`
    ].join("\n")
  );

  return res.status(201).json(order);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`ToolDesk server running at http://0.0.0.0:${PORT}`);
});