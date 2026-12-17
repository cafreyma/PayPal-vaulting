// Minimal PayPal sandbox demo: one-time checkout + "save PayPal with purchase" (vault v3).
// Calls the PayPal REST API directly with fetch so every request is visible.
import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";

const {
  PAYPAL_CLIENT_ID,
  PAYPAL_CLIENT_SECRET,
  PAYPAL_API_BASE = "https://api-m.sandbox.paypal.com",
  PORT = 3000,
} = process.env;

if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
  console.error("Missing PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET");
  process.exit(1);
}

const app = express();
app.use(express.json());
app.use(express.static("public"));

// Products are priced on the server, never trusted from the browser.
const PRODUCTS = { "DEMO-001": { name: "Demo item", value: "10.00" } };

// ---- API log (kept for the write-up; data/ is git-ignored) ----
fs.mkdirSync("data", { recursive: true });
function logCall(entry) {
  fs.appendFileSync("data/api-log.jsonl", JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

// ---- OAuth token (cached until shortly before expiry) ----
let cachedToken = null;
async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString("base64");
  const res = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`OAuth failed: ${JSON.stringify(data)}`);
  cachedToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.value;
}

// ---- Generic PayPal call that records request + response ----
async function paypal(method, path, body, label) {
  const token = await getAccessToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "PayPal-Request-Id": crypto.randomUUID(), // idempotency key
    Prefer: "return=representation",
  };
  const res = await fetch(`${PAYPAL_API_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  const debugId = res.headers.get("paypal-debug-id");
  const call = { label, method, path, request: body ?? null, status: res.status, debugId, response: data };
  logCall(call);
  console.log(`[paypal] ${label}: ${method} ${path} -> ${res.status} (debug ${debugId})`);
  return call;
}

function amountFor(sku) {
  const p = PRODUCTS[sku] ?? PRODUCTS["DEMO-001"];
  return { currency_code: "USD", value: p.value };
}

// ---- Routes ----
app.get("/api/config", (_req, res) => res.json({ clientId: PAYPAL_CLIENT_ID }));

// Create order. flow = "checkout" (plain) or "vault" (save PayPal with purchase).
app.post("/api/orders", async (req, res) => {
  try {
    const { flow = "checkout", sku = "DEMO-001" } = req.body ?? {};
    const origin = req.get("origin") || `${req.protocol}://${req.get("host")}`;
    const body = {
      intent: "CAPTURE",
      purchase_units: [{ amount: amountFor(sku), description: PRODUCTS[sku]?.name }],
    };
    if (flow === "vault") {
      body.payment_source = {
        paypal: {
          experience_context: {
            return_url: `${origin}/vault.html`,
            cancel_url: `${origin}/vault.html`,
            shipping_preference: "NO_SHIPPING",
            user_action: "PAY_NOW",
          },
          attributes: {
            vault: { store_in_vault: "ON_SUCCESS", usage_type: "MERCHANT", customer_type: "CONSUMER" },
          },
        },
      };
    }
    const call = await paypal("POST", "/v2/checkout/orders", body, `create order (${flow})`);
    res.status(call.status).json({ id: call.response.id, calls: [call] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err) });
  }
});

// Capture, then GET the order (the vault guide reads the vault id from the order).
app.post("/api/orders/:id/capture", async (req, res) => {
  try {
    const capture = await paypal("POST", `/v2/checkout/orders/${req.params.id}/capture`, null, "capture order");
    const order = await paypal("GET", `/v2/checkout/orders/${req.params.id}`, null, "get order");
    const vault = order.response?.payment_source?.paypal?.attributes?.vault
      ?? capture.response?.payment_source?.paypal?.attributes?.vault
      ?? null;
    res.status(capture.status).json({
      status: capture.response?.status,
      payer: capture.response?.payment_source?.paypal?.email_address,
      vault,
      calls: [capture, order],
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err) });
  }
});

// Buyer-not-present charge using a saved PayPal vault token.
app.post("/api/vault/charge", async (req, res) => {
  try {
    const { vaultId, sku = "DEMO-001" } = req.body ?? {};
    if (!vaultId) return res.status(400).json({ error: "vaultId required" });
    const body = {
      intent: "CAPTURE",
      payment_source: { paypal: { vault_id: vaultId } },
      purchase_units: [{ amount: amountFor(sku), description: "Merchant-initiated charge with saved PayPal" }],
    };
    const calls = [await paypal("POST", "/v2/checkout/orders", body, "create order with vault_id")];
    // Orders created with a PayPal vault_id normally complete immediately; capture if not.
    if (calls[0].response?.status === "APPROVED") {
      calls.push(await paypal("POST", `/v2/checkout/orders/${calls[0].response.id}/capture`, null, "capture vault order"));
    }
    const last = calls[calls.length - 1];
    res.status(last.status).json({ status: last.response?.status, calls });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err) });
  }
});

// List saved payment tokens for a PayPal-generated customer id.
app.get("/api/vault/tokens", async (req, res) => {
  try {
    const id = encodeURIComponent(req.query.customer_id ?? "");
    const call = await paypal("GET", `/v3/vault/payment-tokens?customer_id=${id}`, null, "list payment tokens");
    res.status(call.status).json({ calls: [call] });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));
