// End-to-end sandbox test: for each buyer, capture wallet, run one-time checkout,
// run save-with-purchase, then a buyer-not-present charge with the vault token.
// Usage: node tests/run-tests.mjs [nocard|card ...]   (server must be running on BASE)
import { chromium } from "playwright";
import fs from "node:fs";

const env = Object.fromEntries(fs.readFileSync(".env.test", "utf8").trim().split("\n")
  .map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const BASE = process.env.BASE ?? "http://localhost:3000";
const OUT = process.env.OUT ? `${process.env.OUT}/screenshots` : "docs/screenshots";
const RESULTS = process.env.OUT ? `${process.env.OUT}/results.json` : "docs/results.json";
const BUYERS = {
  nocard: { label: "Buyer A (no card linked)", email: env.BUYER_NOCARD_EMAIL, password: env.BUYER_NOCARD_PASSWORD },
  card: { label: "Buyer B (card linked)", email: env.BUYER_CARD_EMAIL, password: env.BUYER_CARD_PASSWORD },
};
const which = process.argv.slice(2).length ? process.argv.slice(2) : ["nocard", "card"];
const results = fs.existsSync(RESULTS) ? JSON.parse(fs.readFileSync(RESULTS, "utf8")) : {};
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ headless: false });
const shot = async (p, name, full = true) => { await p.screenshot({ path: `${OUT}/${name}.png`, fullPage: full }); return `${OUT}/${name}.png`; };
const text = async (p) => (await p.locator("body").innerText().catch(() => "")).trim();

async function login(p, buyer) {
  // Works for both PayPal sign-in UIs seen in sandbox (/checkoutnow with #btnNext/#btnLogin,
  // and /pay with plain "Next"/"Log In" buttons). PayPal re-renders the form, so re-fill as needed.
  const next = p.locator("#btnNext").or(p.getByRole("button", { name: /^next$/i })).first();
  const logIn = p.locator("#btnLogin").or(p.getByRole("button", { name: /^log in$/i })).first();
  await p.locator("#email").waitFor({ timeout: 30000 });
  await p.waitForTimeout(2000);
  for (let i = 0; i < 30 && !(await logIn.isVisible().catch(() => false)); i++) {
    if ((await p.locator("#email").inputValue().catch(() => buyer.email)) !== buyer.email) await p.locator("#email").fill(buyer.email).catch(() => {});
    if (await next.isVisible().catch(() => false)) await next.click().catch(() => {});
    await p.waitForTimeout(1500);
  }
  await p.locator("#password").fill(buyer.password);
  await logIn.click();
}

async function wallet(key, buyer) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  const r = { steps: [] };
  try {
    await p.goto("https://www.sandbox.paypal.com/signin");
    await login(p, buyer);
    await p.waitForURL(/myaccount/, { timeout: 45000 }).catch(() => {});
    await p.goto("https://www.sandbox.paypal.com/myaccount/money");
    await p.waitForTimeout(8000);
    r.screenshot = await shot(p, `${key}-0-wallet`);
    r.text = await text(p);
  } catch (e) { r.error = String(e); r.screenshot = await shot(p, `${key}-0-wallet-error`).catch(() => null); }
  await ctx.close();
  return r;
}

async function checkout(key, buyer, flow) {
  const tag = flow === "vault" ? "2-vault" : "1-checkout";
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  const r = {};
  try {
    await page.goto(`${BASE}/${flow === "vault" ? "vault.html" : ""}`);
    await page.waitForSelector("paypal-button", { timeout: 30000 });
    await page.waitForTimeout(2500);
    await shot(page, `${key}-${tag}-a-merchant-page`, false);
    // Click the PayPal button until the popup opens (first click can land before the SDK is ready).
    // presentationMode "auto" sometimes tries the browser PaymentRequest path first and opens
    // nothing under automation; reload and click again in that case.
    let popup = null;
    for (let i = 0; i < 4 && !popup; i++) {
      if (i > 0) { await page.reload(); await page.waitForSelector("paypal-button"); await page.waitForTimeout(3000); }
      const before = ctx.pages().length;
      await page.click("paypal-button");
      for (let t = 0; t < 20 && ctx.pages().length === before; t++) await page.waitForTimeout(1000);
      popup = ctx.pages()[before] ?? null;
    }
    if (!popup) throw new Error("PayPal popup did not open");
    await popup.waitForLoadState("domcontentloaded");
    await login(popup, buyer);
    // Wait for the review page: the sign-in form goes away and a pay/confirm button appears.
    await popup.waitForFunction(() => !document.querySelector("#password:not([type=hidden])")?.offsetParent
      && [...document.querySelectorAll("button")].some(b => /^(pay|confirm and pay)$/i.test(b.innerText.trim())), null, { timeout: 45000 }).catch(() => {});
    await popup.waitForTimeout(5000);
    r.reviewScreenshot = await shot(popup, `${key}-${tag}-b-paypal-review`);
    r.reviewText = await text(popup);
    const confirm = popup.getByRole("button", { name: /^pay$|confirm and pay|agree and pay|agree & pay|pay now|complete purchase|agree and continue|continue/i }).first();
    r.confirmDisabled = await confirm.getAttribute("data-disabled").catch(() => null);
    if (r.confirmDisabled === "true") {
      r.note = "Confirm button disabled on PayPal review page; buyer could not approve";
      await popup.close().catch(() => {});
    } else if (await confirm.isVisible().catch(() => false)) {
      r.confirmLabel = (await confirm.innerText()).trim();
      await confirm.click();
      await Promise.race([popup.waitForEvent("close", { timeout: 45000 }), page.waitForFunction(() => /Capture:|Error|cancel/i.test(document.getElementById("summary").innerText), null, { timeout: 45000 })]).catch(() => {});
      if (!popup.isClosed()) { r.afterConfirmScreenshot = await shot(popup, `${key}-${tag}-c-paypal-after-confirm`).catch(() => null); r.afterConfirmText = await text(popup).catch(() => ""); }
    } else {
      r.note = "No confirm button found on PayPal review page";
    }
    await page.waitForFunction(() => /Capture:|Error|cancel/i.test(document.getElementById("summary").innerText), null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(4000); // let the SDK overlay fade out
    r.summary = await page.locator("#summary").innerText();
    r.resultScreenshot = await shot(page, `${key}-${tag}-d-merchant-result`);
    if (flow === "vault" && await page.locator("#saved").isVisible()) {
      r.vaultId = await page.locator("#vault-id").innerText();
      r.customerId = await page.locator("#customer-id").innerText();
      await page.click("#tokens-btn");
      await page.waitForFunction(() => /Saved tokens/.test(document.getElementById("summary").innerText), null, { timeout: 30000 });
      r.tokensSummary = await page.locator("#summary").innerText();
      await page.click("#charge-btn");
      await page.waitForFunction(() => /Buyer-not-present charge:/.test(document.getElementById("summary").innerText), null, { timeout: 45000 });
      r.chargeSummary = await page.locator("#summary").innerText();
      r.chargeScreenshot = await shot(page, `${key}-${tag}-e-merchant-charge-saved`);
    }
  } catch (e) {
    r.error = String(e);
    await shot(page, `${key}-${tag}-error`).catch(() => {});
    for (const p of ctx.pages()) if (p !== page) await shot(p, `${key}-${tag}-error-popup`).catch(() => {});
  }
  await ctx.close();
  return r;
}

for (const key of which) {
  const buyer = BUYERS[key];
  console.log(`=== ${buyer.label}`);
  results[key] = { label: buyer.label, ranAt: new Date().toISOString() };
  results[key].wallet = await wallet(key, buyer);
  console.log("wallet", results[key].wallet.error ?? "ok");
  results[key].checkout = await checkout(key, buyer, "checkout");
  console.log("checkout", results[key].checkout.summary, results[key].checkout.error ?? "");
  results[key].vault = await checkout(key, buyer, "vault");
  console.log("vault", results[key].vault.summary, "|", results[key].vault.chargeSummary ?? "", results[key].vault.error ?? "");
  fs.writeFileSync(RESULTS, JSON.stringify(results, null, 2));
}
await browser.close();
