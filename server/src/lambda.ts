/**
 * AWS Lambda entry point — wraps the same Express app used in local dev.
 *
 * Deploy target: Lambda + Function URL (no API Gateway needed).
 * The execution role grants bedrock:InvokeModel — no AWS credentials in env.
 *
 * Local dev still uses src/index.ts via `npm run dev`. This file is only
 * imported in the deployed bundle.
 */
import express from 'express';
import cors from 'cors';
import serverlessExpress from '@vendia/serverless-express';
import chatRouter from './routes/chat';
import providerRouter from './routes/provider';

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/api/chat', chatRouter);
app.use('/api/provider', providerRouter);

// Single shared handler — Lambda will reuse this across warm invocations
export const handler = serverlessExpress({ app });
