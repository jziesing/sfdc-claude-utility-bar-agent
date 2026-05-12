# Salesforce Utility Bar — Claude Agent Implementation Guide

POC running on Anthropic API or Amazon Bedrock. Org alias: `cld-util`.

> This file is the source of truth. Run `python scripts/generate_docx.py` to regenerate `SETUP_GUIDE.docx`.

---

## Contents

1. [What this builds](#1-what-this-builds)
2. [Architecture — development vs production](#2-architecture--development-vs-production)
3. [Permission model (important)](#3-permission-model-important)
4. [Prerequisites](#4-prerequisites)
5. [Anthropic API key setup](#5-anthropic-api-key-setup)
6. [AWS account, IAM, and Bedrock setup](#6-aws-account-iam-and-bedrock-setup)
7. [Node.js Express server](#7-nodejs-express-server)
8. [Cloudflared tunnel (development)](#8-cloudflared-tunnel-development)
9. [Salesforce metadata](#9-salesforce-metadata)
10. [Capability bundles and role skills](#10-capability-bundles-and-role-skills)
11. [Custom profiles and test users](#11-custom-profiles-and-test-users)
12. [Running and verifying the demo](#12-running-and-verifying-the-demo)
13. [Production deployment to AWS Lambda](#13-production-deployment-to-aws-lambda)
14. [Operational notes](#14-operational-notes)

---

## 1. What this builds

A Lightning Web Component pinned to the Salesforce utility bar that lets users chat with Claude. The agent has tools to query and modify Salesforce data, and its capabilities are governed by the calling user's Salesforce profile.

The same agent code can run against either the Anthropic API (POC default) or Amazon Bedrock (enterprise target) — switching providers is a one-line config change with no impact on agent logic, tool definitions, or Salesforce-side code.

### Two deployment paths

Pick the one your environment supports:

- **Path A — Local**: Node server runs on your laptop, exposed to Salesforce via a Cloudflared tunnel, calling the Anthropic API directly with your API key. No AWS account needed. Good for solo POC work or environments where AWS access isn't available yet.
- **Path B — Cloud (recommended)**: Node server runs on AWS Lambda, called by Salesforce over a Function URL, invoking Bedrock through an IAM-scoped execution role. No laptop dependency, no API keys in code, all traffic stays inside AWS once it reaches the Function URL.

Sections 4 through 11 set up everything common to both paths: the Salesforce metadata, the Node code, capabilities, profiles, and users. Section 8 covers the Path A tunnel. Section 13 covers the Path B Lambda deploy. Section 12 has the day-to-day run commands for each.

### Key components

- LWC chat panel in the Salesforce utility bar
- Apex controller making callouts to an external Node.js server via a Named Credential
- Node.js / Express server hosting the agent loop, tool execution, and model client abstraction
- Anthropic API or Amazon Bedrock as the model backend (switchable at runtime via `MODEL_PROVIDER` env var)
- Role-based capability bundles + skill prompts in markdown files (server-side)
- Cloudflared quick tunnel (Path A) or AWS Lambda Function URL (Path B) to bridge Salesforce → server

---

## 2. Architecture — development vs production

The architecture has two flavors. Development runs everything off your laptop through a Cloudflare tunnel. Production runs the agent server on AWS Lambda, with Bedrock as the model backend — never leaving AWS.

### 2.1 Development architecture

What you have on your laptop during POC work:

```text
Salesforce User (their permissions)
    │
    ▼
LWC: claudeAgentPanel  (runs in browser, user's Lightning session)
    │  — passes recordId / objectApiName from CurrentPageReference
    ▼
Apex: ClaudeAgentController  ("with sharing")
    │  — injects identity: userId, profileName, roleName, permissionSets
    │  — callout via Named Credential
    ▼
Cloudflared quick tunnel  (https://*.trycloudflare.com)
    │  — public HTTPS proxy to localhost:3000
    ▼
Express server  (your laptop)
    ├── Resolve capability from profile name
    ├── Filter tools that Claude is allowed to call
    ├── Inject role-specific skill prompt into system message
    └── Run agentic loop
            │
            ├──> Anthropic API     (api.anthropic.com)
            └──> Bedrock           (uses ~/.aws/credentials)
                       │
            ├── Tool calls → safeExecuteTool (capability checks)
            │       └── (currently mocked)
            │
            └── Final reply + meta { provider, model, latency, role }
                ▲
                │ JSON
                ▼
LWC renders message + footer ("sonnet-4-6 · Bedrock · 1.3s")
```

### 2.2 Production architecture

What you ship to your team. Three changes from dev:

- Cloudflared tunnel → AWS Lambda Function URL (public HTTPS, no laptop)
- `~/.aws/credentials` static keys → Lambda execution IAM role (no secrets in code)
- Anthropic API leg removed — Bedrock is the only backend on AWS

```text
Salesforce User (their permissions)
    │
    ▼  HTTPS callout via Named Credential
LWC + Apex (unchanged)
    │
    │  Public internet — only this leg leaves AWS
    ▼
AWS Lambda Function URL  (https://<id>.lambda-url.us-east-1.on.aws)
    │
    ▼  Same Express app, packaged via @vendia/serverless-express
Lambda Function  (Node.js 20, arm64, 512MB)
    │  Execution role: bedrock:InvokeModel on Claude models
    │
    ▼  AWS SDK call — credentials inherited from role
Amazon Bedrock  (Claude Sonnet 4.6, us-east-1)
    │  Inside AWS backbone — never touches the public internet
    │
    ▼  response flows back up the same chain
```

### 2.3 What stays the same between dev and prod

- All Salesforce metadata: LWC, Apex controller, Named Credential structure
- Server code: `src/index.ts` (local), `src/lambda.ts` (Lambda) — both import the same routes/services/skills
- Capability resolver, skills, tools, session store — identical
- The only file that changes value is the Named Credential endpoint

### 2.4 Migration summary

When you go from POC to production, the changes are:

1. Add `src/lambda.ts` (12 lines — wraps Express via `@vendia/serverless-express`).
2. Add `template.yaml` (SAM) defining the Lambda + Function URL + IAM role.
3. Add a `Makefile` so SAM can package `node_modules` + `dist` correctly.
4. Run `sam build && sam deploy --guided` once. Get the Function URL from output.
5. Update the Named Credential `<endpoint>` to the Function URL, redeploy that one file.
6. Tear down cloudflared and stop running the server locally.

Full code for steps 1–3 is in Section 13. The other steps are CLI commands.

---

## 3. Permission model (important)

There are four layers of access control. Each does a different job; together they form defense in depth.

### The four layers

| # | Layer | Permission source | Status |
|---|---|---|---|
| 1 | LWC visibility | Salesforce user's profile, perm sets, app visibility | Enforced by Salesforce |
| 2 | Apex callout (`with sharing`) | User's sharing rules + FLS | Enforced by Salesforce |
| 3 | Capability filtering | Server-side bundle resolved from profile name | Built (this guide) |
| 4 | Actual SF data access | User session token via OAuth Token Exchange | Not yet implemented |

### What the bot currently has access to

- Anything in the Salesforce UI: respects the user's normal Lightning permissions (they need to see the LWC, the app, the record).
- Apex callout: `ClaudeAgentController` is marked `with sharing` — any SOQL inside it respects sharing rules and FLS.
- Agent server: uses its own credentials (Anthropic API key or AWS IAM role). Has no direct Salesforce access.
- Tools: currently mocked. They return canned JSON. **No real Salesforce data is accessed yet.**

### When you wire up real tools — the choice to make

Today, the agent has zero actual Salesforce data access. Once you replace the mocked tool handlers in `tools.ts` with real SF REST callouts, you have to choose one of two patterns:

#### Option A — Service account (easy, dangerous)

- Agent server uses a single Connected App + integration user.
- That one identity can read/write whatever the integration user is configured for.
- **Risk**: if the capability check has a bug, or the model gets jailbroken, anyone can do anything the integration user can.

#### Option B — User session token (the right path)

- Use the calling Salesforce user's actual session for every callback.
- Approaches: OAuth 2.0 Token Exchange flow, or JWT bearer with subject impersonation.
- Salesforce itself rejects anything the user couldn't natively do.
- Your capability layer becomes belt-and-suspenders rather than the only line of defense.

**Recommendation: Option B.** Until you implement it, the capability layer in `capabilities.ts` is the entire safety net for any real DML operations.

---

## 4. Prerequisites

Before starting, you need:

- macOS or Linux dev machine (Windows works with WSL adjustments)
- Node.js 20+ and npm
- Salesforce CLI (`sf`) — verify with `sf --version`
- A Salesforce org you have admin access to (this guide uses a Partner Developer Edition)
- An Anthropic Console account with API credits
- An AWS account (for the Bedrock path) with permissions to create IAM users + request Bedrock model access
- Homebrew (for installing cloudflared and SAM) — optional but recommended
- git for version control (recommended)

---

## 5. Anthropic API key setup

The POC default is to call `api.anthropic.com` directly. You need an API key on file before the server can talk to Claude.

1. Sign in at [https://console.anthropic.com](https://console.anthropic.com) (create account if needed — separate from claude.ai Pro/Max).
2. Navigate to **Settings → API Keys** → click **Create Key**.
3. Give it a descriptive name like `sf-utility-bar-poc`. **Copy the secret immediately** — it's shown only once.
4. Add credits under **Plans & Billing**. $5–10 is plenty for full POC testing. Max subscriptions do not grant API credits.
5. Save the key into the server's `.env` file (next section) as `ANTHROPIC_API_KEY=sk-ant-api03-...`.

Treat the key like a password. Never paste it into chat tools, screenshots, or commit it to git. Rotate it the moment you suspect exposure.

---

## 6. AWS account, IAM, and Bedrock setup

Only required for the Bedrock path. Skip this section if you only plan to run against the Anthropic API directly.

### 6.1 Secure the root account

1. Sign in to [https://console.aws.amazon.com](https://console.aws.amazon.com) as the root user.
2. Change the region (top-right) to **US East (N. Virginia) — us-east-1**. Bedrock model availability is widest there.
3. Search for **IAM** in the top search bar and open the IAM service.
4. On the IAM dashboard, find the security recommendation **"Add MFA for root user"** and complete the MFA enrollment with an authenticator app (Authy, 1Password, etc.).

### 6.2 Create an IAM admin user

1. In IAM, click **Users → Create user**.
2. User name: `jack-admin` (or your choice).
3. Enable console access if you want UI sign-in later. Choose "Use a custom password" if you don't want a forced reset, then uncheck "User must create a new password at next sign-in".
4. Permissions: **Attach policies directly**. Add:
   - `AmazonBedrockFullAccess`
   - `IAMUserChangePassword`
   - `AdministratorAccess` *(needed for SAM/CloudFormation deploys — only attach if you're doing Path B)*
5. Finish creating the user. Save the console URL + username + password to a password manager.

### 6.3 Generate an access key for the CLI

1. Click into the new user → **Security credentials** tab → **Access keys** → **Create access key**.
2. Use case: **Command Line Interface (CLI)**. Acknowledge the recommendation.
3. Optional description tag: `claude-sf-poc-laptop`.
4. **Download the CSV** — the secret key is shown only this once. Move both CSVs out of Downloads into a password manager.

### 6.4 Configure the AWS CLI

Install the CLI if not present:

```bash
brew install awscli
```

Then configure with the access key + secret you just downloaded:

```bash
aws configure
```

Prompts:

- **AWS Access Key ID**: paste from CSV
- **AWS Secret Access Key**: paste from CSV
- **Default region name**: `us-east-1`
- **Default output format**: `json`

Verify:

```bash
aws sts get-caller-identity
```

You should see a JSON block with your account ID, user ID, and the ARN of the new IAM user.

### 6.5 Enable Claude model access in Bedrock

In May 2026, Bedrock removed the explicit "Model Access" page. Anthropic models are gated by a one-time use-case form that triggers when you first invoke the model. The fastest way to trigger it:

1. Open [https://us-east-1.console.aws.amazon.com/bedrock](https://us-east-1.console.aws.amazon.com/bedrock).
2. Click **Model catalog** → filter Provider: Anthropic → click **Claude Sonnet 4.6**.
3. Click **Open in Playground** (top right).
4. On first use, AWS shows a use-case form. Fill in honestly: company, industry, use-case description like *"Internal POC for a Salesforce-embedded assistant — Q&A over CRM records via tool use, with optional record modification"*, user audience, and submit.
5. Once approved (often instant), the Playground will accept prompts. Send a test message like: *"Reply with one word: connected"*.

### 6.6 Verify from the CLI

```bash
aws bedrock-runtime converse \
  --model-id us.anthropic.claude-sonnet-4-6 \
  --messages '[{"role":"user","content":[{"text":"Reply with one word: connected"}]}]' \
  --inference-config '{"maxTokens":50}' \
  --region us-east-1
```

Expected response is a JSON object with `output.message.content[0].text` containing "connected" or close to it.

---

## 7. Node.js Express server

The server hosts the agent loop, tool execution, and model client. Lives at `/Users/jack/PoutyBoiDev/Salesforce/cld-util-bar/server/` alongside the Salesforce metadata project.

### 7.1 Directory layout

```text
server/
├── src/
│   ├── index.ts                 Express entry point (local dev)
│   ├── lambda.ts                AWS Lambda entry point
│   ├── routes/
│   │   ├── chat.ts              POST /api/chat — agentic loop + capability filtering
│   │   └── provider.ts          GET/POST /api/provider — runtime provider switch
│   ├── services/
│   │   ├── modelClient.ts       Anthropic + Bedrock dispatch
│   │   ├── sessionStore.ts      In-memory thread store (1hr TTL)
│   │   ├── tools.ts             Tool definitions + (mocked) executors
│   │   └── capabilities.ts      Role bundles + resolver + enforcement helpers
│   ├── prompts/
│   │   └── system.ts            Base system prompt builder
│   └── skills/                  8 role-specific skill markdown files
│       ├── operations.md
│       ├── admin.md
│       ├── sales.md
│       ├── sales-manager.md
│       ├── finance.md
│       ├── deal-management.md
│       ├── customer-success.md
│       └── customer-success-manager.md
├── template.yaml                SAM template (Path B only)
├── Makefile                     SAM build hook (Path B only)
├── package.json
├── tsconfig.json
├── .env                         (gitignored — your real secrets)
├── .env.example                 (template, safe to commit)
└── .gitignore
```

### 7.2 package.json

```json
{
  "name": "claude-sf-agent-server",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "build": "tsc && cp -R src/skills dist/skills",
    "start": "node dist/index.js",
    "deploy": "sam build && sam deploy --no-confirm-changeset --no-fail-on-empty-changeset",
    "deploy:guided": "sam build && sam deploy --guided"
  },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.39.0",
    "@aws-sdk/client-bedrock-runtime": "^3.1045.0",
    "@vendia/serverless-express": "^4.12.6",
    "cors": "^2.8.5",
    "dotenv": "^16.0.0",
    "express": "^4.18.0",
    "uuid": "^9.0.0"
  },
  "devDependencies": {
    "@types/cors": "^2.8.17",
    "@types/express": "^4.17.21",
    "@types/node": "^20.0.0",
    "@types/uuid": "^9.0.0",
    "tsx": "^4.0.0",
    "typescript": "^5.0.0"
  }
}
```

### 7.3 tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "commonjs",
    "lib": ["ES2020"],
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist"]
}
```

### 7.4 .env.example

```text
PORT=3000

# Provider switch: flip between 'anthropic' and 'bedrock' to compare paths
MODEL_PROVIDER=anthropic

# Anthropic direct (used when MODEL_PROVIDER=anthropic)
ANTHROPIC_API_KEY=your_key_here
ANTHROPIC_MODEL=claude-sonnet-4-6

# Bedrock (used when MODEL_PROVIDER=bedrock)
# Credentials come from ~/.aws/credentials — no key needed in this file
AWS_REGION=us-east-1
BEDROCK_MODEL_ID=us.anthropic.claude-sonnet-4-6
```

### 7.5 src/index.ts (local dev entry)

```typescript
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
});
```

`dotenv.config({ override: true })` is critical because the Claude Desktop app sets `ANTHROPIC_API_KEY=""` in the environment, which would shadow the value in `.env` without override.

### 7.6 src/services/modelClient.ts

Switches between Anthropic and Bedrock based on the `MODEL_PROVIDER` env var. Both backends return the same Anthropic-shaped `Message` so the rest of the code never has to branch.

```typescript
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

// Anthropic API (POC default)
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

// Amazon Bedrock (production target)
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
            if (block.type === 'text') content.push({ text: block.text });
            else if (block.type === 'tool_use') content.push({
                toolUse: { toolUseId: block.id, name: block.name, input: block.input as unknown as never },
            });
            else if (block.type === 'tool_result') {
                const resultText = typeof block.content === 'string'
                    ? block.content : JSON.stringify(block.content);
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
        end_turn: 'end_turn', tool_use: 'tool_use',
        max_tokens: 'max_tokens', stop_sequence: 'stop_sequence',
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
```

### 7.7 src/services/sessionStore.ts

In-memory conversation history keyed by thread ID. Replace with Redis or DynamoDB for production.

```typescript
import Anthropic from '@anthropic-ai/sdk';

interface Session {
    messages: Anthropic.MessageParam[];
    lastActivity: number;
}

const store = new Map<string, Session>();
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_HISTORY_TURNS = 20;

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

setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, session] of store.entries()) {
        if (session.lastActivity < cutoff) store.delete(id);
    }
}, 5 * 60 * 1000);
```

### 7.8 src/services/tools.ts

Tool definitions and mocked handlers. Replace each handler with a real SF REST callout in production — preferably using the calling user's session token (Section 3, Option B).

```typescript
import Anthropic from '@anthropic-ai/sdk';

export const toolDefinitions: Anthropic.Tool[] = [
    {
        name: 'query_salesforce',
        description: 'Run a SOQL query to retrieve Salesforce record data.',
        input_schema: {
            type: 'object' as const,
            properties: {
                soql: { type: 'string', description: 'SOQL query (e.g. SELECT Id, Name FROM Account LIMIT 5)' },
            },
            required: ['soql'],
        },
    },
    {
        name: 'get_record_details',
        description: 'Fetch full field values for a specific Salesforce record.',
        input_schema: {
            type: 'object' as const,
            properties: {
                recordId: { type: 'string', description: '15 or 18-character Salesforce record ID' },
                objectApiName: { type: 'string', description: 'API name of the object (e.g. Account, SBQQ__Quote__c)' },
            },
            required: ['recordId', 'objectApiName'],
        },
    },
    {
        name: 'create_task',
        description: 'Create a follow-up Task related to a record.',
        input_schema: {
            type: 'object' as const,
            properties: {
                subject: { type: 'string' },
                relatedToId: { type: 'string' },
                dueDate: { type: 'string' },
                description: { type: 'string' },
            },
            required: ['subject'],
        },
    },
    {
        name: 'create_record',
        description: 'Create a new Salesforce record (Case, Quote, etc.).',
        input_schema: {
            type: 'object' as const,
            properties: {
                objectApiName: { type: 'string' },
                fields: { type: 'object', additionalProperties: true },
            },
            required: ['objectApiName', 'fields'],
        },
    },
    {
        name: 'update_record',
        description: 'Update fields on an existing Salesforce record. Always confirm with the user before calling.',
        input_schema: {
            type: 'object' as const,
            properties: {
                recordId: { type: 'string' },
                objectApiName: { type: 'string' },
                fields: { type: 'object', additionalProperties: true },
            },
            required: ['recordId', 'objectApiName', 'fields'],
        },
    },
    {
        name: 'submit_for_approval',
        description: 'Submit a record for approval through Advanced Approvals (sbaa__Approval__c).',
        input_schema: {
            type: 'object' as const,
            properties: {
                recordId: { type: 'string' },
                comments: { type: 'string' },
            },
            required: ['recordId'],
        },
    },
    {
        name: 'approve_record',
        description: 'Approve a pending Advanced Approvals record. Caller must be the assigned approver.',
        input_schema: {
            type: 'object' as const,
            properties: {
                approvalId: { type: 'string' },
                comments: { type: 'string' },
            },
            required: ['approvalId'],
        },
    },
    {
        name: 'search_knowledge',
        description: 'Search Salesforce Knowledge articles.',
        input_schema: {
            type: 'object' as const,
            properties: {
                query: { type: 'string' },
                limit: { type: 'number' },
            },
            required: ['query'],
        },
    },
];

// POC: all handlers return mock data. Replace each with a real SF REST callout.
export async function executeTool(name: string, input: Record<string, unknown>): Promise<string> {
    switch (name) {
        case 'query_salesforce':
            return JSON.stringify({
                records: [
                    { Id: '0010000000001AAA', Name: 'Acme Corp', AnnualRevenue: 5_000_000 },
                    { Id: '0010000000002BBB', Name: 'Globex Corp', AnnualRevenue: 12_000_000 },
                ],
                totalSize: 2, done: true,
                _poc: 'mock — wire SF REST API',
            });
        case 'get_record_details':
            return JSON.stringify({
                Id: input.recordId, Name: 'Sample Record',
                ObjectType: input.objectApiName,
                CreatedDate: new Date().toISOString(),
                _poc: 'mock',
            });
        case 'create_task':
            return JSON.stringify({ success: true, id: '00T0000000001AAA', subject: input.subject, _poc: 'mock' });
        case 'create_record':
            return JSON.stringify({ success: true, id: '001MOCK00000001', objectApiName: input.objectApiName, _poc: 'mock' });
        case 'update_record':
            return JSON.stringify({
                success: true, recordId: input.recordId,
                updatedFields: Object.keys((input.fields ?? {}) as Record<string, unknown>),
                _poc: 'mock',
            });
        case 'submit_for_approval':
            return JSON.stringify({ success: true, approvalId: 'a0X0000000001AAA', status: 'Submitted', recordId: input.recordId, _poc: 'mock' });
        case 'approve_record':
            return JSON.stringify({ success: true, approvalId: input.approvalId, status: 'Approved', _poc: 'mock' });
        case 'search_knowledge':
            return JSON.stringify({
                articles: [
                    { id: 'ka0000000001', title: 'Non-standard discount routing' },
                    { id: 'ka0000000002', title: 'CPQ quote approval matrix' },
                ],
                _poc: 'mock',
            });
        default:
            return JSON.stringify({ error: `Unknown tool: ${name}` });
    }
}
```

### 7.9 src/prompts/system.ts

```typescript
export interface SFContext {
    orgId?: string;
    userId?: string;
    userName?: string;
    profileName?: string;
    permissionSets?: string[];
    recordId?: string;
    objectApiName?: string;
    recordName?: string;
}

export function buildSystemPrompt(context: SFContext): string {
    const lines = [
        'You are an AI assistant embedded in Salesforce Lightning Experience.',
        'You help users understand their data, surface insights, and take action — all without leaving Salesforce.',
        'Be concise. Your responses appear in a small utility bar panel, so avoid walls of text.',
        'Always confirm intent before suggesting any record modifications.',
        '',
        '## Session context',
    ];
    if (context.userName) lines.push(`- User: ${context.userName}`);
    if (context.objectApiName && context.recordId) {
        lines.push(`- Viewing: ${context.objectApiName} record`);
        if (context.recordName) lines.push(`- Record name: ${context.recordName}`);
        lines.push(`- Record ID: ${context.recordId}`);
    } else {
        lines.push('- No specific record in context (list view or home page)');
    }
    lines.push(
        '',
        '## Tools',
        'You have tools to query Salesforce records, retrieve field values, and create tasks.',
        'Use them proactively when the user asks about specific data you do not already have.',
        "When presenting query results, highlight what is most relevant to the user's question.",
    );
    return lines.join('\n');
}
```

### 7.10 src/routes/chat.ts

The `POST /api/chat` endpoint. Resolves capability, filters tools, runs the agentic loop, enforces server-side checks on each tool call, and reports metadata about which provider/model answered.

```typescript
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
        if (!message?.trim()) return res.status(400).json({ error: 'message is required' });

        // Layer 2: filter tools by capability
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
                provider: providerAtStart, model: modelAtStart,
                latencyMs: Date.now() - startedAt,
                capability: capability.key, role: capability.role,
            },
        });
    } catch (err: unknown) {
        const detail = describeError(err);
        console.error(`[chat] ${providerAtStart} error:`, err);
        return res.status(detail.status).json({
            error: detail.message,
            meta: { provider: providerAtStart, model: modelAtStart, latencyMs: Date.now() - startedAt },
        });
    }
});

async function safeExecuteTool(name: string, input: Record<string, unknown>, cap: Capability): Promise<string> {
    if (!isToolAllowed(cap, name)) {
        return JSON.stringify({ error: `Tool "${name}" not permitted for role "${cap.role}".` });
    }
    if (name === 'query_salesforce') {
        const target = extractObjectFromSOQL((input.soql ?? '') as string);
        if (target && !isObjectReadable(cap, target)) {
            return JSON.stringify({ error: `Read access to ${target} not permitted for role "${cap.role}".` });
        }
    }
    if (name === 'get_record_details') {
        const target = input.objectApiName as string | undefined;
        if (target && !isObjectReadable(cap, target)) {
            return JSON.stringify({ error: `Read access to ${target} not permitted for role "${cap.role}".` });
        }
    }
    if (name === 'update_record' || name === 'create_record') {
        const target = input.objectApiName as string | undefined;
        if (target && !isObjectWritable(cap, target)) {
            return JSON.stringify({ error: `Modify access to ${target} not permitted for role "${cap.role}".` });
        }
    }
    return executeTool(name, input);
}

function describeError(err: unknown): { status: number; message: string } {
    if (err instanceof Error) {
        const e = err as Error & { status?: number; $metadata?: { httpStatusCode?: number }; name?: string };
        const status = e.status ?? e.$metadata?.httpStatusCode ?? 500;
        if (e.name === 'AccessDeniedException') return { status: 403, message: 'Bedrock access denied — check IAM permissions and model access.' };
        if (e.name === 'ThrottlingException') return { status: 429, message: 'Bedrock is throttling requests. Try again in a moment.' };
        if (e.name === 'ValidationException') return { status: 400, message: `Bedrock validation error: ${e.message}` };
        if (e.name === 'ResourceNotFoundException') return { status: 404, message: 'Model not found in this region. Check BEDROCK_MODEL_ID and AWS_REGION.' };
        if (status === 401) return { status, message: 'Anthropic API key is invalid or missing.' };
        if (status === 429) return { status, message: 'Anthropic rate limit hit. Try again in a moment.' };
        if (status === 529) return { status, message: 'Anthropic API is overloaded. Try again in a moment.' };
        return { status, message: e.message || 'Unknown error from model provider.' };
    }
    return { status: 500, message: 'Unknown error.' };
}

export default router;
```

### 7.11 src/routes/provider.ts

Lets you flip provider at runtime without restarting the server. Useful for live demos.

```typescript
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
    return res.json({ provider: getProvider(), model: getCurrentModel() });
});

export default router;
```

### 7.12 Install dependencies and start the server

```bash
cd server
cp .env.example .env
# edit .env to add ANTHROPIC_API_KEY and set MODEL_PROVIDER
npm install
npm run dev
```

Test:

```bash
curl http://localhost:3000/health
# → {"status":"ok"}

curl -X POST http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"Reply with one word: connected","context":{}}'
```

---

## 8. Cloudflared tunnel (development)

Salesforce can't reach your laptop directly. You need a public HTTPS URL that proxies into `localhost:3000`. Cloudflared quick tunnels are free, require no auth token, and Just Work.

### 8.1 Install cloudflared

```bash
brew install cloudflared
```

### 8.2 Start a quick tunnel

```bash
cloudflared tunnel --url http://localhost:3000
```

After a few seconds:

```text
Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):
  https://completing-foundation-blackberry-say.trycloudflare.com
```

Copy that URL. Test it:

```bash
curl https://your-tunnel-name.trycloudflare.com/health
```

If it returns `{"status":"ok"}`, you're good. The tunnel URL changes every time you restart cloudflared — you'll need to update the Named Credential when this happens.

> Why not ngrok? Modern ngrok requires a free auth token even for quick tunnels. Cloudflared works zero-config and is more reliable.

---

## 9. Salesforce metadata

The Salesforce side has four pieces of metadata: one Apex class, one LWC bundle, one Named Credential, and (later) the custom profiles and permission sets.

### 9.1 Project structure

```text
cld-util-bar/                              SFDX project root
└── force-app/main/default/
    ├── classes/
    │   ├── ClaudeAgentController.cls
    │   └── ClaudeAgentController.cls-meta.xml
    ├── lwc/claudeAgentPanel/
    │   ├── claudeAgentPanel.html
    │   ├── claudeAgentPanel.js
    │   ├── claudeAgentPanel.css
    │   └── claudeAgentPanel.js-meta.xml
    ├── namedCredentials/
    │   └── Claude_Agent_Server.namedCredential-meta.xml
    ├── profiles/                          (8 Agent_* custom profiles)
    └── permissionsets/                    (Agent_Baseline + 8 Agent_*)
```

### 9.2 Named Credential

Tells Apex where to send the callout. The endpoint must be updated every time cloudflared restarts (or when you migrate to a hosted server).

```xml
<?xml version="1.0" encoding="UTF-8"?>
<NamedCredential xmlns="http://soap.sforce.com/2006/04/metadata">
    <label>Claude Agent Server</label>
    <endpoint>https://your-tunnel-url.trycloudflare.com</endpoint>
    <protocol>NoAuthentication</protocol>
    <principalType>Anonymous</principalType>
    <allowMergeFieldsInBody>false</allowMergeFieldsInBody>
    <allowMergeFieldsInHeader>false</allowMergeFieldsInHeader>
    <generateAuthorizationHeader>false</generateAuthorizationHeader>
</NamedCredential>
```

> Important: do not put `--` inside XML comments — Salesforce will reject the deploy. Also do not include a `<name>` tag; the name is derived from the filename.

### 9.3 Apex controller

Three `@AuraEnabled` methods: `sendMessage` (injects identity then calls `/api/chat`), `getProvider`, `setProvider`. Errors from the server are surfaced into the LWC error UI instead of being swallowed.

```apex
public with sharing class ClaudeAgentController {

    @AuraEnabled
    public static String sendMessage(String payload) {
        String enriched = injectIdentity(payload);
        return doCallout('/api/chat', 'POST', enriched);
    }

    @AuraEnabled(cacheable=false)
    public static String getProvider() {
        return doCallout('/api/provider', 'GET', null);
    }

    @AuraEnabled
    public static String setProvider(String provider) {
        String body = '{"provider":"' + String.escapeSingleQuotes(provider) + '"}';
        return doCallout('/api/provider', 'POST', body);
    }

    private static String injectIdentity(String payload) {
        Map<String, Object> body;
        try { body = (Map<String, Object>) JSON.deserializeUntyped(payload); }
        catch (Exception e) { return payload; }

        Map<String, Object> context = (Map<String, Object>) body.get('context');
        if (context == null) context = new Map<String, Object>();

        context.put('userId', UserInfo.getUserId());
        context.put('userName', UserInfo.getName());
        context.put('profileName', lookupProfileName());
        context.put('roleName', lookupRoleName());
        context.put('permissionSets', lookupPermissionSets());
        body.put('context', context);
        return JSON.serialize(body);
    }

    private static String lookupProfileName() {
        Id profileId = UserInfo.getProfileId();
        if (profileId == null) return null;
        List<Profile> profiles = [SELECT Name FROM Profile WHERE Id = :profileId LIMIT 1];
        return profiles.isEmpty() ? null : profiles[0].Name;
    }

    private static String lookupRoleName() {
        Id roleId = UserInfo.getUserRoleId();
        if (roleId == null) return null;
        List<UserRole> roles = [SELECT Name FROM UserRole WHERE Id = :roleId LIMIT 1];
        return roles.isEmpty() ? null : roles[0].Name;
    }

    private static List<String> lookupPermissionSets() {
        List<String> names = new List<String>();
        for (PermissionSetAssignment psa : [
            SELECT PermissionSet.Name FROM PermissionSetAssignment
            WHERE AssigneeId = :UserInfo.getUserId()
              AND PermissionSet.IsOwnedByProfile = false
        ]) {
            names.add(psa.PermissionSet.Name);
        }
        return names;
    }

    private static String doCallout(String path, String method, String body) {
        try {
            HttpRequest req = new HttpRequest();
            req.setEndpoint('callout:Claude_Agent_Server' + path);
            req.setMethod(method);
            req.setHeader('Accept', 'application/json');
            if (body != null) {
                req.setHeader('Content-Type', 'application/json');
                req.setBody(body);
            }
            req.setTimeout(60000);
            HttpResponse res = new Http().send(req);
            Integer status = res.getStatusCode();
            String responseBody = res.getBody();
            if (status >= 200 && status < 300) return responseBody;
            String userMessage = extractErrorMessage(responseBody, status, res.getStatus());
            throw new AuraHandledException(userMessage);
        } catch (CalloutException e) {
            throw new AuraHandledException('Connection error: ' + e.getMessage());
        }
    }

    private static String extractErrorMessage(String body, Integer status, String statusText) {
        if (String.isBlank(body)) return status + ' ' + statusText;
        try {
            Map<String, Object> parsed = (Map<String, Object>) JSON.deserializeUntyped(body);
            Object errMsg = parsed.get('error');
            if (errMsg != null) return String.valueOf(errMsg);
        } catch (Exception ignored) {}
        return status + ' ' + statusText;
    }
}
```

`ClaudeAgentController.cls-meta.xml`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">
    <apiVersion>66.0</apiVersion>
    <status>Active</status>
</ApexClass>
```

### 9.4 Lightning Web Component

Four files in `force-app/main/default/lwc/claudeAgentPanel/`.

**`claudeAgentPanel.js-meta.xml`** (note: don't include `<supportedFormFactors>` for utility bar targets — it's invalid):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<LightningComponentBundle xmlns="http://soap.sforce.com/2006/04/metadata">
    <apiVersion>66.0</apiVersion>
    <isExposed>true</isExposed>
    <targets>
        <target>lightning__UtilityBar</target>
    </targets>
</LightningComponentBundle>
```

**`claudeAgentPanel.html`**, **`claudeAgentPanel.js`**, and **`claudeAgentPanel.css`** are checked into the project. See `cld-util-bar/force-app/main/default/lwc/claudeAgentPanel/` for the verbatim contents — they're standard SLDS-styled chat panel markup with a provider toggle badge in the header and per-message latency/model metadata footer.

### 9.5 Deploy to the org

```bash
cd cld-util-bar
sf project deploy start -o cld-util --ignore-conflicts
```

You should see `Status: Succeeded` with all components deployed.

### 9.6 Add the LWC to the utility bar

1. In your org: **Setup → App Manager**.
2. Find the **Sales** app (or the app you want the utility bar in) → dropdown → **Edit**.
3. Left nav → **Utility Items (Desktop Only)**.
4. Click **Add Utility Item → claudeAgentPanel**.
5. Suggested settings: Label=`Claude`, Icon=`einstein`, Panel Width=380, Panel Height=480.
6. **Save**.

You should now see a "Claude" button at the bottom of the Sales app. Click it to expand the chat panel.

---

## 10. Capability bundles and role skills

The capability resolver is what turns a Salesforce profile name into a bundle of (a) allowed tools, (b) read/write object scope, and (c) a role-specific skill prompt.

### 10.1 capabilities.ts

```typescript
import { readFileSync } from 'fs';
import { join } from 'path';

export interface Capability {
    key: string;
    role: string;
    description: string;
    tools: string[];           // tool names, or ['*'] for all
    allowedObjects: string[];  // SOQL/read scope, or ['*']
    writableObjects: string[]; // DML scope, or ['*']
    skillPrompt: string;
}

const SKILL_DIR = join(__dirname, '..', 'skills');
const loadSkill = (name: string): string =>
    readFileSync(join(SKILL_DIR, `${name}.md`), 'utf-8');

const SALES_OBJECTS = ['Account','Contact','Opportunity','OpportunityLineItem',
    'Task','Event','Lead','SBQQ__Quote__c','SBQQ__QuoteLine__c',
    'SBQQ__QuoteLineGroup__c','sbaa__Approval__c'];
const FINANCE_OBJECTS = ['Account','Opportunity','Order','OrderItem','Contract',
    'SBQQ__Quote__c','SBQQ__QuoteLine__c','Product2','PricebookEntry','Pricebook2','Task'];
const CPQ_OBJECTS = ['Account','Opportunity','Product2','PricebookEntry','Pricebook2',
    'SBQQ__Quote__c','SBQQ__QuoteLine__c','SBQQ__QuoteLineGroup__c',
    'SBQQ__ProductOption__c','SBQQ__PriceRule__c','SBQQ__PriceCondition__c',
    'sbaa__Approval__c','sbaa__ApprovalRule__c','Task'];
const CS_OBJECTS = ['Account','Contact','Case','CaseComment','Order','OrderItem',
    'Asset','Contract','Knowledge__kav','Task','Event'];

export const CAPABILITIES: Record<string, Capability> = {
    operations: {
        key: 'operations', role: 'Operations',
        description: 'Data hygiene, system diagnostics, reporting',
        tools: ['query_salesforce','get_record_details','create_task','search_knowledge'],
        allowedObjects: ['*'], writableObjects: ['Task'],
        skillPrompt: loadSkill('operations'),
    },
    admin: {
        key: 'admin', role: 'System Administrator',
        description: 'Full org administration',
        tools: ['*'], allowedObjects: ['*'], writableObjects: ['*'],
        skillPrompt: loadSkill('admin'),
    },
    sales: {
        key: 'sales', role: 'Sales',
        description: 'Sales rep / AE — own pipeline, submit quotes',
        tools: ['query_salesforce','get_record_details','create_task',
            'update_record','submit_for_approval','search_knowledge'],
        allowedObjects: SALES_OBJECTS,
        writableObjects: ['Task','Event','Opportunity','SBQQ__Quote__c'],
        skillPrompt: loadSkill('sales'),
    },
    'sales-manager': {
        key: 'sales-manager', role: 'Sales Manager',
        description: 'Team pipeline visibility, quote approvals',
        tools: ['query_salesforce','get_record_details','create_task',
            'update_record','submit_for_approval','approve_record','search_knowledge'],
        allowedObjects: SALES_OBJECTS,
        writableObjects: ['Task','Event','Opportunity','SBQQ__Quote__c'],
        skillPrompt: loadSkill('sales-manager'),
    },
    finance: {
        key: 'finance', role: 'Finance',
        description: 'Billing, orders, financial-discretion approvals',
        tools: ['query_salesforce','get_record_details','create_task',
            'update_record','approve_record','search_knowledge'],
        allowedObjects: FINANCE_OBJECTS,
        writableObjects: ['Order','OrderItem','Task'],
        skillPrompt: loadSkill('finance'),
    },
    'deal-management': {
        key: 'deal-management', role: 'Deal Management',
        description: 'CPQ deal desk — pricing exceptions, quote restructuring',
        tools: ['query_salesforce','get_record_details','create_task',
            'create_record','update_record','submit_for_approval',
            'approve_record','search_knowledge'],
        allowedObjects: CPQ_OBJECTS,
        writableObjects: ['SBQQ__Quote__c','SBQQ__QuoteLine__c',
            'SBQQ__QuoteLineGroup__c','sbaa__Approval__c','Task'],
        skillPrompt: loadSkill('deal-management'),
    },
    'customer-success': {
        key: 'customer-success', role: 'Customer Success',
        description: 'CSM — accounts, cases, renewals',
        tools: ['query_salesforce','get_record_details','create_task',
            'create_record','update_record','search_knowledge'],
        allowedObjects: CS_OBJECTS,
        writableObjects: ['Case','Task','Contact','Event'],
        skillPrompt: loadSkill('customer-success'),
    },
    'customer-success-manager': {
        key: 'customer-success-manager', role: 'Customer Success Manager',
        description: 'CS team management, SLA oversight, escalations',
        tools: ['query_salesforce','get_record_details','create_task',
            'create_record','update_record','approve_record','search_knowledge'],
        allowedObjects: CS_OBJECTS,
        writableObjects: ['Case','Task','Contact','Account','Event'],
        skillPrompt: loadSkill('customer-success-manager'),
    },
};

const ALIASES: Record<string, string> = {
    'system administrator': 'admin', 'admin': 'admin', 'salesforce administrator': 'admin',
    'operations': 'operations', 'ops': 'operations', 'revops': 'operations', 'rev ops': 'operations',
    'sales': 'sales', 'sales user': 'sales', 'standard user': 'sales',
    'account executive': 'sales', 'ae': 'sales', 'sdr': 'sales',
    'sales manager': 'sales-manager', 'sales-manager': 'sales-manager',
    'finance': 'finance', 'finance user': 'finance', 'accounting': 'finance',
    'deal management': 'deal-management', 'deal-management': 'deal-management',
    'deal desk': 'deal-management', 'cpq user': 'deal-management',
    'customer success': 'customer-success', 'customer-success': 'customer-success', 'csm': 'customer-success',
    'customer success manager': 'customer-success-manager',
    'manager customer success': 'customer-success-manager', 'cs manager': 'customer-success-manager',
};

// "Agent_Sales_Manager" → "sales manager"
function normalizeName(s: string): string {
    return s.toLowerCase().trim()
        .replace(/^agent[_\-\s]+/, '')
        .replace(/[_\-]+/g, ' ');
}

export function resolveCapability(profileName?: string, _permissionSets: string[] = []): Capability {
    // Profile is the source of truth. Permission sets ignored by request.
    if (profileName) {
        const key = ALIASES[normalizeName(profileName)];
        if (key && CAPABILITIES[key]) return CAPABILITIES[key];
    }
    return CAPABILITIES.sales;  // safe default — narrowest meaningful
}

export function isToolAllowed(cap: Capability, toolName: string): boolean {
    return cap.tools.includes('*') || cap.tools.includes(toolName);
}
export function isObjectReadable(cap: Capability, obj: string): boolean {
    return cap.allowedObjects.includes('*') || cap.allowedObjects.includes(obj);
}
export function isObjectWritable(cap: Capability, obj: string): boolean {
    return cap.writableObjects.includes('*') || cap.writableObjects.includes(obj);
}
export function extractObjectFromSOQL(soql: string): string | null {
    const match = soql.match(/\bFROM\s+([A-Za-z_][\w_]*)/i);
    return match ? match[1] : null;
}
```

### 10.2 Skill markdown files

Each role has a markdown file in `server/src/skills/`. The file is loaded at server start, appended to the system prompt for that role's requests, and shapes the agent's behavior without code changes. To tune a role, edit its skill file and restart the server.

The 8 skill files contain three sections each: typical questions, what the agent can do, constraints, and communication style. They are intentionally short (30–50 lines) so they stay scannable.

Example: `server/src/skills/sales.md`

```markdown
# Skill: Sales

You are assisting a **Sales** team member (AE / SDR). They own their pipeline — opportunities, contacts, accounts, and the quotes that move deals to closed-won.

## Typical questions
- "What's the status of my Acme Corp opportunity?"
- "Show me deals closing this month."
- "Draft a follow-up task for the Globex demo."
- "Submit this quote for approval."
- "Why isn't my discount applying?"

## What you can do for them
- Read their accounts, opportunities, contacts, and CPQ quotes
- Update opportunity fields (stage, next steps, amounts) on records they own
- Create tasks and events
- Submit quotes for approval through Advanced Approvals

## Constraints
- You **cannot** modify pricing directly. For non-standard discounts, **submit the quote for approval** — Deal Management or a Sales Manager will review.
- You can only modify records they own. For a teammate's deal you can read it but flag that modifications require their manager.
- You cannot approve quotes (their own or anyone else's).

## Communication style
Sales users are time-pressed and goal-focused. Lead with the answer. Suggest next actions ("Want me to draft the follow-up task?"). Use $ formatting and short summaries. Don't lecture about process — just route them to the right next step.
```

The other 7 skills follow the same template, tailored to their role. They are all present in `server/src/skills/`.

---

## 11. Custom profiles and test users

To test the agent under different roles, we create 8 custom Salesforce profiles (one per capability bundle) and 8 test users — one per profile. All test users share your Gmail address; their Salesforce usernames are uniquely suffixed.

### 11.1 The 8 custom profiles

All have identical XML structure — only the filename (which becomes the profile name) differs. Each enables `ApiEnabled` and uses the Salesforce license.

Example: `Agent_Sales.profile-meta.xml`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Profile xmlns="http://soap.sforce.com/2006/04/metadata">
    <custom>true</custom>
    <userLicense>Salesforce</userLicense>
    <description>Agent persona: Sales</description>
    <userPermissions>
        <enabled>true</enabled>
        <name>ApiEnabled</name>
    </userPermissions>
</Profile>
```

Repeat with different filenames for each of: `Agent_Operations`, `Agent_Admin`, `Agent_Sales`, `Agent_Sales_Manager`, `Agent_Finance`, `Agent_Deal_Management`, `Agent_Customer_Success`, `Agent_Customer_Success_Manager`.

### 11.2 Agent_Baseline permission set

Profiles created with only `ApiEnabled` leave users blind in the UI. The `Agent_Baseline` permission set layered on top gives them Lightning UI, Sales/Service apps, the Apex callout class, and read access on core CRM objects. Apply it to every test user.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<PermissionSet xmlns="http://soap.sforce.com/2006/04/metadata">
    <description>Baseline UI access for agent demo users.</description>
    <hasActivationRequired>false</hasActivationRequired>
    <label>Agent: Baseline</label>

    <userPermissions>
        <enabled>true</enabled>
        <name>LightningExperienceUser</name>
    </userPermissions>

    <applicationVisibilities>
        <application>standard__LightningSales</application>
        <visible>true</visible>
    </applicationVisibilities>
    <applicationVisibilities>
        <application>standard__LightningService</application>
        <visible>true</visible>
    </applicationVisibilities>

    <classAccesses>
        <apexClass>ClaudeAgentController</apexClass>
        <enabled>true</enabled>
    </classAccesses>

    <objectPermissions>
        <object>Account</object>
        <allowRead>true</allowRead>
        <viewAllRecords>false</viewAllRecords>
        <allowCreate>false</allowCreate>
        <allowEdit>false</allowEdit>
        <allowDelete>false</allowDelete>
        <modifyAllRecords>false</modifyAllRecords>
    </objectPermissions>
    <!-- Same block repeated for Contact, Opportunity, Case -->

    <tabSettings>
        <tab>standard-Account</tab>
        <visibility>Available</visibility>
    </tabSettings>
    <!-- Same for Contact, Opportunity, Case -->
</PermissionSet>
```

> Lesson learned: don't skip the baseline. Demo users with only the API permission can't see anything in Salesforce and the demo is useless.

### 11.3 Deploy profiles + permission sets

```bash
cd cld-util-bar
sf project deploy start -o cld-util --ignore-conflicts \
  -d force-app/main/default/profiles \
  -d force-app/main/default/permissionsets
```

### 11.4 Create the 8 users via anonymous Apex

All in one script — finds profile IDs, finds CPQ + Advanced Approvals permission sets and PSLs, inserts users, assigns PSLs, assigns permission sets, suppresses welcome emails.

```apex
// 1. Profile IDs
Map<String, Id> profileIds = new Map<String, Id>();
for (Profile p : [SELECT Id, Name FROM Profile WHERE Name LIKE 'Agent_%']) {
    profileIds.put(p.Name, p.Id);
}

// 2. Permission sets for feature access
Map<String, Id> permSetIds = new Map<String, Id>();
for (PermissionSet ps : [
    SELECT Id, Name, NamespacePrefix FROM PermissionSet
    WHERE (NamespacePrefix = 'SBQQ' AND Name = 'SteelBrickCPQUser')
       OR (NamespacePrefix = 'sbaa' AND Name = 'AdvancedApprovalsUser')
]) {
    permSetIds.put(ps.NamespacePrefix + '.' + ps.Name, ps.Id);
}

// 3. PermissionSetLicenses
Map<String, Id> pslIds = new Map<String, Id>();
for (PermissionSetLicense psl : [
    SELECT Id, DeveloperName FROM PermissionSetLicense
    WHERE DeveloperName IN ('SalesforceCPQ_CPQStandardPerm', 'SalesforceCPQ_CPQAAPerm')
]) {
    pslIds.put(psl.DeveloperName, psl.Id);
}

// 4. User definitions
List<Map<String, String>> defs = new List<Map<String, String>>{
    new Map<String, String>{'fn'=>'Ops','ln'=>'Demo','un'=>'jzdevai+ops@cldutilbar.demo','al'=>'opsdemo','pf'=>'Agent_Operations'},
    new Map<String, String>{'fn'=>'AgentAdm','ln'=>'Demo','un'=>'jzdevai+adm@cldutilbar.demo','al'=>'admdemo','pf'=>'Agent_Admin'},
    new Map<String, String>{'fn'=>'Sales','ln'=>'Demo','un'=>'jzdevai+sales@cldutilbar.demo','al'=>'salesdm','pf'=>'Agent_Sales'},
    new Map<String, String>{'fn'=>'SalesMgr','ln'=>'Demo','un'=>'jzdevai+smgr@cldutilbar.demo','al'=>'smgrdem','pf'=>'Agent_Sales_Manager'},
    new Map<String, String>{'fn'=>'Finance','ln'=>'Demo','un'=>'jzdevai+fin@cldutilbar.demo','al'=>'findemo','pf'=>'Agent_Finance'},
    new Map<String, String>{'fn'=>'DealMgmt','ln'=>'Demo','un'=>'jzdevai+deal@cldutilbar.demo','al'=>'dealdem','pf'=>'Agent_Deal_Management'},
    new Map<String, String>{'fn'=>'CS','ln'=>'Demo','un'=>'jzdevai+cs@cldutilbar.demo','al'=>'csdemo','pf'=>'Agent_Customer_Success'},
    new Map<String, String>{'fn'=>'CSMgr','ln'=>'Demo','un'=>'jzdevai+csmgr@cldutilbar.demo','al'=>'csmdemo','pf'=>'Agent_Customer_Success_Manager'}
};

List<User> users = new List<User>();
for (Map<String, String> d : defs) {
    Id pid = profileIds.get(d.get('pf'));
    if (pid == null) continue;
    users.add(new User(
        FirstName=d.get('fn'), LastName=d.get('ln'),
        Username=d.get('un'), Email='jzdevai@gmail.com',
        Alias=d.get('al'), ProfileId=pid,
        TimeZoneSidKey='America/Los_Angeles', LocaleSidKey='en_US',
        EmailEncodingKey='UTF-8', LanguageLocaleKey='en_US'
    ));
}

Database.DMLOptions dmo = new Database.DMLOptions();
dmo.EmailHeader.triggerUserEmail = false;
Database.insert(users, dmo);

// 5. Assign PSLs
List<PermissionSetLicenseAssign> psls = new List<PermissionSetLicenseAssign>();
for (User u : users) {
    for (Id pslId : pslIds.values()) {
        psls.add(new PermissionSetLicenseAssign(AssigneeId=u.Id, PermissionSetLicenseId=pslId));
    }
}
Database.insert(psls, false);

// 6. Assign permission sets (CPQ + AA)
List<PermissionSetAssignment> psas = new List<PermissionSetAssignment>();
for (User u : users) {
    for (Id psId : permSetIds.values()) {
        psas.add(new PermissionSetAssignment(AssigneeId=u.Id, PermissionSetId=psId));
    }
}
Database.insert(psas, false);

// 7. Also assign Agent_Baseline
PermissionSet baseline = [SELECT Id FROM PermissionSet WHERE Name = 'Agent_Baseline' LIMIT 1];
List<PermissionSetAssignment> baselineAssigns = new List<PermissionSetAssignment>();
for (User u : users) {
    baselineAssigns.add(new PermissionSetAssignment(AssigneeId=u.Id, PermissionSetId=baseline.Id));
}
Database.insert(baselineAssigns, false);

System.debug('Done. Created ' + users.size() + ' users.');
```

Run via:

```bash
sf apex run -o cld-util -f /tmp/create-users.apex
```

### 11.5 Set a shared password

Setting a single password for all test users simplifies demos. `System.setPassword` bypasses "must change at next login".

```apex
String pwd = 'Demo!Pass2026';
for (User u : [SELECT Id FROM User WHERE Username LIKE 'jzdevai+%@cldutilbar.demo']) {
    System.setPassword(u.Id, pwd);
}
```

### 11.6 User roster

| Profile | Username | Resolves to |
|---|---|---|
| Agent_Operations | `jzdevai+ops@cldutilbar.demo` | operations |
| Agent_Admin | `jzdevai+adm@cldutilbar.demo` | admin |
| Agent_Sales | `jzdevai+sales@cldutilbar.demo` | sales |
| Agent_Sales_Manager | `jzdevai+smgr@cldutilbar.demo` | sales-manager |
| Agent_Finance | `jzdevai+fin@cldutilbar.demo` | finance |
| Agent_Deal_Management | `jzdevai+deal@cldutilbar.demo` | deal-management |
| Agent_Customer_Success | `jzdevai+cs@cldutilbar.demo` | customer-success |
| Agent_Customer_Success_Manager | `jzdevai+csmgr@cldutilbar.demo` | cs-manager |

### 11.7 Logging in as test users

You have two options:

- **Setup → Users → Users** → click the "Login" link next to a user. As an admin, you can log in as anyone without their password.
- Or sign out and log in with the username (e.g. `jzdevai+ops@cldutilbar.demo`) and the shared password.

---

## 12. Running and verifying the demo

Pick a path. Both work end-to-end. Path A is good for solo dev work and demos where AWS access is unavailable; Path B is what you ship.

### Path A — Local Node server (laptop + Anthropic API)

Everything runs on your laptop. Salesforce reaches you through a cloudflared quick tunnel. The agent calls `api.anthropic.com` directly using your API key. No AWS account needed.

**A.1 Start the server**

```bash
cd server
# .env should have:
#   MODEL_PROVIDER=anthropic
#   ANTHROPIC_API_KEY=sk-ant-api03-...
#   ANTHROPIC_MODEL=claude-sonnet-4-6
npm run dev
# → "Claude SF Agent server running on http://localhost:3000"
```

**A.2 Start the tunnel in a second terminal**

```bash
cloudflared tunnel --url http://localhost:3000
# Watch for: "Your quick Tunnel has been created!"
# Copy the trycloudflare.com URL it prints.
```

**A.3 Point Salesforce at the tunnel URL**

Edit `force-app/main/default/namedCredentials/Claude_Agent_Server.namedCredential-meta.xml` and replace the `<endpoint>` with the tunnel URL (no trailing slash). Then redeploy:

```bash
cd cld-util-bar
sf project deploy start -o cld-util --ignore-conflicts \
  -m NamedCredential:Claude_Agent_Server
```

**A.4 Smoke-test**

```bash
# Local server reachable
curl http://localhost:3000/health
# → {"status":"ok"}

# Tunnel reachable
curl https://your-tunnel.trycloudflare.com/health

# Salesforce callout through the tunnel — anonymous Apex:
cat > /tmp/test-callout.apex << 'EOF'
String payload = JSON.serialize(new Map<String, Object>{
    'message' => 'Reply with: connected',
    'context' => new Map<String, Object>(),
    'threadId' => null
});
System.debug(ClaudeAgentController.sendMessage(payload));
EOF
sf apex run -o cld-util -f /tmp/test-callout.apex
```

Expected: JSON response with reply, threadId, and `meta.provider=anthropic`.

**A.5 Caveats**

- Tunnel URL changes every time cloudflared restarts — repeat A.3 if you restart it.
- Your laptop must stay awake and online for Salesforce to reach the agent.
- Anthropic API tokens cost you directly (per the credits on your console.anthropic.com account).

### Path B — AWS Lambda + Bedrock (what this guide deploys)

Server runs on AWS Lambda, called by Salesforce over a public Function URL. Lambda invokes Bedrock from inside AWS using an IAM execution role — no API keys in env, no laptop required. This is the path Section 13 walks through in detail; what follows is the day-to-day operating loop after the initial deploy.

**B.1 First-time deploy**

```bash
cd server
# Confirm .env has MODEL_PROVIDER=bedrock (or set in template.yaml param defaults)
brew install aws-sam-cli   # one time
npm run deploy:guided      # answers saved to samconfig.toml
```

When the deploy finishes, copy the `FunctionUrl` output (e.g. `https://xyz123.lambda-url.us-east-1.on.aws/`).

**B.2 Point Salesforce at the Lambda URL**

Edit the Named Credential `<endpoint>` with the Function URL (drop the trailing slash). Then redeploy that one file:

```bash
cd cld-util-bar
sf project deploy start -o cld-util --ignore-conflicts \
  -m NamedCredential:Claude_Agent_Server
```

**B.3 Smoke-test the deployed Lambda**

```bash
# Direct Lambda
curl https://your-url.lambda-url.us-east-1.on.aws/health
# → {"status":"ok"}

curl https://your-url.lambda-url.us-east-1.on.aws/api/provider
# → {"provider":"bedrock","model":"us.anthropic.claude-sonnet-4-6","available":[...]}

curl -X POST https://your-url.lambda-url.us-east-1.on.aws/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"Reply: connected","context":{"profileName":"Agent_Sales"}}'
# → reply + meta with capability=sales, latencyMs around 1-3s

# Then test from Salesforce via the same anonymous Apex as A.4 above.
```

**B.4 Subsequent code changes**

After the first deploy, all future deploys are one command:

```bash
cd server
npm run deploy
```

SAM picks up the answers in `samconfig.toml`. Build + package + diff against the live stack + apply, in roughly 60 seconds.

**B.5 Tailing Lambda logs**

```bash
# Stream logs in real time while a Salesforce user chats:
sam logs --stack-name sam-app --name ClaudeAgentFunction --tail
# Or use AWS CLI directly:
aws logs tail /aws/lambda/claude-sf-agent --follow
```

**B.6 Caveats**

- Lambda Function URL is unauthenticated (`AuthType: NONE`). Anyone with the URL can hit it. Fine for POC; switch to `AWS_IAM` with Sig v4 from Salesforce for production.
- In-memory session store evaporates when Lambda cold-starts. Move to DynamoDB for stable conversation history (Section 13.12).
- Bedrock token cost shows up under the same AWS bill as the Lambda invocation. Watch Cost Explorer the first few days.

### Verify role-aware behavior (both paths)

Same demo flow works whichever path you're on:

1. Log in as `jzdevai+sales@cldutilbar.demo`. Ask: *"Query Product2 records: SELECT Id, Name FROM Product2 LIMIT 5"*. The agent refuses and suggests routing through Deal Desk.
2. Log in as `jzdevai+deal@cldutilbar.demo`. Ask the same question. The agent runs the query.
3. Click the provider badge in the LWC header to flip Anthropic ↔ Bedrock and watch the latency footer change for subsequent messages.

The behavioral difference between roles is driven by the skill markdown files plus the capability bundle — same in both deployment modes.

---

## 13. Production deployment to AWS Lambda

This section replaces cloudflared + your laptop with a real AWS Lambda function. Once deployed, the Named Credential points at the Lambda Function URL instead of the tunnel, and the server runs in your AWS account with an IAM-scoped role talking directly to Bedrock.

### 13.1 Why Lambda + Function URL

- Free public HTTPS endpoint — no API Gateway, no ALB, no custom domain required for a POC.
- Pay per invocation. A chat utility bar with 100 users sending 20 messages/day costs single-digit dollars/month in compute (the dominant cost is Bedrock tokens).
- IAM execution role means no AWS access keys in env vars. The SDK picks up credentials automatically.
- Lambda → Bedrock traffic stays inside AWS — never touches the public internet.
- Same Express code runs locally (`npm run dev`) and on Lambda. The only new file is a 12-line wrapper.

### 13.2 Install the SAM CLI

```bash
brew install aws-sam-cli
sam --version
```

### 13.3 src/lambda.ts — the Lambda handler

A tiny wrapper around the same Express app. Lives in `src/` next to `index.ts`. Local dev still uses `index.ts`; Lambda imports this one.

```typescript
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
```

### 13.4 template.yaml — the SAM template

Defines the Lambda function, its public Function URL, and the IAM policy that lets it invoke Bedrock Claude models. Drop this in `server/` alongside `package.json`.

```yaml
AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31
Description: Claude Agent Server for Salesforce Utility Bar

Parameters:
  BedrockModelId:
    Type: String
    Default: us.anthropic.claude-sonnet-4-6
  AnthropicModel:
    Type: String
    Default: claude-sonnet-4-6
  ModelProvider:
    Type: String
    Default: bedrock
    AllowedValues: [bedrock, anthropic]

Globals:
  Function:
    Runtime: nodejs20.x
    MemorySize: 512
    Timeout: 60
    Architectures: [arm64]

Resources:
  ClaudeAgentFunction:
    Type: AWS::Serverless::Function
    Metadata:
      BuildMethod: makefile
    Properties:
      FunctionName: claude-sf-agent
      Handler: lambda.handler
      Environment:
        Variables:
          MODEL_PROVIDER: !Ref ModelProvider
          BEDROCK_MODEL_ID: !Ref BedrockModelId
          ANTHROPIC_MODEL: !Ref AnthropicModel
          NODE_OPTIONS: '--enable-source-maps'
      FunctionUrlConfig:
        AuthType: NONE
        Cors:
          AllowOrigins: ['*']
          AllowMethods: [GET, POST]
          AllowHeaders: ['content-type']
      Policies:
        - Statement:
            - Sid: BedrockInvoke
              Effect: Allow
              Action:
                - bedrock:InvokeModel
                - bedrock:InvokeModelWithResponseStream
              # Cross-region inference profiles route to multiple regions —
              # role must allow the underlying foundation models wherever they live.
              Resource:
                - arn:aws:bedrock:*::foundation-model/anthropic.claude-*
                - !Sub arn:aws:bedrock:*:${AWS::AccountId}:inference-profile/us.anthropic.claude-*
                - !Sub arn:aws:bedrock:*:${AWS::AccountId}:application-inference-profile/*

Outputs:
  FunctionUrl:
    Description: Public HTTPS endpoint
    Value: !GetAtt ClaudeAgentFunctionUrl.FunctionUrl
  FunctionArn:
    Description: Function ARN
    Value: !GetAtt ClaudeAgentFunction.Arn
```

Important details:

- `AuthType: NONE` is the POC setting. For production, switch to `AWS_IAM` and have Salesforce sign requests with AWS Sig v4 (configurable inside the Named Credential).
- `arm64` is ~20% cheaper than `x86_64` and runs Node.js natively.
- `MemorySize: 512` is plenty for the agent loop. Bump higher for faster cold starts; latency is dominated by Bedrock anyway.
- `Timeout: 60` covers multi-iteration tool loops. A typical chat turn is 2–5s; we leave headroom.
- The `bedrock:InvokeModel` resource ARNs scope the role to Anthropic Claude models only — least-privilege from day one.
- The wildcard region (`arn:aws:bedrock:*::...`) is required because `us.` inference profiles route across us-east-1, us-east-2, and us-west-2.

### 13.5 Makefile — SAM build hook

SAM invokes this Makefile target during `sam build`. It installs production deps and copies the compiled output into the deployment artifact.

```makefile
.PHONY: build-ClaudeAgentFunction

# SAM invokes this target during `sam build` to assemble the Lambda package.
# ARTIFACTS_DIR is provided by SAM; we put exactly what Lambda needs into it.
#
# NOTE: SAM's CopySource step copies node_modules but doesn't preserve symlinks
# (Python's shutil.copytree default). That breaks .bin/tsc and other binaries.
# We force a clean install here to get working symlinks back.
build-ClaudeAgentFunction:
	rm -rf node_modules
	npm ci
	npm run build
	cp -R dist/. $(ARTIFACTS_DIR)/
	cp package.json package-lock.json $(ARTIFACTS_DIR)/
	cd $(ARTIFACTS_DIR) && npm ci --omit=dev --no-audit --no-fund
```

> `\t` is a literal tab character — Makefile syntax requires tabs, not spaces.

### 13.6 First-time deploy (guided)

```bash
cd server
npm install
npm run deploy:guided
```

SAM will prompt for stack name (e.g. `claude-sf-agent`), AWS Region (us-east-1), parameter overrides, and capabilities. Accept the IAM capability confirmation. SAM writes its choices to `samconfig.toml` so future deploys can use:

```bash
npm run deploy
```

### 13.7 Output — grab the Function URL

At the end of a successful deploy, you'll see:

```text
Outputs
Key                 FunctionUrl
Description         Public HTTPS endpoint
Value               https://abc123xyz.lambda-url.us-east-1.on.aws/

Key                 FunctionArn
Description         Function ARN
Value               arn:aws:lambda:us-east-1:449902674327:function:claude-sf-agent
```

Copy the FunctionUrl value.

### 13.8 Update the Salesforce Named Credential

Edit `force-app/main/default/namedCredentials/Claude_Agent_Server.namedCredential-meta.xml` — replace `<endpoint>` with the Function URL (drop the trailing slash):

```xml
<endpoint>https://abc123xyz.lambda-url.us-east-1.on.aws</endpoint>
```

Redeploy just that file:

```bash
cd cld-util-bar
sf project deploy start -o cld-util --ignore-conflicts \
  -m NamedCredential:Claude_Agent_Server
```

### 13.9 Smoke-test the deployed endpoint

```bash
# Direct test
curl https://abc123xyz.lambda-url.us-east-1.on.aws/health
# Expected: {"status":"ok"}

curl -X POST https://abc123xyz.lambda-url.us-east-1.on.aws/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"Reply with one word: connected","context":{}}'
```

Then test from Salesforce — log in as one of your test users, open the utility bar, and send a message. The latency footer should show response times slightly higher than local (network hop to AWS instead of laptop) but still under 3s for Sonnet 4.6.

### 13.10 Tear down cloudflared

Once the Lambda endpoint is in the Named Credential and traffic flows through it:

- Stop the cloudflared process (Ctrl-C in its terminal).
- Stop the local Express server (`npm run dev`). You can still run it for local debugging — it just isn't in the production path anymore.
- Optional: remove the cloudflared brew install if you don't need ad-hoc tunnels.

### 13.11 Hardening for production

Things to address before this goes to real users:

- Switch Function URL `AuthType` to `AWS_IAM`. Configure the Named Credential with `AwsSv4` protocol so Salesforce signs each callout. This stops anyone with the URL from invoking your function.
- Replace the in-memory session store with DynamoDB (single-table design, TTL on rows). Otherwise conversations evaporate every time Lambda scales down.
- Wire real Salesforce tool callbacks using user session tokens (Section 3, Option B). The current mocked tools are fine for showing role-aware behavior, but they don't read or write real data.
- Add a CloudWatch alarm on Lambda 5XX errors. Surface them in your team's on-call channel.
- Configure Bedrock provisioned throughput if you expect sustained traffic > 10 req/s — it's cheaper at scale than on-demand.
- Tighten the `bedrock:InvokeModel` ARN to the specific model ARNs you use, not the wildcard `anthropic.claude-*`.

---

## 14. Operational notes

### Tunnel URL refresh

Every time cloudflared restarts, the URL changes. To update:

1. Edit `force-app/main/default/namedCredentials/Claude_Agent_Server.namedCredential-meta.xml` and replace the `<endpoint>` value.
2. Run: `sf project deploy start -o cld-util -m NamedCredential:Claude_Agent_Server --ignore-conflicts`.

Or skip the deploy and update the Named Credential directly in Setup → Named Credentials → Claude_Agent_Server → Edit.

### Rotating the Anthropic API key

1. Go to [https://console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) and delete the old key.
2. Create a new key. Copy it immediately.
3. Edit `server/.env`, replace `ANTHROPIC_API_KEY=...`
4. Restart the server (Ctrl-C, then `npm run dev`).

### AWS credentials

Credentials live in `~/.aws/credentials`. The AWS SDK reads them automatically when `MODEL_PROVIDER=bedrock`. For Lambda, the execution IAM role replaces static credentials entirely.

### Where to go from here

- Wire real Salesforce REST callbacks in `tools.ts` (using user session tokens — Option B from Section 3).
- Move sessions to DynamoDB so conversations survive Lambda cold starts.
- Add streaming responses for snappier UX — Apex doesn't support SSE natively but you can long-poll.
- Expand skills as roles evolve. The format is intentionally short markdown so tuning a role is just editing one file.
- Add a CPQ Admin capability bundle (mapping from the `SteelBrickCPQAdmin` permission set) for users who manage Product2 / price rule master data.
- Add workspace-scoped Anthropic API keys + AWS Secrets Manager storage when migrating to a shared enterprise deployment.

---

*Generated from `SETUP_GUIDE.md` via `scripts/generate_docx.py`.*
