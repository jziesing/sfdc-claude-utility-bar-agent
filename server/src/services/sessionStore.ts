import Anthropic from '@anthropic-ai/sdk';

interface Session {
    messages: Anthropic.MessageParam[];
    lastActivity: number;
}

const store = new Map<string, Session>();
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_HISTORY_TURNS = 20;          // trim to keep token usage bounded

export function getHistory(threadId: string): Anthropic.MessageParam[] {
    const session = store.get(threadId);
    if (!session) return [];
    session.lastActivity = Date.now();
    return session.messages;
}

export function saveHistory(threadId: string, messages: Anthropic.MessageParam[]): void {
    store.set(threadId, {
        messages: messages.slice(-MAX_HISTORY_TURNS),
        lastActivity: Date.now(),
    });
}

// Prune stale sessions every 5 minutes
setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, session] of store.entries()) {
        if (session.lastActivity < cutoff) store.delete(id);
    }
}, 5 * 60 * 1000);
