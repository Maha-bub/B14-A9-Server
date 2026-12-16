# 🍕 PizzaHub — Server (Backend)

PizzaHub is a three-role pizza marketplace (**customer · vendor · admin**).
This repository is the **API backend only**: an Express 5 service with the
native MongoDB driver that owns all business logic — products, approvals,
orders, addresses, admin operations, image uploads and Stripe Premium.

The frontend lives in [`../B14-A9-Client`](../B14-A9-Client) (Next.js +
Better Auth). The repos are independent: never merge them, never push one
side's code to the other. For the exhaustive architecture/implementation
reference, see [`PROJECT_CONTEXT.md`](./PROJECT_CONTEXT.md).

---

## ✨ Features

- **Product catalog** — public browsing of *approved* pizzas with search,
  category/price filters, sorting and pagination; full vendor CRUD with an
  approval workflow (`pending → approved/rejected`, rejection reasons,
  availability toggles; vendor edits to approved pizzas go back to pending)
- **Ordering** — server-priced checkout (client-sent prices/totals ignored),
  multi-vendor carts split into one order per vendor, item snapshots,
  lifecycle-enforced status transitions (`pending → accepted → completed`,
  `cancelled`) with conditional updates and ownership checks
- **Authentication bridge + JWT** — verifies Better Auth sessions issued by
  the Next.js frontend (same MongoDB database + secret) and issues
  short-lived HS256 JWTs (`POST /api/auth/token`: Bearer body token +
  httpOnly cookie; `POST /api/auth/logout` clears it). Every private route
  is protected; roles are always re-read from MongoDB — client-sent user
  ids/roles are never trusted
- **Admin API** — platform stats, user search/role management (self-change
  and last-admin demotion blocked), product approvals, order oversight
- **Image upload** — `POST /api/uploads/image` (JPEG/PNG/WebP/GIF ≤ 5MB)
  proxied to ImgBB with the API key kept server-side
- **Vendor Premium** — one-time Stripe Checkout with server-side session
  verification (metadata, payment status, price, amount) and idempotent
  payment records
- Consistent JSON envelope `{ success, message, data?, meta? }`, safe error
  handling (no stack traces or internals leaked to clients)

Customer orders are **cash on delivery** — there is intentionally no
customer Stripe checkout.

---

## 🛠 Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js (ESM, `"type": "module"` — use `import`, never `require`) |
| Framework | Express 5.3 |
| Database | MongoDB Atlas via native driver 7.10 (no Mongoose), database **`pizzaHub`** |
| Auth verification | Better Auth 1.7.30 (verify-only instance sharing the frontend's DB + secret) |
| Uploads | multer 2.5 (memory storage) → ImgBB |
| Payments | Stripe 23 (Checkout, one-time payments) |
| CORS | `cors` — `http://localhost:3000` + optional `FRONTEND_URL`, credentials enabled |

The backend is intentionally a **single file, `index.js`**, by established
convention. It connects to MongoDB *before* listening and exits if required
env vars or the DB connection fail. Importing `index.js` has side effects
(connects + listens), so it is not unit-test-importable — verification is
done with the smoke scripts below.

---

## 📁 Project Structure

```
.
├── index.js               Entire API (auth middleware, products, orders,
│                          addresses, admin, uploads, payments)
├── scripts/
│   └── create-admin.mjs   Secure admin bootstrap (public sign-up can
│                          never create admins)
├── product-smoke.mjs      Product API smoke test (needs backend :5001)
├── api-smoke.mjs          Full orders/admin E2E smoke test (needs :5001)
├── PROJECT_CONTEXT.md     Exhaustive implementation reference
├── .env.example           Environment template (placeholders only)
└── package.json
```

### Collections (database `pizzaHub`)
`user`, `session`, `account`, `verification` (Better Auth, owned by the
frontend) · `products`, `orders`, `addresses`, `payments` (this backend).
Key product fields: `name, description, image, price, oldPrice, categories,
deliveryTime, isVeg, isAvailable, badge, rating, reviews, vendorId,
vendorName, status, rejectionReason, timestamps`. Key order fields:
`checkoutId, customerId/Name/Email, vendorId/Name, items[] (snapshots),
total, status, paymentMethod, delivery{name,phone,address}`.
Full shapes: see `PROJECT_CONTEXT.md`.

---

## 🚀 Setup Guide

### Prerequisites
- **Node.js 20+** and npm
- **MongoDB Atlas** cluster with a database user (`DB_USERNAME`/`DB_PASSWORD`)
  and your IP allowlisted — the server will not start without DB access
- (Optional) ImgBB API key, Stripe test keys
- The frontend running on `:3000` for browser flows and smoke tests

> Windows: PowerShell blocks `npm.ps1` on many machines — use `npm.cmd`.

### 1. Clone both repos side by side
```powershell
git clone https://github.com/Maha-bub/B14-A9-Server.git
git clone https://github.com/Maha-bub/B14-A9-Client.git
```

### 2. Install dependencies
```powershell
cd B14-A9-Server
npm.cmd install
```

### 3. Configure environment
Copy `.env.example` to `.env` (gitignored — never commit it) and fill in:

| Variable | Required | Description |
|---|---|---|
| `DB_USERNAME` / `DB_PASSWORD` | ✅ | Atlas credentials; the SRV URI is assembled in `index.js` (URL-encode special chars in the password if needed) |
| `BETTER_AUTH_SECRET` | ✅ | Must **match the frontend's** `BETTER_AUTH_SECRET` so sessions verify |
| `JWT_SECRET` | ✅* | HS256 signing secret for access tokens (*token endpoints return 503 until set; session-cookie auth still works) |
| `JWT_EXPIRES_IN` | — | Token lifetime, default `1h` (`s`/`m`/`h`/`d` suffixes) |
| `PORT` | — | Default `5000` |
| `FRONTEND_URL` | — | Extra allowed CORS origin (deployed frontend); `http://localhost:3000` is always allowed |
| `IMGBB_API_KEY` | for uploads | ImgBB key; upload endpoint returns 503 until set |
| `STRIPE_SECRET_KEY` | for Premium | Stripe secret key (test mode for now) |
| `STRIPE_PRICE_ID` | for Premium | One-time $50 USD test price: `price_1Un1FnJnpGKzCFcQeP4tcRix` (product "Get-Premium"); create the live equivalent for production |

### 4. Create the first admin account
Public registration can only create customers/vendors. Bootstrap an admin:
```powershell
$env:ADMIN_EMAIL = "you@example.com"
$env:ADMIN_PASSWORD = "<strong-password>"
$env:ADMIN_NAME = "Your Name"   # optional
node scripts/create-admin.mjs
```
Re-running promotes an existing account and resets its password (recovery
path — there is no password-change UI).

### 5. Run the server
```powershell
node index.js                  # no start/dev script by design
# → "You successfully connected to MongoDB!"
# → "Server is running on port 5000"
curl http://localhost:5000/    # → Hello World!
```
Restart the process after any `.env` change (values load at boot).

### 6. Verify with the smoke tests
Both scripts sign up throwaway users through the frontend
(`localhost:3000` must be running) and clean up after themselves. They
expect the backend on port **5001**:
```powershell
$env:PORT = '5001'; node index.js   # second terminal
node --check index.js               # syntax check
node product-smoke.mjs              # product CRUD + ownership + validation
node api-smoke.mjs                  # ordering, IDOR, transitions, addresses, admin (35 checks)
```
There is no real test suite (`npm test` is the placeholder that exits 1 by
design inherited from `npm init`) — do not invent one; use the smokes.

### 7. First end-to-end walkthrough
1. Frontend: sign up as **vendor** → add a pizza → it is `pending`.
2. Sign in as **admin** → approve it under Admin → Products.
3. It appears publicly via `GET /api/products` and on the frontend `/menu`.
4. Sign up/in as **customer** → `POST /api/orders` (or via the cart UI).
5. Vendor accepts/completes via `PATCH /api/orders/:id/status`; customer
   tracks via `GET /api/orders/my-orders`.

---

## 📜 API Reference (summary)

All responses: `{ success, message, data?, meta? }`. Errors:
`{ success: false, message }` (400 validation · 401/403 auth · 404 · 409 conflict).

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /` | public | Smoke text |
| `GET /api/products` | public | Approved+available list (`category, search, location, sort, minPrice, maxPrice, page, limit`) |
| `GET /api/products/:id` | public* | Detail (*pending visible to owner/admin) |
| `GET /api/products/mine` | vendor/admin | Own products (`?status`) |
| `POST /api/products` | vendor/admin | Create (vendor→pending, admin→approved) |
| `PATCH /api/products/:id` | vendor own/admin | Partial update (public-field edits re-pend) |
| `DELETE /api/products/:id` | vendor own/admin | Delete |
| `POST /api/orders` | customer | Server-priced checkout, one order per vendor |
| `GET /api/orders/my-orders` | customer | Own order history |
| `GET /api/orders/vendor` | vendor | Incoming orders |
| `GET /api/orders/:id` | owner vendor/customer/admin | Order detail |
| `PATCH /api/orders/:id/status` | per transition | accept/complete/cancel |
| `PATCH /api/orders/:id/cancel` | customer own | Cancel pending order |
| `GET/POST /api/users/me/addresses` | any | Saved addresses |
| `DELETE /api/users/me/addresses/:id` | owner | Delete address |
| `GET /api/auth/me` | any | Session user (+ `isPremium`) |
| `POST /api/auth/token` | any | Issue JWT (Bearer body + httpOnly cookie) |
| `POST /api/auth/logout` | any | Clear JWT cookie |
| `POST /api/uploads/image` | any | Multipart image → ImgBB URL |
| `POST /api/payments/create-checkout-session` | vendor | Stripe Premium checkout (409 if already Premium) |
| `POST /api/payments/verify-session` | vendor | Server-side payment verification (idempotent) |
| `GET /api/admin/stats` | admin | Platform counts |
| `GET /api/admin/users` | admin | Search/filter users |
| `PATCH /api/admin/users/:id/role` | admin | Change role (self/last-admin protected) |
| `GET /api/admin/products` | admin | All products (`?status`) |
| `PATCH /api/admin/products/:id/approve` | admin | Approve product |
| `PATCH /api/admin/products/:id/reject` | admin | Reject with `{ reason }` |
| `GET /api/admin/orders` | admin | All orders (`?status&search`) |

---

## 🌍 Deployment Notes

- **Production (Vercel):** `https://b14-a9-server-eta.vercel.app`
  (`vercel.cmd deploy --prod`; the root `index.js` Express app is exported
  as the serverless handler — `VERCEL=1` guards skip `listen`/`exit`).
  Production env vars are configured in Vercel.
- Set `FRONTEND_URL` (Vercel, Production) to the deployed frontend origin
  (CORS + Stripe success/cancel URLs), then redeploy. Better Auth cookies are `SameSite=Lax` by default —
  cross-site production frontends need cookie review on the Next.js side.
- Atlas: allowlist the host's IP (or `0.0.0.0/0` consciously).
- Premium: swap backend `.env` to live keys + a live-mode $50 price when
  going to production — no code change needed.
- Process manager recommended (`node index.js` under PM2/systemd); there
  is no build step.

## 🧩 Troubleshooting

- **Exits immediately naming env vars** → required `.env` vars missing/blank.
- **`Failed to connect to MongoDB`** → Atlas IP allowlist, credentials, or
  special characters in the password (URL-encode them).
- **`npm.ps1` cannot be loaded** → use `npm.cmd`.
- **`npm start` fails** → by design; run `node index.js`.
- **Uploads return 503 "not configured"** → set `IMGBB_API_KEY`, restart.
- **Premium returns 503** → set `STRIPE_SECRET_KEY` + `STRIPE_PRICE_ID`, restart.
- **403 Origin not allowed** → add the frontend origin to `FRONTEND_URL`.

## 📄 License

Private project — all rights reserved.
