import express from 'express';
import 'dotenv/config';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';

const app = express();
const PORT = process.env.PORT || 5000;

const requiredEnvVars = ['DB_USERNAME', 'DB_PASSWORD'];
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

app.get('/', (req, res) => {
    res.send('Hello World!');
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