// Shared client code for both pages. window.FLOW is "checkout" or "vault".
const resultEl = () => document.getElementById("result");
const summaryEl = () => document.getElementById("summary");
const allCalls = [];

function showCalls(calls = []) {
  allCalls.push(...calls);
  resultEl().textContent = allCalls.map(c =>
    `### ${c.label}\n${c.method} ${c.path}  ->  HTTP ${c.status}  (PayPal-Debug-Id: ${c.debugId})\n` +
    (c.request ? `Request:\n${JSON.stringify(c.request, null, 2)}\n` : "") +
    `Response:\n${JSON.stringify(c.response, null, 2)}`
  ).join("\n\n");
}
function setSummary(html) { summaryEl().innerHTML = html; }

async function createOrder() {
  const res = await fetch("/api/orders", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ flow: window.FLOW, sku: "DEMO-001" }),
  });
  const data = await res.json();
  showCalls(data.calls);
  if (!data.id) { setSummary(`<span class="err">Create order failed (HTTP ${res.status})</span>`); throw new Error("create order failed"); }
  return { orderId: data.id };
}

async function onApprove({ orderId }) {
  setSummary("Approved by buyer — capturing…");
  const res = await fetch(`/api/orders/${orderId}/capture`, { method: "POST" });
  const data = await res.json();
  showCalls(data.calls);
  const parts = [`Capture: <span class="${data.status === "COMPLETED" ? "ok" : "err"}">${data.status ?? "FAILED (HTTP " + res.status + ")"}</span>`];
  if (data.payer) parts.push(`payer ${data.payer}`);
  if (window.FLOW === "vault") {
    const v = data.vault;
    if (v?.id) {
      parts.push(`Vault: <span class="ok">${v.status} — id ${v.id}</span>`);
      document.getElementById("saved").hidden = false;
      document.getElementById("vault-id").textContent = v.id;
      document.getElementById("customer-id").textContent = v.customer?.id ?? "";
    } else {
      parts.push(`Vault: <span class="err">NOT SAVED${v?.status ? " (" + v.status + ")" : ""}</span>`);
    }
  }
  setSummary(parts.join(" · "));
}

async function onPayPalWebSdkLoaded() {
  try {
    const { clientId } = await (await fetch("/api/config")).json();
    const sdkInstance = await window.paypal.createInstance({
      clientId, components: ["paypal-payments"], pageType: "checkout",
    });
    const eligibility = await sdkInstance.findEligibleMethods({ currencyCode: "USD" });
    if (!eligibility.isEligible("paypal")) { setSummary('<span class="err">PayPal not eligible</span>'); return; }

    const session = sdkInstance.createPayPalOneTimePaymentSession({
      onApprove,
      onCancel: () => setSummary('<span class="warn">Payment cancelled by buyer</span>'),
      onError: (err) => { console.error(err); setSummary(`<span class="err">Error: ${err?.message ?? err}</span>`); },
    });

    const button = document.createElement("paypal-button");
    button.setAttribute("type", "pay");
    button.id = "paypal-button";
    document.getElementById("paypal-button-container").appendChild(button);
    button.addEventListener("click", async () => {
      // Don't await before start(): the popup needs the click's transient activation.
      const orderPromise = createOrder();
      try { await session.start({ presentationMode: "auto" }, orderPromise); }
      catch (err) { console.error(err); setSummary(`<span class="err">Session error: ${err?.message ?? err}</span>`); }
    });
  } catch (err) {
    console.error(err);
    setSummary(`<span class="err">SDK init failed: ${err?.message ?? err}</span>`);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const charge = document.getElementById("charge-btn");
  if (charge) charge.addEventListener("click", async () => {
    const vaultId = document.getElementById("vault-id").textContent;
    setSummary("Charging saved account…");
    const res = await fetch("/api/vault/charge", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vaultId }),
    });
    const data = await res.json();
    showCalls(data.calls);
    setSummary(`Buyer-not-present charge: <span class="${data.status === "COMPLETED" ? "ok" : "err"}">${data.status ?? "FAILED (HTTP " + res.status + ")"}</span>`);
  });
  const tokens = document.getElementById("tokens-btn");
  if (tokens) tokens.addEventListener("click", async () => {
    const cid = document.getElementById("customer-id").textContent;
    const res = await fetch(`/api/vault/tokens?customer_id=${encodeURIComponent(cid)}`);
    const data = await res.json();
    showCalls(data.calls);
    setSummary(`Saved tokens for customer ${cid}: HTTP ${res.status}`);
  });
});
