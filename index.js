import express from 'express';
import 'dotenv/config';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import Stripe from 'stripe';
import { betterAuth } from 'better-auth';
import { mongodbAdapter } from '@better-auth/mongo-adapter';

const app = express();
const PORT = process.env.PORT || 5000;
// On Vercel the exported app is invoked per-request as a serverless
// function: never call app.listen() or process.exit() there.
const isServerless = process.env.VERCEL === '1';

const requiredEnvVars = [
    'DB_USERNAME',
    'DB_PASSWORD',
    'BETTER_AUTH_SECRET',
];
const missingEnvVars = requiredEnvVars.filter(
    (name) => !process.env[name]?.trim()
);
if (missingEnvVars.length > 0) {
    console.error(
        `Missing required environment variable(s): ${missingEnvVars.join(', ')}`
    );
    if (isServerless) {
        throw new Error(
            `Missing required environment variable(s): ${missingEnvVars.join(', ')}`
        );
    }
    process.exit(1);
}

const allowedOrigins = [
    'http://localhost:3000',
    // Deployed frontend (exact origin; FRONTEND_URL remains the preferred
    // way to configure this per-environment).
    'https://pizzahub-lac.vercel.app',
    process.env.FRONTEND_URL,
].filter(Boolean);

app.use(
    cors({
        origin(origin, callback) {
            if (!origin || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            const error = new Error('Origin not allowed by CORS');
            error.status = 403;
            return callback(error);
        },
        credentials: true,
    })
);
app.use(express.json());

// maxPoolSize kept small: each serverless instance holds its own pool.
// serverSelectionTimeoutMS bounds DB connect waits on serverless cold
// starts; connectToMongoDB retries once (see below) instead of hanging
// until the platform timeout when Atlas discovery is slow.
const client = new MongoClient(`mongodb+srv://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@cluster0.uhujvlp.mongodb.net/`, { maxPoolSize: 10, serverSelectionTimeoutMS: 10000 });

export async function connectToMongoDB() {
    // One retry: SRV discovery/TLS on a cold start can exceed a single
    // selection window on slow networks; a second attempt almost always lands.
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
            await client.connect();
            console.log("You successfully connected to MongoDB!");
            return client;
        } catch (err) {
            lastError = err;
            if (attempt === 1) {
                console.error(
                    'MongoDB connect attempt 1 failed, retrying:',
                    err instanceof Error ? err.message : err
                );
            }
        }
    }
    throw lastError;
}

let db;
try {
    const connectedClient = await connectToMongoDB();
    db = connectedClient.db('pizzaHub');
} catch (err) {
    console.error('Failed to connect to MongoDB. Server not starting.');
    console.error(err instanceof Error ? err.message : err);
    if (isServerless) {
        throw err;
    }
    process.exit(1);
}

// Shares the frontend better-auth database + secret so sessions issued by
// the Next.js frontend can be verified here. Do not add auth endpoints here
// without coordinating with the frontend (see AGENTS.md).
const auth = betterAuth({
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: `http://localhost:${PORT}`,
    database: mongodbAdapter(db, { client }),
    user: {
        additionalFields: {
            role: {
                type: ['customer', 'vendor', 'admin'],
                input: false,
                defaultValue: 'customer',
            },
            requestedRole: {
                type: ['customer', 'vendor', 'admin'],
                required: true,
                input: true,
                defaultValue: 'customer',
            },
        },
    },
});

// ---------------------------------------------------------------------------
// JWT access tokens
//
// Authenticated users obtain a short-lived JWT from POST /api/auth/token
// (which itself requires a valid Better Auth session or JWT). The token is
// returned in the body (for Authorization: Bearer API clients) and set as an
// httpOnly cookie for the browser. Verification resolves the user — and
// crucially their ROLE — from MongoDB on every request. Token claims are
// never trusted for authorization, and no client-sent user id/role is ever
// accepted. Expired/tampered tokens are rejected.
// ---------------------------------------------------------------------------

const JWT_COOKIE_NAME = 'ph-access-token';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN?.trim() || '1h';

function getJwtSecret() {
    const secret = process.env.JWT_SECRET?.trim();
    return secret ? secret : null;
}

function jwtExpiresInSeconds() {
    const match = /^(\d+)([smhd])$/.exec(JWT_EXPIRES_IN);
    if (!match) return 3600;
    const multipliers = { s: 1, m: 60, h: 3600, d: 86400 };
    return Number(match[1]) * multipliers[match[2]];
}

function signAccessToken(user) {
    return jwt.sign(
        { email: user.email, name: user.name },
        getJwtSecret(),
        {
            subject: String(user.id),
            expiresIn: JWT_EXPIRES_IN,
            algorithm: 'HS256',
        }
    );
}

function verifyAccessToken(token) {
    const secret = getJwtSecret();
    if (!secret || !token) return null;
    try {
        return jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch {
        return null;
    }
}

function getCookieValue(req, name) {
    const raw = req.headers.cookie;
    if (!raw) return null;
    for (const part of raw.split(';')) {
        const trimmed = part.trim();
        if (trimmed.startsWith(`${name}=`)) {
            return trimmed.slice(name.length + 1);
        }
    }
    return null;
}

async function resolveJwtUser(token) {
    const payload = verifyAccessToken(token);
    if (!payload?.sub || !ObjectId.isValid(payload.sub)) {
        return null;
    }
    const doc = await usersCollection.findOne(
        { _id: new ObjectId(payload.sub) },
        {
            projection: {
                name: 1,
                email: 1,
                image: 1,
                emailVerified: 1,
                role: 1,
                createdAt: 1,
                updatedAt: 1,
            },
        }
    );
    if (!doc) return null;
    return {
        id: String(doc._id),
        name: doc.name,
        email: doc.email,
        image: doc.image ?? null,
        emailVerified: doc.emailVerified,
        role: doc.role ?? 'customer',
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
    };
}

async function resolveSessionUser(req) {
    const headers = new Headers();
    if (req.headers.cookie) {
        headers.set('cookie', req.headers.cookie);
    }
    if (req.headers.authorization) {
        headers.set('authorization', req.headers.authorization);
    }

    const session = await auth.api.getSession({ headers });
    if (!session?.user) {
        return null;
    }

    return {
        user: {
            id: session.user.id,
            name: session.user.name,
            email: session.user.email,
            image: session.user.image ?? null,
            emailVerified: session.user.emailVerified,
            role: session.user.role ?? 'customer',
            createdAt: session.user.createdAt,
            updatedAt: session.user.updatedAt,
        },
        session: session.session,
    };
}

// Resolves the request user from (in order): Bearer JWT, JWT httpOnly
// cookie, then the Better Auth session cookie. An explicitly presented but
// invalid/expired Bearer token is rejected outright; an expired JWT cookie
// falls through to the session so browsers keep working and can refresh.
async function resolveRequestUser(req) {
    const authorization = req.headers.authorization;
    if (
        typeof authorization === 'string' &&
        authorization.toLowerCase().startsWith('bearer ')
    ) {
        const user = await resolveJwtUser(authorization.slice(7).trim());
        return user
            ? { user, session: null, authMethod: 'jwt-bearer' }
            : { invalidBearer: true };
    }

    const cookieToken = getCookieValue(req, JWT_COOKIE_NAME);
    if (cookieToken) {
        const user = await resolveJwtUser(cookieToken);
        if (user) {
            return { user, session: null, authMethod: 'jwt-cookie' };
        }
    }

    const resolved = await resolveSessionUser(req);
    return resolved
        ? {
              user: resolved.user,
              session: resolved.session,
              authMethod: 'better-auth-session',
          }
        : null;
}

async function requireAuth(req, res, next) {
    try {
        const resolved = await resolveRequestUser(req);

        if (resolved?.invalidBearer) {
            return res.status(401).json({
                success: false,
                message: 'Invalid or expired token',
            });
        }
        if (!resolved?.user) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized',
            });
        }

        req.user = resolved.user;
        req.session = resolved.session ?? null;
        req.authMethod = resolved.authMethod;

        return next();
    } catch (err) {
        return next(err);
    }
}

// Like requireAuth, but anonymous requests continue without a user. Used on
// public reads that may reveal more to the owner or an admin.
async function softAuth(req, res, next) {
    try {
        const resolved = await resolveRequestUser(req);
        if (resolved?.user) {
            req.user = resolved.user;
            req.session = resolved.session ?? null;
            req.authMethod = resolved.authMethod;
        }
        return next();
    } catch (err) {
        return next(err);
    }
}

function requireRole(...roles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized',
            });
        }
        if (!roles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Forbidden',
            });
        }
        return next();
    };
}

app.get('/', (req, res) => {
    res.send('Hello World!');
});

app.get('/api/auth/me', requireAuth, async (req, res, next) => {
    try {
        let isPremium = false;
        let premiumSince = null;
        if (ObjectId.isValid(req.user.id)) {
            const doc = await usersCollection.findOne(
                { _id: new ObjectId(req.user.id) },
                { projection: { isPremium: 1, premiumAt: 1 } }
            );
            isPremium = doc?.isPremium === true;
            premiumSince = doc?.premiumAt ?? null;
        }

        return res.json({
            success: true,
            message: 'Current user retrieved successfully',
            data: {
                id: req.user.id,
                name: req.user.name,
                email: req.user.email,
                image: req.user.image,
                emailVerified: req.user.emailVerified,
                role: req.user.role,
                isPremium,
                premiumSince,
                createdAt: req.user.createdAt,
                updatedAt: req.user.updatedAt,
            },
        });
    } catch (err) {
        return next(err);
    }
});

// Issues a short-lived JWT for the authenticated user. Requires an existing
// valid credential (Better Auth session or JWT). The token is returned for
// Bearer/API clients and also set as an httpOnly cookie for browsers.
app.post('/api/auth/token', requireAuth, (req, res, next) => {
    try {
        if (!getJwtSecret()) {
            return res.status(503).json({
                success: false,
                message: 'Token issuing is not configured',
            });
        }

        const token = signAccessToken(req.user);

        res.cookie(JWT_COOKIE_NAME, token, {
            httpOnly: true,
            sameSite: 'lax',
            path: '/',
            secure: process.env.NODE_ENV === 'production',
            maxAge: jwtExpiresInSeconds() * 1000,
        });

        return res.status(201).json({
            success: true,
            message: 'Access token issued successfully',
            data: { token, tokenType: 'Bearer', expiresIn: JWT_EXPIRES_IN },
        });
    } catch (err) {
        return next(err);
    }
});

// Clears the JWT cookie. Stateless tokens remain valid until expiry if they
// were copied elsewhere; browsers drop their copy here. Always succeeds.
app.post('/api/auth/logout', softAuth, (req, res) => {
    res.clearCookie(JWT_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: process.env.NODE_ENV === 'production',
    });
    return res.json({
        success: true,
        message: 'Signed out successfully',
    });
});

const productsCollection = db.collection('products');
const ordersCollection = db.collection('orders');
const addressesCollection = db.collection('addresses');
const usersCollection = db.collection('user');
const paymentsCollection = db.collection('payments');

// Fire-and-forget: awaiting 9 createIndex calls at module init slows (and
// can time out) every serverless cold start. Indexes already exist in
// production; on a fresh database they are created right after boot.
void (async () => {
    try {
        await productsCollection.createIndex(
            { status: 1, isAvailable: 1, createdAt: -1 }
        );
        await productsCollection.createIndex({ vendorId: 1, createdAt: -1 });
        await productsCollection.createIndex({ categories: 1 });
        await productsCollection.createIndex(
            { vendorId: 1, name: 1 },
            { unique: true }
        );
        await ordersCollection.createIndex({ customerId: 1, createdAt: -1 });
        await ordersCollection.createIndex({ vendorId: 1, createdAt: -1 });
        await ordersCollection.createIndex({ status: 1, createdAt: -1 });
        await addressesCollection.createIndex({ userId: 1, createdAt: 1 });
        await paymentsCollection.createIndex({ stripeSessionId: 1 }, { unique: true });
        await paymentsCollection.createIndex({ userId: 1, createdAt: -1 });
    } catch (err) {
        console.error(
            'Failed to create database indexes:',
            err instanceof Error ? err.message : err
        );
    }
})();

// Only approved, available products are publicly visible. Legacy documents
// without a status (none should exist) are treated as not public.
const PUBLIC_PRODUCT_FILTER = {
    status: 'approved',
    isAvailable: { $ne: false },
};

function parsePagination(req) {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);
    if (
        !Number.isInteger(page) ||
        !Number.isInteger(limit) ||
        page < 1 ||
        limit < 1 ||
        limit > 100
    ) {
        return null;
    }
    return { page, limit };
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isProductPubliclyVisible(product) {
    return (
        product.status === 'approved' && product.isAvailable !== false
    );
}

function canViewProduct(req, product) {
    if (product.status === 'approved') {
        return true;
    }
    if (!req.user) {
        return false;
    }
    return (
        req.user.role === 'admin' ||
        String(product.vendorId) === String(req.user.id)
    );
}

const PRODUCT_SORTS = {
    'price-asc': { price: 1 },
    'price-desc': { price: -1 },
    newest: { createdAt: -1 },
    rating: { rating: -1, reviews: -1 },
};

app.get('/api/products', async (req, res, next) => {
    try {
        const category =
            typeof req.query.category === 'string'
                ? req.query.category.trim()
                : '';
        const search =
            typeof req.query.search === 'string'
                ? req.query.search.trim()
                : '';
        const location =
            typeof req.query.location === 'string'
                ? req.query.location.trim()
                : '';
        const sort =
            typeof req.query.sort === 'string' ? req.query.sort.trim() : '';
        const pagination = parsePagination(req);

        if (!pagination) {
            return res.status(400).json({
                success: false,
                message: 'Invalid pagination parameters',
            });
        }
        const { page, limit } = pagination;

        if (search.length > 80) {
            return res.status(400).json({
                success: false,
                message: 'Invalid search parameters',
            });
        }

        if (location.length > 80) {
            return res.status(400).json({
                success: false,
                message: 'Invalid location parameters',
            });
        }

        let minPrice;
        let maxPrice;
        if (req.query.minPrice !== undefined) {
            minPrice = Number(req.query.minPrice);
            if (!Number.isFinite(minPrice) || minPrice < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid price range parameters',
                });
            }
        }
        if (req.query.maxPrice !== undefined) {
            maxPrice = Number(req.query.maxPrice);
            if (!Number.isFinite(maxPrice) || maxPrice < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid price range parameters',
                });
            }
        }
        if (
            minPrice !== undefined &&
            maxPrice !== undefined &&
            minPrice > maxPrice
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid price range parameters',
            });
        }

        const filter = { ...PUBLIC_PRODUCT_FILTER };
        if (category && category !== 'all') {
            filter.categories = category;
        }
        if (search) {
            filter.name = {
                $regex: escapeRegExp(search),
                $options: 'i',
            };
        }
        if (location) {
            filter.location = {
                $regex: escapeRegExp(location),
                $options: 'i',
            };
        }
        if (minPrice !== undefined || maxPrice !== undefined) {
            filter.price = {};
            if (minPrice !== undefined) filter.price.$gte = minPrice;
            if (maxPrice !== undefined) filter.price.$lte = maxPrice;
        }

        const total = await productsCollection.countDocuments(filter);
        const products = await productsCollection
            .find(filter, { projection: { vendorId: 0 } })
            .sort(PRODUCT_SORTS[sort] ?? { name: 1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();

        return res.json({
            success: true,
            message: 'Products retrieved successfully',
            data: products,
            meta: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        return next(err);
    }
});

// Must be registered before /api/products/:id so "mine" is not parsed as an id.
app.get(
    '/api/products/mine',
    requireAuth,
    requireRole('vendor', 'admin'),
    async (req, res, next) => {
        try {
            const pagination = parsePagination(req);
            if (!pagination) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pagination parameters',
                });
            }
            const { page, limit } = pagination;

            const filter = { vendorId: req.user.id };
            const status =
                typeof req.query.status === 'string'
                    ? req.query.status.trim()
                    : '';
            if (status) {
                if (!['pending', 'approved', 'rejected'].includes(status)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid status parameter',
                    });
                }
                filter.status = status;
            }

            const total = await productsCollection.countDocuments(filter);
            const products = await productsCollection
                .find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray();

            return res.json({
                success: true,
                message: 'Your products retrieved successfully',
                data: products,
                meta: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get('/api/products/:id', softAuth, async (req, res, next) => {
    try {
        if (!ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid product id',
            });
        }

        const product = await productsCollection.findOne({
            _id: new ObjectId(req.params.id),
        });

        // Non-approved products are only visible to their owner or an
        // admin; respond 404 so existence is not leaked publicly.
        if (!product || !canViewProduct(req, product)) {
            return res.status(404).json({
                success: false,
                message: 'Product not found',
            });
        }

        const { vendorId: _hiddenVendorId, ...visible } = product;

        return res.json({
            success: true,
            message: 'Product retrieved successfully',
            data: visible,
        });
    } catch (err) {
        return next(err);
    }
});

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateStringField(value, maxLength) {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function validatePrice(value) {
    return typeof value === 'number' &&
        Number.isFinite(value) &&
        value > 0 &&
        value <= 100000
        ? Math.round(value * 100) / 100
        : null;
}

function validateImageUrl(value) {
    const urlString = validateStringField(value, 2048);
    if (!urlString) {
        return null;
    }
    try {
        const url = new URL(urlString);
        return url.protocol === 'http:' || url.protocol === 'https:'
            ? url.toString()
            : null;
    } catch {
        return null;
    }
}

function validateCategories(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 5) {
        return null;
    }
    const categories = [
        ...new Set(
            value.map((item) =>
                typeof item === 'string' ? item.trim().toLowerCase() : ''
            )
        ),
    ];
    if (categories.some((item) => !/^[a-z0-9][a-z0-9-]*$/.test(item))) {
        return null;
    }
    return categories;
}

function buildProductUpdates(body, { partial = false, existing = null } = {}) {
    if (!isPlainObject(body)) {
        return { error: 'Request body must be a JSON object' };
    }

    const updates = {};

    if ('name' in body || !partial) {
        const name = validateStringField(body.name, 120);
        if (!name) return { error: 'Invalid product name' };
        updates.name = name;
    }

    if ('description' in body || !partial) {
        const description = validateStringField(body.description, 1000);
        if (!description) return { error: 'Invalid product description' };
        updates.description = description;
    }

    if ('image' in body || !partial) {
        const image = validateImageUrl(body.image);
        if (!image) return { error: 'Invalid product image URL' };
        updates.image = image;
    }

    if ('price' in body || !partial) {
        const price = validatePrice(body.price);
        if (price === null) return { error: 'Invalid product price' };
        updates.price = price;
    }

    if ('oldPrice' in body) {
        if (body.oldPrice === null) {
            updates.oldPrice = null;
        } else {
            const oldPrice = validatePrice(body.oldPrice);
            if (oldPrice === null) return { error: 'Invalid old price' };
            updates.oldPrice = oldPrice;
        }
    }

    if ('deliveryTime' in body) {
        const deliveryTime = validateStringField(body.deliveryTime, 30);
        if (!deliveryTime) return { error: 'Invalid delivery time' };
        updates.deliveryTime = deliveryTime;
    }

    if ('isVeg' in body) {
        if (typeof body.isVeg !== 'boolean') {
            return { error: 'Invalid isVeg value' };
        }
        updates.isVeg = body.isVeg;
    }

    if ('isAvailable' in body) {
        if (typeof body.isAvailable !== 'boolean') {
            return { error: 'Invalid isAvailable value' };
        }
        updates.isAvailable = body.isAvailable;
    }

    if ('badge' in body) {
        if (body.badge === null || body.badge === '') {
            updates.badge = null;
        } else {
            const badge = validateStringField(body.badge, 30);
            if (!badge) return { error: 'Invalid badge' };
            updates.badge = badge;
        }
    }

    if ('location' in body) {
        if (body.location === null || body.location === '') {
            updates.location = null;
        } else {
            const location = validateStringField(body.location, 80);
            if (!location) return { error: 'Invalid location' };
            updates.location = location;
        }
    }

    if ('categories' in body || !partial) {
        const categories = validateCategories(body.categories);
        if (!categories) return { error: 'Invalid categories' };
        updates.categories = categories;
    }

    const effectivePrice = updates.price ?? existing?.price;
    const effectiveOldPrice =
        'oldPrice' in updates ? updates.oldPrice : existing?.oldPrice;
    if (
        effectivePrice !== undefined &&
        effectiveOldPrice != null &&
        effectiveOldPrice < effectivePrice
    ) {
        return {
            error: 'Old price must be greater than or equal to price',
        };
    }

    return { updates };
}

app.post(
    '/api/products',
    requireAuth,
    requireRole('vendor', 'admin'),
    async (req, res, next) => {
        try {
            const { error, updates } = buildProductUpdates(req.body ?? {});
            if (error) {
                return res.status(400).json({ success: false, message: error });
            }

            const existing = await productsCollection.findOne({
                name: updates.name,
                vendorId: req.user.id,
            });
            if (existing) {
                return res.status(409).json({
                    success: false,
                    message: 'A product with this name already exists',
                });
            }

            const now = new Date();
            const product = {
                deliveryTime: '25–35 min',
                isVeg: false,
                isAvailable: true,
                location: null,
                badge: null,
                oldPrice: null,
                ...updates,
                rating: 0,
                reviews: 0,
                vendorId: req.user.id,
                vendorName: req.user.name,
                // Vendor-created products need admin approval before they
                // become public; admin-created products are approved.
                status: req.user.role === 'admin' ? 'approved' : 'pending',
                rejectionReason: null,
                createdAt: now,
                updatedAt: now,
            };

            let result;
            try {
                result = await productsCollection.insertOne(product);
            } catch (err) {
                if (err?.code === 11000) {
                    return res.status(409).json({
                        success: false,
                        message: 'A product with this name already exists',
                    });
                }
                throw err;
            }

            return res.status(201).json({
                success: true,
                message: 'Product created successfully',
                data: { ...product, _id: result.insertedId },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.patch(
    '/api/products/:id',
    requireAuth,
    requireRole('vendor', 'admin'),
    async (req, res, next) => {
        try {
            if (!ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid product id',
                });
            }

            const existing = await productsCollection.findOne({
                _id: new ObjectId(req.params.id),
            });
            if (!existing) {
                return res.status(404).json({
                    success: false,
                    message: 'Product not found',
                });
            }

            if (
                req.user.role === 'vendor' &&
                String(existing.vendorId) !== String(req.user.id)
            ) {
                return res.status(403).json({
                    success: false,
                    message: 'Forbidden',
                });
            }

            const { error, updates } = buildProductUpdates(req.body ?? {}, {
                partial: true,
                existing,
            });
            if (error) {
                return res.status(400).json({ success: false, message: error });
            }
            if (Object.keys(updates).length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'No valid fields to update',
                });
            }

            // A vendor editing public-facing fields of an approved (or
            // rejected) product sends it back for approval. Availability-only
            // toggles keep the current approval state.
            const PUBLIC_PRODUCT_FIELDS = [
                'name',
                'description',
                'image',
                'price',
                'oldPrice',
                'deliveryTime',
                'isVeg',
                'badge',
                'categories',
                'location',
            ];
            if (
                req.user.role === 'vendor' &&
                (existing.status === 'approved' ||
                    existing.status === 'rejected') &&
                PUBLIC_PRODUCT_FIELDS.some((field) => field in updates)
            ) {
                updates.status = 'pending';
                updates.rejectionReason = null;
            }

            await productsCollection.updateOne(
                { _id: existing._id },
                { $set: { ...updates, updatedAt: new Date() } }
            );

            const updated = await productsCollection.findOne(
                { _id: existing._id },
                { projection: { vendorId: 0 } }
            );

            return res.json({
                success: true,
                message: 'Product updated successfully',
                data: updated,
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.delete(
    '/api/products/:id',
    requireAuth,
    requireRole('vendor', 'admin'),
    async (req, res, next) => {
        try {
            if (!ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid product id',
                });
            }

            const existing = await productsCollection.findOne({
                _id: new ObjectId(req.params.id),
            });
            if (!existing) {
                return res.status(404).json({
                    success: false,
                    message: 'Product not found',
                });
            }

            if (
                req.user.role === 'vendor' &&
                String(existing.vendorId) !== String(req.user.id)
            ) {
                return res.status(403).json({
                    success: false,
                    message: 'Forbidden',
                });
            }

            await productsCollection.deleteOne({ _id: existing._id });

            return res.json({
                success: true,
                message: 'Product deleted successfully',
                data: { id: req.params.id },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get(
    '/api/admin/products',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            const pagination = parsePagination(req);
            if (!pagination) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pagination parameters',
                });
            }
            const { page, limit } = pagination;

            const filter = {};
            const status =
                typeof req.query.status === 'string'
                    ? req.query.status.trim()
                    : '';
            if (status) {
                if (!['pending', 'approved', 'rejected'].includes(status)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid status parameter',
                    });
                }
                filter.status = status;
            }

            const total = await productsCollection.countDocuments(filter);
            const products = await productsCollection
                .find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray();

            return res.json({
                success: true,
                message: 'Products retrieved successfully',
                data: products,
                meta: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.patch(
    '/api/admin/products/:id/approve',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            if (!ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid product id',
                });
            }

            const result = await productsCollection.updateOne(
                {
                    _id: new ObjectId(req.params.id),
                    status: { $ne: 'approved' },
                },
                {
                    $set: {
                        status: 'approved',
                        rejectionReason: null,
                        updatedAt: new Date(),
                    },
                }
            );

            if (result.matchedCount === 0) {
                const existing = await productsCollection.findOne({
                    _id: new ObjectId(req.params.id),
                });
                if (!existing) {
                    return res.status(404).json({
                        success: false,
                        message: 'Product not found',
                    });
                }
                return res.status(409).json({
                    success: false,
                    message: 'Product is already approved',
                });
            }

            const updated = await productsCollection.findOne({
                _id: new ObjectId(req.params.id),
            });

            return res.json({
                success: true,
                message: 'Product approved successfully',
                data: updated,
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.patch(
    '/api/admin/products/:id/reject',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            if (!ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid product id',
                });
            }

            const reason = validateStringField(req.body?.reason, 300);
            if (!reason) {
                return res.status(400).json({
                    success: false,
                    message: 'A rejection reason is required',
                });
            }

            const result = await productsCollection.updateOne(
                {
                    _id: new ObjectId(req.params.id),
                    status: { $ne: 'rejected' },
                },
                {
                    $set: {
                        status: 'rejected',
                        rejectionReason: reason,
                        updatedAt: new Date(),
                    },
                }
            );

            if (result.matchedCount === 0) {
                const existing = await productsCollection.findOne({
                    _id: new ObjectId(req.params.id),
                });
                if (!existing) {
                    return res.status(404).json({
                        success: false,
                        message: 'Product not found',
                    });
                }
                return res.status(409).json({
                    success: false,
                    message: 'Product is already rejected',
                });
            }

            const updated = await productsCollection.findOne({
                _id: new ObjectId(req.params.id),
            });

            return res.json({
                success: true,
                message: 'Product rejected successfully',
                data: updated,
            });
        } catch (err) {
            return next(err);
        }
    }
);

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

const ORDER_STATUSES = ['pending', 'accepted', 'completed', 'cancelled'];

function roundMoney(value) {
    return Math.round(value * 100) / 100;
}

function orderRelation(req, order) {
    if (req.user.role === 'admin') return 'admin';
    if (
        req.user.role === 'customer' &&
        String(order.customerId) === String(req.user.id)
    ) {
        return 'customer';
    }
    if (
        req.user.role === 'vendor' &&
        String(order.vendorId) === String(req.user.id)
    ) {
        return 'vendor';
    }
    return null;
}

app.post(
    '/api/orders',
    requireAuth,
    requireRole('customer'),
    async (req, res, next) => {
        try {
            const body = req.body ?? {};
            if (!isPlainObject(body)) {
                return res.status(400).json({
                    success: false,
                    message: 'Request body must be a JSON object',
                });
            }

            const deliveryName = validateStringField(body.delivery?.name, 80);
            const deliveryPhone = validateStringField(
                body.delivery?.phone,
                30
            );
            const deliveryAddress = validateStringField(
                body.delivery?.address,
                300
            );
            if (!deliveryName || !deliveryPhone || !deliveryAddress) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid delivery details',
                });
            }

            if (
                !Array.isArray(body.items) ||
                body.items.length < 1 ||
                body.items.length > 20
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid order items',
                });
            }

            // Merge duplicate products, validating ids and quantities.
            const quantities = new Map();
            for (const item of body.items) {
                if (
                    !isPlainObject(item) ||
                    typeof item.productId !== 'string' ||
                    !ObjectId.isValid(item.productId) ||
                    !Number.isInteger(item.quantity) ||
                    item.quantity < 1 ||
                    item.quantity > 20
                ) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid order items',
                    });
                }
                const merged =
                    (quantities.get(item.productId) ?? 0) + item.quantity;
                if (merged > 20) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid order items',
                    });
                }
                quantities.set(item.productId, merged);
            }

            const productIds = [...quantities.keys()].map(
                (id) => new ObjectId(id)
            );
            const products = await productsCollection
                .find({ _id: { $in: productIds } })
                .toArray();
            const byId = new Map(
                products.map((product) => [String(product._id), product])
            );

            // Group items by vendor; each vendor gets their own order.
            const groups = new Map();
            for (const [productId, quantity] of quantities) {
                const product = byId.get(productId);
                if (
                    !product ||
                    !isProductPubliclyVisible(product) ||
                    !product.vendorId
                ) {
                    return res.status(400).json({
                        success: false,
                        message: 'One or more pizzas are unavailable',
                    });
                }
                const vendorId = String(product.vendorId);
                if (!groups.has(vendorId)) {
                    groups.set(vendorId, {
                        vendorId,
                        vendorName: product.vendorName ?? 'PizzaHub seller',
                        items: [],
                    });
                }
                const lineTotal = roundMoney(product.price * quantity);
                groups.get(vendorId).items.push({
                    productId,
                    name: product.name,
                    image: product.image,
                    price: product.price,
                    quantity,
                    lineTotal,
                });
            }

            const now = new Date();
            const checkoutId = new ObjectId().toHexString();
            const orders = [...groups.values()].map((group) => ({
                checkoutId,
                customerId: req.user.id,
                customerName: req.user.name,
                customerEmail: req.user.email,
                vendorId: group.vendorId,
                vendorName: group.vendorName,
                items: group.items,
                total: roundMoney(
                    group.items.reduce((sum, item) => sum + item.lineTotal, 0)
                ),
                status: 'pending',
                paymentMethod: 'cash-on-delivery',
                delivery: {
                    name: deliveryName,
                    phone: deliveryPhone,
                    address: deliveryAddress,
                },
                createdAt: now,
                updatedAt: now,
            }));

            await ordersCollection.insertMany(orders);

            return res.status(201).json({
                success: true,
                message: 'Order placed successfully',
                data: { checkoutId, orders },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get(
    '/api/orders/my-orders',
    requireAuth,
    requireRole('customer'),
    async (req, res, next) => {
        try {
            const pagination = parsePagination(req);
            if (!pagination) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pagination parameters',
                });
            }
            const { page, limit } = pagination;

            const filter = { customerId: req.user.id };
            const status =
                typeof req.query.status === 'string'
                    ? req.query.status.trim()
                    : '';
            if (status) {
                if (!ORDER_STATUSES.includes(status)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid status parameter',
                    });
                }
                filter.status = status;
            }

            const total = await ordersCollection.countDocuments(filter);
            const orders = await ordersCollection
                .find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray();

            return res.json({
                success: true,
                message: 'Your orders retrieved successfully',
                data: orders,
                meta: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get(
    '/api/orders/vendor',
    requireAuth,
    requireRole('vendor'),
    async (req, res, next) => {
        try {
            const pagination = parsePagination(req);
            if (!pagination) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pagination parameters',
                });
            }
            const { page, limit } = pagination;

            const filter = { vendorId: req.user.id };
            const status =
                typeof req.query.status === 'string'
                    ? req.query.status.trim()
                    : '';
            if (status) {
                if (!ORDER_STATUSES.includes(status)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid status parameter',
                    });
                }
                filter.status = status;
            }

            const total = await ordersCollection.countDocuments(filter);
            const orders = await ordersCollection
                .find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray();

            return res.json({
                success: true,
                message: 'Vendor orders retrieved successfully',
                data: orders,
                meta: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get('/api/orders/:id', requireAuth, async (req, res, next) => {
    try {
        if (!ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid order id',
            });
        }

        const order = await ordersCollection.findOne({
            _id: new ObjectId(req.params.id),
        });
        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }
        if (!orderRelation(req, order)) {
            return res.status(403).json({
                success: false,
                message: 'Forbidden',
            });
        }

        return res.json({
            success: true,
            message: 'Order retrieved successfully',
            data: order,
        });
    } catch (err) {
        return next(err);
    }
});

const ORDER_TRANSITIONS = {
    accepted: { roles: ['vendor'], from: ['pending'] },
    completed: { roles: ['vendor', 'admin'], from: ['accepted'] },
    cancelled: { roles: ['vendor', 'customer', 'admin'], from: ['pending', 'accepted'] },
};

app.patch('/api/orders/:id/status', requireAuth, async (req, res, next) => {
    try {
        if (!ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid order id',
            });
        }

        const target = req.body?.status;
        if (typeof target !== 'string' || !(target in ORDER_TRANSITIONS)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid order status',
            });
        }

        const order = await ordersCollection.findOne({
            _id: new ObjectId(req.params.id),
        });
        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        const relation = orderRelation(req, order);
        const transition = ORDER_TRANSITIONS[target];
        if (!relation || !transition.roles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Forbidden',
            });
        }
        // Customers may only cancel orders that are still pending.
        const allowedFrom =
            target === 'cancelled' && req.user.role === 'customer'
                ? ['pending']
                : transition.from;
        if (!allowedFrom.includes(order.status)) {
            return res.status(409).json({
                success: false,
                message: `Order cannot move from ${order.status} to ${target}`,
            });
        }

        const result = await ordersCollection.updateOne(
            { _id: order._id, status: order.status },
            { $set: { status: target, updatedAt: new Date() } }
        );
        if (result.matchedCount === 0) {
            return res.status(409).json({
                success: false,
                message: 'Order status was already changed',
            });
        }

        const updated = await ordersCollection.findOne({ _id: order._id });
        return res.json({
            success: true,
            message: 'Order status updated successfully',
            data: updated,
        });
    } catch (err) {
        return next(err);
    }
});

app.patch('/api/orders/:id/cancel', requireAuth, async (req, res, next) => {
    try {
        if (!ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid order id',
            });
        }

        const order = await ordersCollection.findOne({
            _id: new ObjectId(req.params.id),
        });
        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }
        if (orderRelation(req, order) !== 'customer') {
            return res.status(403).json({
                success: false,
                message: 'Forbidden',
            });
        }
        if (order.status !== 'pending') {
            return res.status(409).json({
                success: false,
                message: 'Only pending orders can be cancelled',
            });
        }

        const result = await ordersCollection.updateOne(
            { _id: order._id, status: 'pending' },
            { $set: { status: 'cancelled', updatedAt: new Date() } }
        );
        if (result.matchedCount === 0) {
            return res.status(409).json({
                success: false,
                message: 'Order status was already changed',
            });
        }

        const updated = await ordersCollection.findOne({ _id: order._id });
        return res.json({
            success: true,
            message: 'Order cancelled successfully',
            data: updated,
        });
    } catch (err) {
        return next(err);
    }
});

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

app.get('/api/users/me/addresses', requireAuth, async (req, res, next) => {
    try {
        const addresses = await addressesCollection
            .find({ userId: req.user.id })
            .sort({ createdAt: 1 })
            .toArray();

        return res.json({
            success: true,
            message: 'Addresses retrieved successfully',
            data: addresses,
        });
    } catch (err) {
        return next(err);
    }
});

app.post('/api/users/me/addresses', requireAuth, async (req, res, next) => {
    try {
        const body = req.body ?? {};
        if (!isPlainObject(body)) {
            return res.status(400).json({
                success: false,
                message: 'Request body must be a JSON object',
            });
        }

        const address = validateStringField(body.address, 300);
        const phone = validateStringField(body.phone, 30);
        if (!address || !phone) {
            return res.status(400).json({
                success: false,
                message: 'Invalid address details',
            });
        }
        const label =
            body.label === undefined
                ? 'Home'
                : validateStringField(body.label, 30);
        if (!label) {
            return res.status(400).json({
                success: false,
                message: 'Invalid address label',
            });
        }

        const now = new Date();
        const doc = {
            userId: req.user.id,
            label,
            address,
            phone,
            createdAt: now,
            updatedAt: now,
        };
        const result = await addressesCollection.insertOne(doc);

        return res.status(201).json({
            success: true,
            message: 'Address added successfully',
            data: { ...doc, _id: result.insertedId },
        });
    } catch (err) {
        return next(err);
    }
});

app.delete(
    '/api/users/me/addresses/:id',
    requireAuth,
    async (req, res, next) => {
        try {
            if (!ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid address id',
                });
            }

            const result = await addressesCollection.deleteOne({
                _id: new ObjectId(req.params.id),
                userId: req.user.id,
            });
            if (result.deletedCount === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Address not found',
                });
            }

            return res.json({
                success: true,
                message: 'Address deleted successfully',
                data: { id: req.params.id },
            });
        } catch (err) {
            return next(err);
        }
    }
);

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

app.get(
    '/api/admin/stats',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            const [
                totalUsers,
                totalCustomers,
                totalVendors,
                totalAdmins,
                totalProducts,
                pendingProducts,
                approvedProducts,
                rejectedProducts,
                totalOrders,
                pendingOrders,
                acceptedOrders,
                completedOrders,
                cancelledOrders,
            ] = await Promise.all([
                usersCollection.countDocuments({}),
                usersCollection.countDocuments({ role: 'customer' }),
                usersCollection.countDocuments({ role: 'vendor' }),
                usersCollection.countDocuments({ role: 'admin' }),
                productsCollection.countDocuments({}),
                productsCollection.countDocuments({ status: 'pending' }),
                productsCollection.countDocuments({ status: 'approved' }),
                productsCollection.countDocuments({ status: 'rejected' }),
                ordersCollection.countDocuments({}),
                ordersCollection.countDocuments({ status: 'pending' }),
                ordersCollection.countDocuments({ status: 'accepted' }),
                ordersCollection.countDocuments({ status: 'completed' }),
                ordersCollection.countDocuments({ status: 'cancelled' }),
            ]);

            return res.json({
                success: true,
                message: 'Platform statistics retrieved successfully',
                data: {
                    users: {
                        total: totalUsers,
                        customers: totalCustomers,
                        vendors: totalVendors,
                        admins: totalAdmins,
                    },
                    products: {
                        total: totalProducts,
                        pending: pendingProducts,
                        approved: approvedProducts,
                        rejected: rejectedProducts,
                    },
                    orders: {
                        total: totalOrders,
                        pending: pendingOrders,
                        accepted: acceptedOrders,
                        completed: completedOrders,
                        cancelled: cancelledOrders,
                    },
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get(
    '/api/admin/users',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            const pagination = parsePagination(req);
            if (!pagination) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pagination parameters',
                });
            }
            const { page, limit } = pagination;

            const filter = {};
            const role =
                typeof req.query.role === 'string' ? req.query.role.trim() : '';
            if (role) {
                if (!['customer', 'vendor', 'admin'].includes(role)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid role parameter',
                    });
                }
                filter.role = role;
            }
            const search =
                typeof req.query.search === 'string'
                    ? req.query.search.trim()
                    : '';
            if (search.length > 80) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid search parameters',
                });
            }
            if (search) {
                const regex = { $regex: escapeRegExp(search), $options: 'i' };
                filter.$or = [{ name: regex }, { email: regex }];
            }

            const projection = {
                name: 1,
                email: 1,
                image: 1,
                role: 1,
                requestedRole: 1,
                emailVerified: 1,
                isPremium: 1,
                createdAt: 1,
                updatedAt: 1,
            };
            const total = await usersCollection.countDocuments(filter);
            const users = await usersCollection
                .find(filter, { projection })
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray();

            return res.json({
                success: true,
                message: 'Users retrieved successfully',
                data: users,
                meta: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.patch(
    '/api/admin/users/:id/role',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            if (!ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid user id',
                });
            }

            const role = req.body?.role;
            if (!['customer', 'vendor', 'admin'].includes(role)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid role',
                });
            }

            if (String(req.params.id) === String(req.user.id)) {
                return res.status(400).json({
                    success: false,
                    message: 'You cannot change your own role',
                });
            }

            const targetId = new ObjectId(req.params.id);
            const target = await usersCollection.findOne({ _id: targetId });
            if (!target) {
                return res.status(404).json({
                    success: false,
                    message: 'User not found',
                });
            }

            if (target.role === 'admin' && role !== 'admin') {
                const adminCount = await usersCollection.countDocuments({
                    role: 'admin',
                });
                if (adminCount <= 1) {
                    return res.status(400).json({
                        success: false,
                        message: 'Cannot demote the only admin account',
                    });
                }
            }

            await usersCollection.updateOne(
                { _id: targetId },
                { $set: { role, updatedAt: new Date() } }
            );

            const updated = await usersCollection.findOne(
                { _id: targetId },
                {
                    projection: {
                        name: 1,
                        email: 1,
                        image: 1,
                        role: 1,
                        requestedRole: 1,
                        emailVerified: 1,
                        isPremium: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                }
            );

            return res.json({
                success: true,
                message: 'User role updated successfully',
                data: updated,
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.get(
    '/api/admin/orders',
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
        try {
            const pagination = parsePagination(req);
            if (!pagination) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pagination parameters',
                });
            }
            const { page, limit } = pagination;

            const filter = {};
            const status =
                typeof req.query.status === 'string'
                    ? req.query.status.trim()
                    : '';
            if (status) {
                if (!ORDER_STATUSES.includes(status)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid status parameter',
                    });
                }
                filter.status = status;
            }
            const search =
                typeof req.query.search === 'string'
                    ? req.query.search.trim()
                    : '';
            if (search.length > 80) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid search parameters',
                });
            }
            if (search) {
                const regex = { $regex: escapeRegExp(search), $options: 'i' };
                filter.$or = [
                    { customerEmail: regex },
                    { customerName: regex },
                    { vendorName: regex },
                ];
            }

            const total = await ordersCollection.countDocuments(filter);
            const orders = await ordersCollection
                .find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray();

            return res.json({
                success: true,
                message: 'Orders retrieved successfully',
                data: orders,
                meta: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (err) {
            return next(err);
        }
    }
);

// ---------------------------------------------------------------------------
// Image upload (ImgBB)
// ---------------------------------------------------------------------------

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
]);

const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES },
    fileFilter(req, file, callback) {
        if (ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
            return callback(null, true);
        }
        const error = new Error('Only JPEG, PNG, WebP or GIF images are allowed');
        error.status = 400;
        return callback(error);
    },
});

app.post(
    '/api/uploads/image',
    requireAuth,
    (req, res, next) => {
        imageUpload.single('image')(req, res, (err) => {
            if (!err) return next();
            if (err instanceof multer.MulterError) {
                const message =
                    err.code === 'LIMIT_FILE_SIZE'
                        ? 'Image must be 5MB or smaller'
                        : 'Invalid image upload';
                return res.status(400).json({ success: false, message });
            }
            return next(err);
        });
    },
    async (req, res, next) => {
        try {
            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'An image file is required',
                });
            }

            const apiKey = process.env.IMGBB_API_KEY;
            if (!apiKey?.trim()) {
                return res.status(503).json({
                    success: false,
                    message: 'Image upload is not configured',
                });
            }

            const formData = new FormData();
            formData.append(
                'image',
                new Blob([req.file.buffer], { type: req.file.mimetype }),
                req.file.originalname || 'image'
            );

            let upstream;
            try {
                upstream = await fetch(
                    `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`,
                    { method: 'POST', body: formData }
                );
            } catch (err) {
                console.error(
                    'ImgBB upload request failed:',
                    err instanceof Error ? err.message : err
                );
                return res.status(502).json({
                    success: false,
                    message: 'Image upload failed',
                });
            }

            const payload = await upstream.json().catch(() => null);
            const url = payload?.data?.url;
            if (!upstream.ok || !url) {
                console.error('ImgBB upload rejected:', upstream.status);
                return res.status(502).json({
                    success: false,
                    message: 'Image upload failed',
                });
            }

            return res.status(201).json({
                success: true,
                message: 'Image uploaded successfully',
                data: { url },
            });
        } catch (err) {
            return next(err);
        }
    }
);

// ---------------------------------------------------------------------------
// Vendor Premium (Stripe Checkout, one-time payment)
// ---------------------------------------------------------------------------

let stripeClient = null;
function getStripe() {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey?.trim()) {
        return null;
    }
    if (!stripeClient) {
        stripeClient = new Stripe(secretKey);
    }
    return stripeClient;
}

function premiumNotConfigured(res) {
    return res.status(503).json({
        success: false,
        message: 'Premium payments are not configured',
    });
}

async function findUserPremium(userId) {
    if (!ObjectId.isValid(userId)) {
        return false;
    }
    const doc = await usersCollection.findOne(
        { _id: new ObjectId(userId) },
        { projection: { isPremium: 1 } }
    );
    return doc?.isPremium === true;
}

app.post(
    '/api/payments/create-checkout-session',
    requireAuth,
    requireRole('vendor'),
    async (req, res, next) => {
        try {
            const stripe = getStripe();
            const priceId = process.env.STRIPE_PRICE_ID?.trim();
            if (!stripe || !priceId) {
                return premiumNotConfigured(res);
            }

            if (await findUserPremium(req.user.id)) {
                return res.status(409).json({
                    success: false,
                    message: 'Vendor Premium is already active',
                });
            }

            const frontendUrl = (
                process.env.FRONTEND_URL || 'http://localhost:3000'
            ).replace(/\/$/, '');

            const session = await stripe.checkout.sessions.create({
                mode: 'payment',
                customer_email: req.user.email,
                line_items: [{ price: priceId, quantity: 1 }],
                metadata: { userId: req.user.id, email: req.user.email },
                success_url: `${frontendUrl}/dashboard/vendor/premium/success?session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${frontendUrl}/dashboard/vendor/premium/cancel`,
            });

            return res.status(201).json({
                success: true,
                message: 'Checkout session created successfully',
                data: { url: session.url, sessionId: session.id },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.post(
    '/api/payments/verify-session',
    requireAuth,
    requireRole('vendor'),
    async (req, res, next) => {
        try {
            const stripe = getStripe();
            const priceId = process.env.STRIPE_PRICE_ID?.trim();
            if (!stripe || !priceId) {
                return premiumNotConfigured(res);
            }

            const sessionId =
                typeof req.body?.sessionId === 'string'
                    ? req.body.sessionId.trim()
                    : '';
            if (!sessionId || sessionId.length > 200) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid checkout session',
                });
            }

            let session;
            try {
                session = await stripe.checkout.sessions.retrieve(sessionId);
            } catch (err) {
                if (err?.type === 'StripeInvalidRequestError') {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid checkout session',
                    });
                }
                throw err;
            }

            const lineItems = await stripe.checkout.sessions.listLineItems(
                sessionId
            );
            const items = lineItems?.data ?? [];
            const lineItem = items[0];

            const verified =
                session.metadata?.userId === req.user.id &&
                session.mode === 'payment' &&
                session.payment_status === 'paid' &&
                items.length === 1 &&
                lineItem.quantity === 1 &&
                lineItem.price?.id === priceId &&
                session.currency === lineItem.currency &&
                session.amount_total === lineItem.amount_total;

            if (!verified) {
                return res.status(400).json({
                    success: false,
                    message: 'Payment verification failed',
                });
            }

            // Idempotent: a processed session never grants benefits twice.
            const existingPayment = await paymentsCollection.findOne({
                stripeSessionId: sessionId,
            });
            if (existingPayment) {
                return res.json({
                    success: true,
                    message: 'Premium already activated',
                    data: { isPremium: true },
                });
            }

            const now = new Date();
            try {
                await paymentsCollection.insertOne({
                    userId: req.user.id,
                    email: req.user.email,
                    stripeSessionId: sessionId,
                    stripePaymentIntentId:
                        typeof session.payment_intent === 'string'
                            ? session.payment_intent
                            : null,
                    amountTotal: session.amount_total,
                    currency: session.currency,
                    priceId,
                    status: 'paid',
                    createdAt: now,
                });
            } catch (err) {
                if (err?.code === 11000) {
                    return res.json({
                        success: true,
                        message: 'Premium already activated',
                        data: { isPremium: true },
                    });
                }
                throw err;
            }

            if (ObjectId.isValid(req.user.id)) {
                await usersCollection.updateOne(
                    { _id: new ObjectId(req.user.id) },
                    {
                        $set: {
                            isPremium: true,
                            premiumAt: now,
                            updatedAt: now,
                        },
                    }
                );
            }

            return res.json({
                success: true,
                message: 'Vendor Premium activated successfully',
                data: { isPremium: true },
            });
        } catch (err) {
            return next(err);
        }
    }
);

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: `Route not found: ${req.method} ${req.originalUrl}`,
    });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    const status = err?.status || err?.statusCode || 500;
    if (status >= 500) {
        console.error(err);
    }
    const isParseError =
        err?.type === 'entity.parse.failed' || err instanceof SyntaxError;
    res.status(status).json({
        success: false,
        message: isParseError
            ? 'Malformed JSON in request body'
            : status >= 500
              ? 'Internal server error'
              : err?.message || 'Request failed',
    });
});

// Local/traditional hosting only. On Vercel the exported app below is the
// request handler; listening on a port would break the serverless model.
if (!isServerless) {
    app.listen(PORT, () => {
        console.log(`Server is running on port ${PORT}`);
    });
}


export default app;