# PizzaHub — Project Context

PizzaHub is a pizza marketplace with three roles: **customer**, **vendor**,
and **admin**. This document describes the actual implementation (the older
`AGENTS.md` in this repo predates the write APIs — this file is current).

## Repositories

| Part | Repo | Local folder | Stack |
|---|---|---|---|
| Frontend | `Maha-bub/B14-A9-Client` | `../B14-A9-Client` | Next.js 16.4.6, React 19.3.1, TypeScript, Tailwind v4, shadcn/ui (Base UI), Better Auth |
| Backend | `Maha-bub/B14-A9-Server` | this folder | Node.js ESM, Express 5, native MongoDB driver, Better Auth (verify-only) |

The repos are independent: never merge them, never push one side's code to
the other. Business APIs live only in this backend; the Next.js app owns
only Better Auth issuance (`/api/auth/[...all]`) and Server Actions that call
Better Auth directly (sign-in/up, profile update).

## Architecture

- Database: MongoDB Atlas, database **`pizzaHub`** (lowercase, case-sensitive;
  must match the frontend Better Auth database — both apps share it).
- The backend is a single file, `index.js`, by established convention. It
  connects to MongoDB **before** `app.listen` and exits if the connection or
  required env vars are missing.
- The frontend talks to the backend two ways:
  - Server Components: `lib/api-server.ts` forwards the visitor's cookies.
  - Browser: `lib/api.ts` `clientApi()` with `credentials: "include"`.
- Cart is browser-side only (`localStorage`, `components/cart/cart-provider.tsx`).
  Checkout posts items to the backend, which re-prices everything server-side.

## Authentication flow

1. **Issuance (frontend only):** Better Auth (`lib/auth.ts` in the client)
   with the MongoDB adapter on `pizzaHub`, email/password + Google. Sessions
   are cookies (`better-auth.session_token`).
2. **Verification (backend):** `index.js` creates a second Better Auth
   instance sharing the same DB + `BETTER_AUTH_SECRET` and resolves sessions
   via `auth.api.getSession({ headers })` — no auth endpoints are mounted on
   Express, and no second auth system exists. `requireAuth` → 401,
   `requireRole(...)` → 403, `softAuth` for public reads that may show more
   to owners/admins.
3. **JWT access tokens:** `POST /api/auth/token` (requires a valid session
   or JWT) issues a short-lived HS256 JWT (`JWT_SECRET`, `JWT_EXPIRES_IN`,
   default `1h`), returned in the body for `Authorization: Bearer` API
   clients and set as an httpOnly `ph-access-token` cookie for browsers.
   `POST /api/auth/logout` clears that cookie. Resolution order in
   `resolveRequestUser`: Bearer JWT → JWT cookie → Better Auth session
   (an invalid Bearer token is rejected outright). For JWTs the user —
   and their **role** — is loaded fresh from MongoDB on every request;
   token claims are never trusted for authorization, and client-sent
   user ids/roles are ignored everywhere (verified by smoke tests:
   tampered/forged/expired tokens → 401).
4. **Protected surface:** every non-public route requires auth — product
   writes + `mine`, all `orders` (create/list/detail/status/cancel),
   `addresses`, `uploads/image`, `payments/*`, all `admin/*`, `auth/me`.
   Public: `GET /`, `GET /api/products`, `GET /api/products/:id`
   (soft-auth; pending products visible only to owner/admin). Ownership is
   checked server-side on every update/delete/read of owned resources
   (products, orders, addresses), order transitions are conditional
   updates, and all request bodies are whitelist-validated. The Next.js
   proxy (`proxy.ts`) additionally redirects anonymous requests for
   `/cart`, `/dashboard/*` and `/menu/:id` to sign-in before rendering —
   a presence gate on the Better Auth session cookie or the mirrored JWT
   cookie (`ph-access-token`, set on the frontend domain by a Server
   Action); page guards and backend verification remain authoritative.
5. **Roles:** `user.role` ∈ `customer | vendor | admin` (`input: false` in
   Better Auth), mirrored from `requestedRole` at sign-up by a frontend DB
   hook. **Public sign-up can only create customer/vendor** — selecting
   admin publicly is downgraded to customer in both the sign-up action and
   the DB hook. Google sign-ups are customers.
6. **Admin bootstrap:** there is intentionally no public admin registration.
   Create/promote an admin with `node scripts/create-admin.mjs`
   (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, optional `ADMIN_NAME` env vars; see the
   script header). Re-running resets the password — the recovery path, since
   there is no password-change UI.

## Collections (`pizzaHub`)

| Collection | Owner | Notes |
|---|---|---|
| `user` | Better Auth | `name, email, emailVerified, image, role, requestedRole, createdAt, updatedAt` — plus backend-managed `isPremium`, `premiumAt` |
| `session` | Better Auth | `token, expiresAt, userId, …` |
| `account` | Better Auth | credential + OAuth accounts |
| `verification` | Better Auth | — |
| `products` | Backend | see product shape below |
| `orders` | Backend | one order per vendor per checkout (`checkoutId` groups them) |
| `addresses` | Backend | per-user delivery addresses |
| `payments` | Backend | Stripe Premium payments (unique `stripeSessionId`) |

### Product document

```jsonc
{
  "_id": "ObjectId",
  "name": "…", "description": "…", "image": "https://…",
  "price": 12.99, "oldPrice": 15.99,           // oldPrice may be null
  "categories": ["bestseller", "spicy"],       // 1–5 lowercase tags
  "deliveryTime": "25–35 min", "isVeg": false,
  "location": "Banani, Dhaka",                 // optional, nullable; menu filter
  "isAvailable": true,                          // false hides from public
  "badge": null,                                // e.g. "Bestseller"
  "rating": 0, "reviews": 0,                    // server-set, display only
  "vendorId": "<better-auth user id>",          // hidden in public reads
  "vendorName": "Snapshot at creation",
  "status": "pending | approved | rejected",    // approval workflow
  "rejectionReason": null,                      // set by admin on reject
  "createdAt": "…", "updatedAt": "…"
}
```

Approval rules: vendor-created → `pending`; admin-created → `approved`.
Only `approved` + available products are public. A vendor editing
public-facing fields of an approved/rejected product sends it back to
`pending` (availability toggles do not). Rejected vendors see the reason and
can edit → back to `pending`.

### Order document

```jsonc
{
  "_id": "…", "checkoutId": "…shared per checkout…",
  "customerId": "…", "customerName": "…", "customerEmail": "…",
  "vendorId": "…", "vendorName": "…",
  "items": [{ "productId": "…", "name": "…", "image": "…",
              "price": 0, "quantity": 0, "lineTotal": 0 }],   // snapshots
  "total": 0,                                  // server-computed
  "status": "pending | accepted | completed | cancelled",
  "paymentMethod": "cash-on-delivery",
  "delivery": { "name": "…", "phone": "…", "address": "…" },
  "createdAt": "…", "updatedAt": "…"
}
```

Order lifecycle (enforced with conditional updates):
`pending → accepted` (vendor), `accepted → completed` (vendor/admin),
`pending|accepted → cancelled` (vendor/admin), `pending → cancelled`
(customer). Anything else → 409; wrong actor → 403.

## API reference (all bodies `{ success, message, data?, meta? }`)

Public:
- `GET /` — `Hello World!` smoke text
- `GET /api/products?category&search&location&sort&minPrice&maxPrice&page&limit`
- `GET /api/products/:id` — pending/rejected visible only to owner/admin (else 404)

Auth (any signed-in user):
- `GET /api/auth/me` — session user + `isPremium`/`premiumSince`
- `POST /api/uploads/image` — multipart `image` (JPEG/PNG/WebP/GIF ≤ 5MB) → ImgBB URL. 503 until `IMGBB_API_KEY` is set.
- `GET/POST /api/users/me/addresses`, `DELETE /api/users/me/addresses/:id`

Customer:
- `POST /api/orders` — `{ items: [{productId, quantity}], delivery }`; server re-prices, groups by vendor, snapshots items. Client-sent prices/totals/vendorIds are ignored.
- `GET /api/orders/my-orders?status&page&limit`
- `PATCH /api/orders/:id/cancel` — own pending orders only

Vendor:
- `GET /api/products/mine?status&page&limit`
- `GET /api/orders/vendor?status&page&limit`
- `PATCH /api/orders/:id/status` — accept/complete/cancel per lifecycle above
- `POST /api/payments/create-checkout-session` — vendor only; 409 if already Premium; 503 until Stripe is configured
- `POST /api/payments/verify-session` `{ sessionId }` — server-side verification (mode, `payment_status`, metadata user, price ID, quantity, amount/currency); idempotent via `payments`

Products (vendor own / admin any):
- `POST /api/products`, `PATCH /api/products/:id`, `DELETE /api/products/:id`

Admin:
- `GET /api/admin/stats`
- `GET /api/admin/users?role&search&page&limit`
- `PATCH /api/admin/users/:id/role` `{ role }` — cannot change own role or demote the last admin
- `GET /api/admin/products?status&page&limit`
- `PATCH /api/admin/products/:id/approve`
- `PATCH /api/admin/products/:id/reject` `{ reason }` (required)
- `GET /api/admin/orders?status&search&page&limit`

Errors: `{ success: false, message }`; 400 validation, 401/403 auth, 404
missing, 409 conflicts, 502 upload failure, 503 unconfigured integration,
500 generic (details logged server-side only).

## Environment variables

Backend (`.env`, see `.env.example`): `DB_USERNAME`, `DB_PASSWORD`,
`BETTER_AUTH_SECRET` (required); `JWT_SECRET` (+ optional
`JWT_EXPIRES_IN`, default `1h`) for access tokens; `PORT` (default 5000),
`FRONTEND_URL` (extra CORS origin; `http://localhost:3000` always allowed);
`IMGBB_API_KEY`; `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` (Premium).

Frontend: `MONGODB_CLIENT_URI`, `BETTER_AUTH_SECRET` (same value as
backend), `BETTER_AUTH_BASE_URL`, `GOOGLE_CLIENT_ID/SECRET`,
`NEXT_PUBLIC_API_BASE_URL` (default `http://localhost:5000`).

## Flows

- **Sell:** vendor registers → adds pizza (photo upload or image URL) →
  `pending` → admin approves/rejects (reason shown to vendor) → public menu.
- **Order:** customer adds pizzas (multi-vendor cart allowed) → checkout
  with delivery details → one order per vendor, totals computed on server →
  vendor accepts/completes; customer can cancel while pending.
- **Images:** browser → `POST /api/uploads/image` (backend holds the ImgBB
  key) → URL stored on product/profile. Without a key the endpoint returns
  503 and the URL field still works.
- **Premium:** vendor → Stripe Checkout (one-time, env `STRIPE_PRICE_ID`) →
  Stripe returns to the private `/dashboard/vendor/premium/success` page
  (or `/cancel` on abandonment), which calls the backend to verify the
  session server-side → `payments` record (unique session id) +
  `user.isPremium`. The success URL alone never grants Premium.
  Customer orders are cash-on-delivery; there is no customer Stripe checkout.

## Running locally (Windows PowerShell)

```powershell
# backend (this repo)
npm.cmd install
$env:PORT = '5000'; node index.js        # no start/dev script by design

# frontend (../B14-A9-Client)
npm.cmd install
npm.cmd run dev                          # http://localhost:3000

# verify backend
node --check index.js
node product-smoke.mjs                   # backend must be on port 5001
node api-smoke.mjs                       # full orders/admin E2E (port 5001)
```

There is no automated test suite (`npm test` is the placeholder); the two
smoke scripts above are the verification tools — they create temp accounts
and clean them up.

## Deployment notes

- **Production (Vercel):** `https://b14-a9-server-eta.vercel.app` — deployed
  with `vercel.cmd deploy --prod` (project `b14-a9-server` linked via
  `.vercel/`; the root `index.js` Express app is auto-detected, exported as
  the serverless handler, `VERCEL=1` guards skip `listen`/`process.exit`).
  Production env vars are set in Vercel. The frontend's
  `NEXT_PUBLIC_API_BASE_URL` points here.
- Set `FRONTEND_URL` in Vercel (Production) to the deployed frontend origin
  (CORS + Stripe URLs) once the frontend is deployed, then redeploy. The
  deployed frontend origin `https://pizzahub-lac.vercel.app` is also
  allowlisted in code. Note: auth cookies are host-scoped — browser calls
  from the deployed frontend to this backend rely on the JWT cookie/Bearer
  flow, not the frontend's Better Auth cookie (different host).
  Better Auth cookies are `SameSite=Lax` by default — cross-site production
  deployments need cookie/baseURL review on the frontend.
- The MongoDB Atlas SRV URI is assembled from `DB_USERNAME`/`DB_PASSWORD`
  (URL-encode special characters in the password if needed) — allowlist the
  host's IP or use `0.0.0.0/0` consciously.
- Backend `baseURL` for its verify-only Better Auth instance is
  `http://localhost:${PORT}`; harmless for server-side `getSession`.

## Known limitations

- No password reset / email verification flow (Better Auth email stays
  unverified unless configured); Google login is the social path.
- `rating`/`reviews` are server-set placeholders (0) — no review system yet.
- No account suspension (Better Auth schema has no ban fields); admins
  manage roles instead.
- Stripe Premium is configured in **test mode**: product "Get-Premium"
  (`prod_VoeYrrfXy5QTjL`), one-time price **$50.00 USD**
  (`price_1Un1FnJnpGKzCFcQeP4tcRix`, stored as `STRIPE_PRICE_ID` in the
  backend `.env`; supplied by the project owner). For production, create
  the equivalent live-mode price with live keys and swap the env values.
  ImgBB still needs
  `IMGBB_API_KEY`; until set, upload endpoints return 503 with a clear
  message and the UI degrades gracefully.
- Homepage featured section falls back to the built-in sample pizzas until
  the catalog has approved products.
