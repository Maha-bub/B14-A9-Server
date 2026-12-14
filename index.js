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

async function requireAuth(req, res, next) {
    try {
        const headers = new Headers();
        if (req.headers.cookie) {
            headers.set('cookie', req.headers.cookie);
        }
        if (req.headers.authorization) {
            headers.set('authorization', req.headers.authorization);
        }

        const session = await auth.api.getSession({ headers });

        if (!session?.user) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized',
            });
        }

        req.user = {
            id: session.user.id,
            name: session.user.name,
            email: session.user.email,
            image: session.user.image ?? null,
            emailVerified: session.user.emailVerified,
            role: session.user.role ?? 'customer',
            createdAt: session.user.createdAt,
            updatedAt: session.user.updatedAt,
        };
        req.session = session.session;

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

app.get('/api/products', async (req, res, next) => {
    try {
        const category =
            typeof req.query.category === 'string'
                ? req.query.category.trim()
                : '';
        const page = Number(req.query.page ?? 1);
        const limit = Number(req.query.limit ?? 20);

        if (
            !Number.isInteger(page) ||
            !Number.isInteger(limit) ||
            page < 1 ||
            limit < 1 ||
            limit > 100
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid pagination parameters',
            });
        }

        const filter =
            category && category !== 'all' ? { categories: category } : {};
        const total = await productsCollection.countDocuments(filter);
        const products = await productsCollection
            .find(filter)
            .sort({ name: 1 })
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

app.get('/api/products/:id', async (req, res, next) => {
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

        if (!product) {
            return res.status(404).json({
                success: false,
                message: 'Product not found',
            });
        }

        return res.json({
            success: true,
            message: 'Product retrieved successfully',
            data: product,
        });
    } catch (err) {
        return next(err);
    }
});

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