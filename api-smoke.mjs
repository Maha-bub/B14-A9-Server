// End-to-end API smoke test. Requires the frontend (localhost:3000, for
// better-auth sign-up cookies) and this backend on PORT 5001.
// Run: node --check index.js && PORT=5001 node index.js (separate shell), then `node api-smoke.mjs`.
import { MongoClient } from "mongodb"
import { readFileSync } from "node:fs"

const env = {}
for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
  const m = line.match(/^([^#=]+)=(.*)$/)
  if (m) env[m[1].trim()] = m[2].trim()
}
const frontend = "http://localhost:3000"
const backend = "http://localhost:5001"
const password = "SmokeTest123!"
const stamp = Date.now()
let n = 0
let failures = 0

function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: got=${actual} want=${expected}`)
}

async function signup(role) {
  n += 1
  const email = `e2e-${role}-${stamp}-${n}@example.com`
  const res = await fetch(`${frontend}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: frontend },
    body: JSON.stringify({ name: `E2E ${role} ${n}`, email, password, requestedRole: role }),
  })
  const json = await res.json().catch(() => ({}))
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ")
  return { email, cookie, id: json.user?.id, role }
}

async function call(method, path, { cookie, body } = {}) {
  const res = await fetch(`${backend}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: frontend, ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

const uri = `mongodb+srv://${env.DB_USERNAME}:${env.DB_PASSWORD}@cluster0.uhujvlp.mongodb.net/`
const client = new MongoClient(uri)
await client.connect()
const db = client.db("pizzaHub")

const vendorA = await signup("vendor")
const vendorB = await signup("vendor")
const customer = await signup("customer")
const customer2 = await signup("customer")
const admin = await signup("customer") // promoted directly in DB below

// Promote the temp admin directly (public admin registration is closed).
await db.collection("user").updateOne(
  { email: admin.email },
  { $set: { role: "admin" } }
)

const pizza = (name, price) => ({
  name,
  description: "E2E smoke pizza.",
  image: "https://images.unsplash.com/photo-1513104890138-7c749659a591?q=80&w=800&auto=format&fit=crop",
  price,
  categories: ["special"],
})

const pA = (await call("POST", "/api/products", { cookie: vendorA.cookie, body: pizza("SmokeE2E Alpha", 10) })).json.data
const pB = (await call("POST", "/api/products", { cookie: vendorB.cookie, body: pizza("SmokeE2E Beta", 20) })).json.data
const pPending = (await call("POST", "/api/products", { cookie: vendorA.cookie, body: pizza("SmokeE2E Pending", 5) })).json.data

check("admin approve A", (await call("PATCH", `/api/admin/products/${pA._id}/approve`, { cookie: admin.cookie })).status, 200)
check("admin approve B", (await call("PATCH", `/api/admin/products/${pB._id}/approve`, { cookie: admin.cookie })).status, 200)

// --- Ordering ---------------------------------------------------------------
const delivery = { name: "E2E Tester", phone: "+8801000000000", address: "1 Smoke Street" }
const placed = await call("POST", "/api/orders", {
  cookie: customer.cookie,
  body: {
    items: [
      { productId: pA._id, quantity: 2 },
      { productId: pB._id, quantity: 1 },
    ],
    delivery,
    total: 0.01, // spoofed — must be ignored
  },
})
check("place multi-vendor order", placed.status, 201)
const orders = placed.json.data?.orders ?? []
check("one order per vendor", orders.length, 2)
const orderA = orders.find((o) => o.vendorId === vendorA.id)
const orderB = orders.find((o) => o.vendorId === vendorB.id)
check("order A server total", orderA?.total, 20)
check("order B server total", orderB?.total, 20)
check("order starts pending", orderA?.status, "pending")

check("anon order detail 401", (await call("GET", `/api/orders/${orderA._id}`)).status, 401)
check("other customer detail 403", (await call("GET", `/api/orders/${orderA._id}`, { cookie: customer2.cookie })).status, 403)
check("other vendor detail 403", (await call("GET", `/api/orders/${orderA._id}`, { cookie: vendorB.cookie })).status, 403)
check("owning vendor detail 200", (await call("GET", `/api/orders/${orderA._id}`, { cookie: vendorA.cookie })).status, 200)
check("customer cannot accept", (await call("PATCH", `/api/orders/${orderA._id}/status`, { cookie: customer.cookie, body: { status: "accepted" } })).status, 403)
check("other vendor cannot accept", (await call("PATCH", `/api/orders/${orderA._id}/status`, { cookie: vendorB.cookie, body: { status: "accepted" } })).status, 403)
check("vendor accepts", (await call("PATCH", `/api/orders/${orderA._id}/status`, { cookie: vendorA.cookie, body: { status: "accepted" } })).status, 200)
check("customer cannot cancel accepted", (await call("PATCH", `/api/orders/${orderA._id}/cancel`, { cookie: customer.cookie })).status, 409)
check("vendor completes", (await call("PATCH", `/api/orders/${orderA._id}/status`, { cookie: vendorA.cookie, body: { status: "completed" } })).status, 200)
check("no transition out of completed", (await call("PATCH", `/api/orders/${orderA._id}/status`, { cookie: vendorA.cookie, body: { status: "cancelled" } })).status, 409)
check("invalid status value 400", (await call("PATCH", `/api/orders/${orderB._id}/status`, { cookie: vendorB.cookie, body: { status: "delivered" } })).status, 400)

check("pending product cannot be ordered", (await call("POST", "/api/orders", { cookie: customer.cookie, body: { items: [{ productId: pPending._id, quantity: 1 }], delivery } })).status, 400)
check("vendor cannot place customer order", (await call("POST", "/api/orders", { cookie: vendorA.cookie, body: { items: [{ productId: pA._id, quantity: 1 }], delivery } })).status, 403)
check("quantity zero rejected", (await call("POST", "/api/orders", { cookie: customer.cookie, body: { items: [{ productId: pA._id, quantity: 0 }], delivery } })).status, 400)

const placed2 = await call("POST", "/api/orders", { cookie: customer.cookie, body: { items: [{ productId: pA._id, quantity: 1 }], delivery } })
const orderC = placed2.json.data?.orders?.[0]
check("customer cancels pending order", (await call("PATCH", `/api/orders/${orderC._id}/cancel`, { cookie: customer.cookie })).status, 200)
check("cancel again 409", (await call("PATCH", `/api/orders/${orderC._id}/cancel`, { cookie: customer.cookie })).status, 409)

const myOrders = await call("GET", "/api/orders/my-orders", { cookie: customer.cookie })
check("my-orders list", myOrders.json.meta?.total >= 3, true)
const vendorOrders = await call("GET", "/api/orders/vendor", { cookie: vendorA.cookie })
check("vendor orders only own", vendorOrders.json.data.every((o) => o.vendorId === vendorA.id), true)

// --- Addresses ---------------------------------------------------------------
const addr = await call("POST", "/api/users/me/addresses", { cookie: customer.cookie, body: { label: "Home", address: "1 Smoke Street", phone: "+8801" } })
check("create address", addr.status, 201)
check("other user cannot delete address", (await call("DELETE", `/api/users/me/addresses/${addr.json.data._id}`, { cookie: customer2.cookie })).status, 404)
check("delete own address", (await call("DELETE", `/api/users/me/addresses/${addr.json.data._id}`, { cookie: customer.cookie })).status, 200)

// --- Admin -------------------------------------------------------------------
check("non-admin stats 403", (await call("GET", "/api/admin/stats", { cookie: customer.cookie })).status, 403)
const stats = await call("GET", "/api/admin/stats", { cookie: admin.cookie })
check("admin stats users", stats.json.data?.users?.total >= 5, true)
check("admin stats orders", stats.json.data?.orders?.total >= 3, true)
const users = await call("GET", `/api/admin/users?search=${encodeURIComponent("e2e-customer")}`, { cookie: admin.cookie })
check("admin user search", users.json.data.length >= 2, true)
check("admin cannot change own role", (await call("PATCH", `/api/admin/users/${admin.id}/role`, { cookie: admin.cookie, body: { role: "customer" } })).status, 400)
check("admin changes role", (await call("PATCH", `/api/admin/users/${customer2.id}/role`, { cookie: admin.cookie, body: { role: "vendor" } })).status, 200)
const adminOrders = await call("GET", "/api/admin/orders?status=completed", { cookie: admin.cookie })
check("admin orders filter", adminOrders.json.data.every((o) => o.status === "completed"), true)

// --- Cleanup -----------------------------------------------------------------
const ids = [vendorA.id, vendorB.id, customer.id, customer2.id, admin.id]
await db.collection("orders").deleteMany({ $or: [{ customerId: { $in: ids } }, { vendorId: { $in: ids } }] })
await db.collection("addresses").deleteMany({ userId: { $in: ids } })
await db.collection("products").deleteMany({ name: /SmokeE2E/ })
for (const acct of [vendorA, vendorB, customer, customer2, admin]) {
  const user = await db.collection("user").findOne({ email: acct.email })
  if (user) {
    await db.collection("session").deleteMany({ userId: user._id })
    await db.collection("account").deleteMany({ userId: user._id })
    await db.collection("user").deleteOne({ _id: user._id })
  }
}
console.log(failures === 0 ? "ALL_PASS" : `FAILURES=${failures}`)
await client.close()
process.exit(failures === 0 ? 0 : 1)
