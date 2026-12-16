# AGENTS.md

Single-file Node backend (`index.js` only): Express 5 + native MongoDB driver, DB name `pizzaHub` (lowercase — must match the frontend better-auth database). No other source dirs, no README, CI, lint, formatter, or typecheck config.

## Commands

- Install: `npm install`
- Run: `node index.js` — there is no `start`/`dev` script (`npm start` fails: Missing script). No build step.
- No tests: `npm test` is the placeholder `echo "Error: no test specified" && exit 1`. Do not invent a test command; use `node --check index.js` for syntax and a boot + smoke test.
- Smoke test: boot the server, then `GET http://localhost:5000/` returns `Hello World!`.
- Windows PowerShell on this machine blocks `npm.ps1`; use `npm.cmd` instead.
- Deploy: `vercel.cmd deploy --prod` (project `b14-a9-server` already linked via `.vercel/`; Vercel auto-detects the root `index.js` Express app — no `api/` dir or `vercel.json` needed). Production URL: `https://b14-a9-server-eta.vercel.app`. Env vars are already set on Vercel (Production + Preview); `FRONTEND_URL` is not — set it (Production) to the deployed frontend origin, then redeploy.

## Startup / env gotchas (load-bearing)

- ESM only (`"type": "module"` in `package.json`): use `import`, never `require`.
- `.env` is required, gitignored and untracked — never commit or print its values. Required vars: `DB_USERNAME`, `DB_PASSWORD`. Optional: `PORT` (fallback `5000`), `FRONTEND_URL` (extra allowed CORS origin, e.g. the deployed frontend URL). There is no `MONGO_URI` var: the Atlas SRV URI is assembled in `index.js` from those two vars plus a hardcoded host.
- Startup is sequential and DB-coupled: required env vars are validated first (missing/blank → error naming them + exit 1, no listen), then top-level `await connectToMongoDB()` runs before `app.listen`. Connection failures log only the error message (no credentials) and exit 1 — the server never reports ready without MongoDB. Atlas reachability / IP allowlist is therefore required even to serve `GET /`. On Vercel (`VERCEL=1`) both failures throw instead of `process.exit()`, and `app.listen()` is skipped entirely (the exported app is the serverless handler) — keep those guards.
- Importing `index.js` has side effects (connects to MongoDB and starts listening), so there is no clean way to import the app for tests without refactoring.

## Stack quirks

- Express `^5.3.0` (v5, not v4), `mongodb ^7.10.0` (no Mongoose), `dotenv` loaded via `import 'dotenv/config'`, CORS restricted to `http://localhost:3000` plus optional `FRONTEND_URL` (credentials enabled; requests with no `Origin` header are allowed), `express.json()`.
- `db` (`connectedClient.db('pizzaHub')`) is obtained at startup and used by the read-only products routes; no write routes or auth exist yet. `connectToMongoDB` is exported. Do not rename the database back to `PizzaHub`: MongoDB names are case-sensitive, and the frontend auth data lives in `pizzaHub`.
- Products API (read-only): `GET /api/products` (query `category`, `page`, `limit` ≤ 100; `{ success, message, data, meta }`) and `GET /api/products/:id` (ObjectId-validated). Product fields mirror the frontend `FeaturedPizza` type.
- API errors use a JSON envelope `{ success: false, message }`: unknown routes → 404, malformed JSON → 400, 5xx → generic message (full error logged server-side only, never sent to clients).
