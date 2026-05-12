import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import Anthropic from '@anthropic-ai/sdk';
import { invokeModel, getProvider, getCurrentModel } from '../services/modelClient';
import { getHistory, saveHistory } from '../services/sessionStore';
import { toolDefinitions, executeTool } from '../services/tools';
import { buildSystemPrompt, SFContext } from '../prompts/system';
import {
    resolveCapability,
    isToolAllowed,
    isObjectReadable,
    isObjectWritable,
    extractObjectFromSOQL,
    type Capability,
} from '../services/capabilities';

const router = Router();

const MAX_TOOL_ITERATIONS = 5;

router.post('/', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const providerAtStart = getProvider();
    const modelAtStart = getCurrentModel();

    try {
        const { message, context = {}, threadId: incomingThreadId } = req.body as {
            message: string;
            context: SFContext;
            threadId?: string;
        };

        if (!message?.trim()) {
            return res.status(400).json({ error: 'message is required' });
        }

        // Resolve capability — Layer 2: filter tools before Claude sees them
        console.log('[chat] identity:', {
            user: context.userName,
            profile: context.profileName,
            role: (context as SFContext & { roleName?: string }).roleName,
            permSets: context.permissionSets,
        });
        const capability = resolveCapability(context.profileName, context.permissionSets);
        const allowedTools = capability.tools.includes('*')
            ? toolDefinitions
            : toolDefinitions.filter(t => capability.tools.includes(t.name));

        const system = buildSystemPrompt(context) + '\n\n' + capability.skillPrompt;
        const threadId = incomingThreadId ?? uuidv4();
        const history = getHistory(threadId);

        let messages: Anthropic.MessageParam[] = [
            ...history,
            { role: 'user', content: message.trim() },
        ];

        let finalText = '';

        for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
            const response = await invokeModel({ messages, system, tools: allowedTools });

            const toolUseBlocks = response.content.filter(
                (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use'
            );

            if (response.stop_reason === 'end_turn' || toolUseBlocks.length === 0) {
                finalText = response.content
                    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
                    .map(b => b.text)
                    .join('');
                messages = [...messages, { role: 'assistant', content: response.content }];
                break;
            }

            // Layer 3: server-side enforcement on every tool call
            const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
                toolUseBlocks.map(async (block) => ({
                    type: 'tool_result' as const,
                    tool_use_id: block.id,
                    content: await safeExecuteTool(block.name, block.input as Record<string, unknown>, capability),
                }))
            );

            messages = [
                ...messages,
                { role: 'assistant', content: response.content },
                { role: 'user', content: toolResults },
            ];
        }

        saveHistory(threadId, messages);

        return res.json({
            reply: finalText,
            threadId,
            meta: {
                provider: providerAtStart,
                model: modelAtStart,
                latencyMs: Date.now() - startedAt,
                capability: capability.key,
                role: capability.role,
            },
        });

    } catch (err: unknown) {
        const detail = describeError(err);
        console.error(`[chat] ${providerAtStart} error:`, err);
        return res.status(detail.status).json({
            error: detail.message,
            meta: {
                provider: providerAtStart,
                model: modelAtStart,
                latencyMs: Date.now() - startedAt,
            },
        });
    }
});

/**
 * Wraps the raw tool execution with capability checks.
 * Even though Layer 2 stops Claude from seeing forbidden tools, this
 * catches anything that slips through (e.g. capability changes mid-loop).
 */
async function safeExecuteTool(
    name: string,
    input: Record<string, unknown>,
    cap: Capability,
): Promise<string> {
    if (!isToolAllowed(cap, name)) {
        return JSON.stringify({
            error: `Tool "${name}" not permitted for role "${cap.role}".`,
        });
    }

    if (name === 'query_salesforce') {
        const target = extractObjectFromSOQL((input.soql ?? '') as string);
        if (target && !isObjectReadable(cap, target)) {
            return JSON.stringify({
                error: `Read access to ${target} not permitted for role "${cap.role}".`,
            });
        }
    }

    if (name === 'get_record_details') {
        const target = input.objectApiName as string | undefined;
        if (target && !isObjectReadable(cap, target)) {
            return JSON.stringify({
                error: `Read access to ${target} not permitted for role "${cap.role}".`,
            });
        }
    }

    if (name === 'update_record' || name === 'create_record') {
        const target = input.objectApiName as string | undefined;
        if (target && !isObjectWritable(cap, target)) {
            return JSON.stringify({
                error: `Modify access to ${target} not permitted for role "${cap.role}".`,
            });
        }
    }

    return executeTool(name, input);
}

function describeError(err: unknown): { status: number; message: string } {
    if (err instanceof Error) {
        const e = err as Error & {
            status?: number;
            $metadata?: { httpStatusCode?: number };
            name?: string;
        };
        const status = e.status ?? e.$metadata?.httpStatusCode ?? 500;

        if (e.name === 'AccessDeniedException') {
            return { status: 403, message: 'Bedrock access denied — check IAM permissions and model access.' };
        }
        if (e.name === 'ThrottlingException') {
            return { status: 429, message: 'Bedrock is throttling requests. Try again in a moment.' };
        }
        if (e.name === 'ValidationException') {
            return { status: 400, message: `Bedrock validation error: ${e.message}` };
        }
        if (e.name === 'ResourceNotFoundException') {
            return { status: 404, message: 'Model not found in this region. Check BEDROCK_MODEL_ID and AWS_REGION.' };
        }

        if (status === 401) return { status, message: 'Anthropic API key is invalid or missing.' };
        if (status === 429) return { status, message: 'Anthropic rate limit hit. Try again in a moment.' };
        if (status === 529) return { status, message: 'Anthropic API is overloaded. Try again in a moment.' };

        return { status, message: e.message || 'Unknown error from model provider.' };
    }
    return { status: 500, message: 'Unknown error.' };
}

export default router;
