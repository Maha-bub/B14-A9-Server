// Creates (or promotes) the PizzaHub admin account directly in MongoDB.
// Public registration can never create admins, so this is the supported
// bootstrap/recovery path.
//
// Usage (PowerShell):
//   $env:ADMIN_EMAIL = "admin@pizzahub.local"
//   $env:ADMIN_PASSWORD = "<choose-a-strong-password>"
//   $env:ADMIN_NAME = "PizzaHub Admin"   # optional, default "Administrator"
//   node scripts/create-admin.mjs
//
// If the email already exists, its role is set to admin and its password is
// reset to ADMIN_PASSWORD. Run from the B14-A9-Server directory so the
// backend .env (DB_USERNAME / DB_PASSWORD) is picked up.
import { MongoClient, ObjectId } from "mongodb";
import { hashPassword } from "better-auth/crypto";
import "dotenv/config";

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? "";
const name = process.env.ADMIN_NAME?.trim() || "Administrator";

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error("ADMIN_EMAIL is required and must be a valid email address.");
    process.exit(1);
}
if (password.length < 8) {
    console.error("ADMIN_PASSWORD is required and must be at least 8 characters.");
    process.exit(1);
}
if (!process.env.DB_USERNAME?.trim() || !process.env.DB_PASSWORD?.trim()) {
    console.error("Missing DB_USERNAME / DB_PASSWORD in .env");
    process.exit(1);
}

const uri = `mongodb+srv://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@cluster0.uhujvlp.mongodb.net/`;
const client = new MongoClient(uri);

try {
    await client.connect();
    const db = client.db("pizzaHub");
    const users = db.collection("user");
    const accounts = db.collection("account");
    const now = new Date();
    const hashed = await hashPassword(password);

    const existing = await users.findOne({ email });
    let userId;

    if (existing) {
        userId = existing._id;
        await users.updateOne(
            { _id: existing._id },
            { $set: { role: "admin", updatedAt: now } }
        );
        const account = await accounts.findOne({
            userId: existing._id,
            providerId: "credential",
        });
        if (account) {
            await accounts.updateOne(
                { _id: account._id },
                { $set: { password: hashed, updatedAt: now } }
            );
        } else {
            await accounts.insertOne({
                userId: existing._id,
                accountId: String(existing._id),
                providerId: "credential",
                password: hashed,
                createdAt: now,
                updatedAt: now,
            });
        }
        console.log(`Updated existing account ${email} to admin (role=admin).`);
    } else {
        userId = new ObjectId();
        await users.insertOne({
            _id: userId,
            name,
            email,
            emailVerified: false,
            image: null,
            role: "admin",
            requestedRole: "admin",
            createdAt: now,
            updatedAt: now,
        });
        await accounts.insertOne({
            userId,
            accountId: String(userId),
            providerId: "credential",
            password: hashed,
            createdAt: now,
            updatedAt: now,
        });
        console.log(`Created admin account ${email} (role=admin).`);
    }

    console.log(`Sign in at the frontend with ${email} and the password you provided.`);
} finally {
    await client.close();
}
