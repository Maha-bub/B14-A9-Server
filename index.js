import express from 'express';
import 'dotenv/config';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import { betterAuth } from 'better-auth';
import { mongodbAdapter } from '@better-auth/mongo-adapter';

const app = express();
const PORT = process.env.PORT || 5000;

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
    process.exit(1);
}

const allowedOrigins = [
    'http://localhost:3000',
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

const client = new MongoClient(`mongodb+srv://${process.env.DB_USERNAME}:${process.env.DB_PASSWORD}@cluster0.uhujvlp.mongodb.net/`);

export async function connectToMongoDB() {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
}

let db;
try {
    const connectedClient = await connectToMongoDB();
    db = connectedClient.db('pizzaHub');
} catch (err) {
    console.error('Failed to connect to MongoDB. Server not starting.');
    console.error(err instanceof Error ? err.message : err);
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

async function requireAuth(req, res, next) {
    try {
        const resolved = await resolveSessionUser(req);

        if (!resolved) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized',
            });
        }

        req.user = resolved.user;
        req.session = resolved.session;

        return next();
    } catch (err) {
        return next(err);
    }
}

// Like requireAuth, but anonymous requests continue without a user. Used on
// public reads that may reveal more to the owner or an admin.
async function softAuth(req, res, next) {
    try {
        const resolved = await resolveSessionUser(req);
        if (resolved) {
            req.user = resolved.user;
            req.session = resolved.session;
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

app.get('/api/auth/me', requireAuth, (req, res) => {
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
            createdAt: req.user.createdAt,
            updatedAt: req.user.updatedAt,
        },
    });
});

const productsCollection = db.collection('products');
const ordersCollection = db.collection('orders');
const addressesCollection = db.collection('addresses');
const usersCollection = db.collection('user');
const paymentsCollection = db.collection('payments');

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

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});