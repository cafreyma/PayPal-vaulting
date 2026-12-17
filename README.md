# PayPal checkout + vaulting demo (sandbox)

A minimal Node/Express app showing two PayPal flows with the JS SDK v6 and the Orders v2 REST API:

1. **One-time checkout** (`/`) — [PayPal quick start](https://developer.paypal.com/checkout/integrate): server creates an order, buyer approves in the PayPal popup, server captures.
2. **Save PayPal with purchase** (`/vault.html`) — [save-with-purchase guide](https://developer.paypal.com/sdk/js/save-with-purchase/paypal): the order includes
   `payment_source.paypal.attributes.vault = { store_in_vault: "ON_SUCCESS", usage_type: "MERCHANT", customer_type: "CONSUMER" }`.
   After capture the page shows the vault id and customer id, and can:
   - charge the saved account with the buyer not present (`payment_source.paypal.vault_id`), and
   - list the customer's saved tokens (`GET /v3/vault/payment-tokens?customer_id=…`).

Every PayPal request/response is shown on the page and appended to `data/api-log.jsonl`.

## Run locally

```bash
cp .env.example .env   # fill in sandbox REST app credentials ("Save payment methods" must be enabled on the app)
npm install
npm start              # http://localhost:3000
```

## Server routes

| Route | PayPal call |
|---|---|
| `POST /api/orders` `{flow: "checkout" \| "vault"}` | `POST /v2/checkout/orders` |
| `POST /api/orders/:id/capture` | `POST /v2/checkout/orders/:id/capture`, then `GET /v2/checkout/orders/:id` |
| `POST /api/vault/charge` `{vaultId}` | `POST /v2/checkout/orders` with `payment_source.paypal.vault_id` |
| `GET /api/vault/tokens?customer_id=` | `GET /v3/vault/payment-tokens` |

## Automated test

`tests/run-tests.mjs` drives the flows with Playwright using sandbox buyer accounts read from a local, git-ignored `.env.test`
(`BUYER_NOCARD_EMAIL/PASSWORD`, `BUYER_CARD_EMAIL/PASSWORD`). Screenshots and results go to the git-ignored `docs/` folder.

```bash
npx playwright install chromium
node tests/run-tests.mjs nocard card            # against localhost
BASE=https://<your-app>.onrender.com OUT=docs/render node tests/run-tests.mjs card
```

## Deploy to Render

`render.yaml` defines a free Node web service. Set `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` in the Render dashboard.

## TODO (next iteration)

- [ ] **Member login + attach the payment token**
  - Add a simple login/logout flow with a server-side session.
  - When a vaulted purchase completes, save the PayPal vault id and customer id against the logged-in member.
  - Look up the vault id from the session on the server; stop accepting `vaultId` / `customer_id` from the browser, so a member can only use their own token.
- [ ] **Show the saved PayPal account**
  - On the member's page, load their saved tokens with `GET /v3/vault/payment-tokens?customer_id=…` and show that PayPal is vaulted, with the account email masked (e.g. `PayPal: j***@example.com`).
  - The funding instrument can't be shown from this API: a `paypal` token has no card or bank fields, even if the buyer has a card linked in PayPal.
- [ ] **Checkout with the vaulted PayPal account**
  - Add a returning-member checkout in the UI: show the saved PayPal account as a payment option, and pay with it without logging in to PayPal again.
  - This is a buyer-present payment, separate from the existing "buyer not present" charge button.

### Later

- [ ] **Save a card directly (brand + last digits)**
  - Add PayPal's card fields to the checkout page and vault the card with the purchase. A `card` token does return brand, last digits and expiry, so the member's page can show e.g. `Visa ••1234`.
  - First check that card processing is available and enabled for the sandbox account (depends on country).
