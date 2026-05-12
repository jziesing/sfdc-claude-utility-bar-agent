/**
 * Provider-agnostic model client.
 *
 * Switches between Anthropic API and Amazon Bedrock based on MODEL_PROVIDER env var.
 * Returns Anthropic-shaped responses either way so chat.ts never has to know.
 */
import Anthropic from '@anthropic-ai/sdk';
import {
    BedrockRuntimeClient,
    ConverseCommand,
    type ContentBlock as BedrockContentBlock,
    type Message as BedrockMessage,
    type Tool as BedrockTool,
} from '@aws-sdk/client-bedrock-runtime';

interface InvokeParams {
    messages: Anthropic.MessageParam[];
    system: string;
    tools: Anthropic.Tool[];
}

export type Provider = 'anthropic' | 'bedrock';

// null until first access — lets us read process.env after dotenv has run
let currentProvider: Provider | null = null;

export function getProvider(): Provider {
    if (currentProvider === null) {
        currentProvider = (process.env.MODEL_PROVIDER ?? 'anthropic').toLowerCase() === 'bedrock'
            ? 'bedrock'
            : 'anthropic';
    }
    return currentProvider;
}

export function setProvider(p: Provider): void {
    currentProvider = p;
}

export function getCurrentModel(): string {
    return getProvider() === 'bedrock'
        ? (process.env.BEDROCK_MODEL_ID ?? 'us.anthropic.claude-sonnet-4-6')
        : (process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-6');
}

export async function invokeModel(params: InvokeParams): Promise<Anthropic.Message> {
    return getProvider() === 'bedrock' ? invokeBedrock(params) : invokeAnthropic(params);
}

// ─────────────────────────────────────────────────────────────
// Anthropic API (POC default)
// ─────────────────────────────────────────────────────────────

let anthropicClient: Anthropic | null = null;
function getAnthropic(): Anthropic {
    if (!anthropicClient) {
        anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    }
    return anthropicClient;
}

async function invokeAnthropic(params: InvokeParams): Promise<Anthropic.Message> {
    return getAnthropic().messages.create({
        model: process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-6',
        max_tokens: 2048,
        system: params.system,
        messages: params.messages,
        tools: params.tools,
    });
}

// ─────────────────────────────────────────────────────────────
// Amazon Bedrock (production target)
// ─────────────────────────────────────────────────────────────

let bedrockClient: BedrockRuntimeClient | null = null;
function getBedrock(): BedrockRuntimeClient {
    if (!bedrockClient) {
        bedrockClient = new BedrockRuntimeClient({
            region: process.env.AWS_REGION ?? 'us-east-1',
        });
    }
    return bedrockClient;
}

async function invokeBedrock(params: InvokeParams): Promise<Anthropic.Message> {
    const command = new ConverseCommand({
        modelId: process.env.BEDROCK_MODEL_ID ?? 'us.anthropic.claude-sonnet-4-6',
        system: [{ text: params.system }],
        messages: params.messages.map(toBedrockMessage),
        toolConfig: { tools: params.tools.map(toBedrockTool) },
        inferenceConfig: { maxTokens: 2048 },
    });

    const response = await getBedrock().send(command);
    return fromBedrockResponse(response);
}

function toBedrockTool(tool: Anthropic.Tool): BedrockTool {
    return {
        toolSpec: {
            name: tool.name,
            description: tool.description,
            // SDK expects DocumentType (a recursive JSON value); our schema is JSON-safe.
            inputSchema: { json: tool.input_schema as unknown as never },
        },
    };
}

function toBedrockMessage(msg: Anthropic.MessageParam): BedrockMessage {
    const content: BedrockContentBlock[] = [];

    if (typeof msg.content === 'string') {
        content.push({ text: msg.content });
    } else {
        for (const block of msg.content) {
            if (block.type === 'text') {
                content.push({ text: block.text });
            } else if (block.type === 'tool_use') {
                content.push({
                    toolUse: {
                        toolUseId: block.id,
                        name: block.name,
                        input: block.input as unknown as never,
                    },
                });
            } else if (block.type === 'tool_result') {
                const resultText =
                    typeof block.content === 'string'
                        ? block.content
                        : JSON.stringify(block.content);
                content.push({
                    toolResult: {
                        toolUseId: block.tool_use_id,
                        content: [{ text: resultText }],
                        status: block.is_error ? 'error' : 'success',
                    },
                });
            }
        }
    }

    return { role: msg.role, content };
}

function fromBedrockResponse(response: {
    output?: { message?: BedrockMessage };
    stopReason?: string;
    usage?: { inputTokens?: number; outputTokens?: number };
}): Anthropic.Message {
    const blocks: Anthropic.ContentBlock[] = [];

    for (const block of response.output?.message?.content ?? []) {
        if ('text' in block && block.text !== undefined) {
            blocks.push({ type: 'text', text: block.text, citations: null } as Anthropic.TextBlock);
        } else if ('toolUse' in block && block.toolUse) {
            blocks.push({
                type: 'tool_use',
                id: block.toolUse.toolUseId!,
                name: block.toolUse.name!,
                input: block.toolUse.input,
            } as Anthropic.ToolUseBlock);
        }
    }

    const stopReasonMap: Record<string, Anthropic.Message['stop_reason']> = {
        end_turn: 'end_turn',
        tool_use: 'tool_use',
        max_tokens: 'max_tokens',
        stop_sequence: 'stop_sequence',
    };

    return {
        id: `bedrock-${Date.now()}`,
        type: 'message',
        role: 'assistant',
        content: blocks,
        model: process.env.BEDROCK_MODEL_ID ?? 'bedrock',
        stop_reason: stopReasonMap[response.stopReason ?? ''] ?? 'end_turn',
        stop_sequence: null,
        usage: {
            input_tokens: response.usage?.inputTokens ?? 0,
            output_tokens: response.usage?.outputTokens ?? 0,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            server_tool_use: null,
            service_tier: null,
        },
    } as Anthropic.Message;
}
