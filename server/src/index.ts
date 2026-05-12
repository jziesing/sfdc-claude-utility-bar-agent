import dotenv from 'dotenv';
dotenv.config({ override: true });
import express from 'express';
import cors from 'cors';
import chatRouter from './routes/chat';
import providerRouter from './routes/provider';

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/api/chat', chatRouter);
app.use('/api/provider', providerRouter);

app.listen(PORT, () => {
    console.log(`Claude SF Agent server running on http://localhost:${PORT}`);
    console.log(`Expose via ngrok: npx ngrok http ${PORT}`);
});
