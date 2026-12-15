import { MongoClient } from "mongodb"
import { readFileSync } from "node:fs"

const env = {}
for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
  const match = line.match(/^([^#=]+)=(.*)$/)
  if (match) env[match[1].trim()] = match[2].trim()
}

const frontend = "http://localhost:3000"
const backend = "http://localhost:5001"
const password = "SmokeTest123!"
const stamp = Date.now()

let signupCounter = 0
async function signup(role) {
  signupCounter += 1
  const email = `prod-${role}-${stamp}-${signupCounter}@example.com`
  const res = await fetch(`${frontend}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: frontend },
    body: JSON.stringify({
      name: `Prod ${role}`,
      email,
      password,
      requestedRole: role,
    }),
  })
  const json = await res.json().catch(() => ({}))
  const cookie = (res.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(";")[0])
    .join("; ")
  console.log(`SIGNUP_${role.toUpperCase()}`, res.status)
  return { email, cookie, id: json.user?.id }
}

async function call(method, path, { cookie, body } = {}) {
  const res = await fetch(`${backend}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: frontend,
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

const validProduct = {
  name: "Smoke Pepperoni",
  description: "A temporary smoke-test pizza.",
  image: "https://images.unsplash.com/photo-1513104890138-7c749659a591?q=80&w=800&auto=format&fit=crop",
  price: 13.99,
  oldPrice: 16.99,
  isVeg: false,
  badge: "Bestseller",
  categories: ["bestseller", "spicy"],
}

const vendorA = await signup("vendor")
const vendorB = await signup("vendor")
const customer = await signup("customer")

console.log("ANON_POST", (await call("POST", "/api/products", { body: validProduct })).status)
console.log("CUSTOMER_POST", (await call("POST", "/api/products", { cookie: customer.cookie, body: validProduct })).status)
console.log("BAD_PRICE", (await call("POST", "/api/products", { cookie: vendorA.cookie, body: { ...validProduct, price: -5 } })).status)
console.log("BAD_IMAGE", (await call("POST", "/api/products", { cookie: vendorA.cookie, body: { ...validProduct, image: "not-a-url" } })).status)

const created = await call("POST", "/api/products", {
  cookie: vendorA.cookie,
  body: { ...validProduct, vendorId: "507f1f77bcf86cd799439011", rating: 5 },
})
console.log("VENDOR_CREATE", created.status)
const productId = created.json.data?._id
console.log("CREATED_RATING_IGNORED", created.json.data?.rating === 0)

console.log("OTHER_VENDOR_PATCH", (await call("PATCH", `/api/products/${productId}`, { cookie: vendorB.cookie, body: { name: "Hijacked" } })).status)

const patched = await call("PATCH", `/api/products/${productId}`, {
  cookie: vendorA.cookie,
  body: { name: "Smoke Pepperoni Renamed" },
})
console.log("OWNER_PATCH", patched.status, patched.json.data?.name)

const detail = await call("GET", `/api/products/${productId}`)
console.log("PUBLIC_DETAIL_PENDING_HIDDEN_404", detail.status)
// Owner can still view their pending product.
const ownerDetail = await call("GET", `/api/products/${productId}`, { cookie: vendorA.cookie })
console.log("OWNER_DETAIL", ownerDetail.status, "VENDORID_HIDDEN", !("vendorId" in (ownerDetail.json.data ?? {})))

console.log("OWNER_DELETE", (await call("DELETE", `/api/products/${productId}`, { cookie: vendorA.cookie })).status)
console.log("DETAIL_AFTER_DELETE", (await call("GET", `/api/products/${productId}`)).status)

const uri = `mongodb+srv://${env.DB_USERNAME}:${env.DB_PASSWORD}@cluster0.uhujvlp.mongodb.net/`
const client = new MongoClient(uri)
await client.connect()
const db = client.db("pizzaHub")
const dbProduct = productId ? await db.collection("products").findOne({ _id: productId }) : null
console.log("DB_PRODUCT_DELETED", dbProduct === null)

for (const acct of [vendorA, vendorB, customer]) {
  const user = await db.collection("user").findOne({ email: acct.email })
  if (user) {
    await db.collection("session").deleteMany({ userId: user._id })
    await db.collection("account").deleteMany({ userId: user._id })
    await db.collection("user").deleteOne({ _id: user._id })
  }
}
await db.collection("products").deleteMany({ name: /Smoke/ })
console.log("CLEANUP_DONE")
await client.close()
