import { Router, Request, Response } from 'express';
import { getProvider, setProvider, getCurrentModel, type Provider } from '../services/modelClient';

const router = Router();

router.get('/', (_req: Request, res: Response) => {
    return res.json({
        provider: getProvider(),
        model: getCurrentModel(),
        available: ['anthropic', 'bedrock'] satisfies Provider[],
    });
});

router.post('/', (req: Request, res: Response) => {
    const next = req.body?.provider;
    if (next !== 'anthropic' && next !== 'bedrock') {
        return res.status(400).json({ error: 'provider must be "anthropic" or "bedrock"' });
    }
    setProvider(next);
    return res.json({
        provider: getProvider(),
        model: getCurrentModel(),
    });
});

export default router;
