# Claude Utility Bar — Agent Runbook

**Audience:** An autonomous Claude agent setting up the Salesforce Utility Bar Claude Agent project in a Salesforce sandbox at an enterprise. This file is a self-contained execution plan — you should be able to follow it end-to-end without reading any other document.

**Sibling docs:**
- `SETUP_GUIDE.docx` — human-readable narrative version with architecture diagrams.
- This file — operational steps, decision points, validation checks. Use this.

---

## What this builds

A Lightning Web Component in the Salesforce utility bar that chats with Claude. Backend is a Node.js Express server that runs an agentic tool loop. Capabilities are gated by the calling user's Salesforce profile via a role-bundle resolver.

Two deployment paths:

| Path | Where the server runs | Model backend | AWS needed? |
|---|---|---|---|
| **A — Local** | User's laptop, exposed via Cloudflared | Anthropic API (`api.anthropic.com`) | No |
| **B — Cloud** | AWS Lambda Function URL | Amazon Bedrock | Yes |

Sections 1–6 are common to both. Section 7 is Path A. Section 8 is Path B. Section 9 verifies whichever you picked.

---

## 0. Preflight

Before running anything, confirm with the operator or by inspecting the environment:

### Required regardless of path
- macOS or Linux dev machine
- Node.js 20+ (`node --version`)
- npm (`npm --version`)
- Salesforce CLI (`sf --version`) — if missing: `npm install -g @salesforce/cli`
- A Salesforce **sandbox** to deploy into. Note its **org alias** (set via `sf org login web --instance-url https://test.salesforce.com --alias <alias>`).
- The operator's Salesforce email/login for the sandbox.

### Required for Path A only
- An **Anthropic API key** (`sk-ant-api03-...`). Created at https://console.anthropic.com → API Keys. Must have credits.
- `cloudflared` — install with `brew install cloudflared`.

### Required for Path B only
- AWS account with an IAM user that has `AdministratorAccess` (or equivalent SAM-deploy permissions).
- AWS CLI configured (`aws sts get-caller-identity` should return without error).
- AWS SAM CLI — install with `brew install aws-sam-cli`.
- **Bedrock model access** for Claude. Verify by checking the Bedrock Playground in the AWS Console, region `us-east-1`. First-time use triggers an Anthropic use-case form.

### Decision

Ask the operator which path. If they don't know, default to **Path A** — it's faster to validate and doesn't require AWS provisioning.

---

## 1. Project directory layout

The project lives in two parallel directories:

```
<project root>/
├── server/                              Node.js Express + Lambda code
│   ├── src/
│   │   ├── index.ts                     local dev entry (npm run dev)
│   │   ├── lambda.ts                    AWS Lambda entry
│   │   ├── routes/{chat,provider}.ts
│   │   ├── services/{modelClient,sessionStore,tools,capabilities}.ts
│   │   ├── prompts/system.ts
│   │   └── skills/*.md                  8 role-specific skill prompts
│   ├── package.json
│   ├── tsconfig.json
│   ├── template.yaml                    SAM template (Path B)
│   ├── Makefile                         SAM build hook (Path B)
│   ├── .env                             local secrets (gitignored)
│   └── .env.example
│
└── cld-util-bar/                        SFDX project (or rename to match sandbox)
    └── force-app/main/default/
        ├── classes/ClaudeAgentController.cls
        ├── lwc/claudeAgentPanel/
        ├── namedCredentials/Claude_Agent_Server.namedCredential-meta.xml
        ├── profiles/                    8 Agent_*.profile-meta.xml
        └── permissionsets/              Agent_Baseline.permissionset-meta.xml + 8 others
```

If the operator already has the project checked out, use it. Otherwise, create the files from the contents in Section 10 (Code reference) of this runbook.

---

## 2. Salesforce sandbox authentication

```bash
# If not already authed
sf org login web --instance-url https://test.salesforce.com --alias <SANDBOX_ALIAS>

# Verify
sf org display -o <SANDBOX_ALIAS>
```

The alias `<SANDBOX_ALIAS>` is what you'll pass to every subsequent `sf` command. In the source project I used `cld-util` — substitute your own.

---

## 3. Confirm prerequisite Salesforce packages

This project assumes Salesforce CPQ + Advanced Approvals are installed (so the SOQL targets like `SBQQ__Quote__c` and `sbaa__Approval__c` exist). Check:

```bash
sf data query -o <SANDBOX_ALIAS> -q "SELECT NamespacePrefix FROM Organization LIMIT 1"
# Then:
sf data query -o <SANDBOX_ALIAS> -q "SELECT Name FROM PermissionSet WHERE NamespacePrefix IN ('SBQQ','sbaa')"
```

Expected: rows for `SteelBrickCPQUser`, `SteelBrickCPQAdmin`, `AdvancedApprovalsUser`, `AdvancedApprovalsAdmin`.

If those packages aren't installed in this sandbox, the project still deploys but:
- The user creation Apex (Section 5) will skip CPQ/AA permission set assignments — modify the SOQL `WHERE` clause to drop them, or accept the partial failures.
- Tool definitions targeting `SBQQ__*` will return permission errors when invoked. Mock tool handlers don't actually hit Salesforce so this is silent for the POC.

---

## 4. Deploy Salesforce metadata

```bash
cd <project root>/cld-util-bar
sf project deploy start -o <SANDBOX_ALIAS> --ignore-conflicts
```

Expected output: `Status: Succeeded`, with components like `ClaudeAgentController`, `claudeAgentPanel`, `Claude_Agent_Server`, 8 `Agent_*` profiles, and the `Agent_Baseline` permission set.

If it fails:
- **NamedCredential parse error** — the comment in the XML must not contain `--` (XML rule). Remove dashes.
- **Profile element invalid** — Profile XML changed; verify the file has `<custom>true</custom>` and `<userLicense>Salesforce</userLicense>` only (no `<name>` tag).
- **Permission set application reference invalid** — confirm `standard__LightningSales` is the correct app developer name in your sandbox. Standard apps sometimes have different names in older orgs.

---

## 5. Create test users

Run the user-creation Apex script. Save it as `/tmp/create-users.apex`:

```apex
// 1. Profile IDs
Map<String, Id> profileIds = new Map<String, Id>();
for (Profile p : [SELECT Id, Name FROM Profile WHERE Name LIKE 'Agent_%']) {
    profileIds.put(p.Name, p.Id);
}

// 2. Feature permission sets (skip if CPQ/AA aren't installed)
Map<String, Id> permSetIds = new Map<String, Id>();
for (PermissionSet ps : [
    SELECT Id, Name, NamespacePrefix FROM PermissionSet
    WHERE (NamespacePrefix = 'SBQQ' AND Name = 'SteelBrickCPQUser')
       OR (NamespacePrefix = 'sbaa' AND Name = 'AdvancedApprovalsUser')
]) {
    permSetIds.put(ps.NamespacePrefix + '.' + ps.Name, ps.Id);
}

// 3. PSLs
Map<String, Id> pslIds = new Map<String, Id>();
for (PermissionSetLicense psl : [
    SELECT Id, DeveloperName FROM PermissionSetLicense
    WHERE DeveloperName IN ('SalesforceCPQ_CPQStandardPerm','SalesforceCPQ_CPQAAPerm')
]) {
    pslIds.put(psl.DeveloperName, psl.Id);
}

// 4. User definitions — replace <OPERATOR_EMAIL> with the operator's actual gmail/email
String operatorEmail = '<OPERATOR_EMAIL>';
String unSuffix = '@<UNIQUE_SUFFIX>.demo';  // any unique suffix you control, e.g. ".cldagent.demo"

List<Map<String, String>> defs = new List<Map<String, String>>{
    new Map<String, String>{'fn'=>'Ops','ln'=>'Demo','un'=>'agent+ops'+unSuffix,'al'=>'opsdemo','pf'=>'Agent_Operations'},
    new Map<String, String>{'fn'=>'AgentAdm','ln'=>'Demo','un'=>'agent+adm'+unSuffix,'al'=>'admdemo','pf'=>'Agent_Admin'},
    new Map<String, String>{'fn'=>'Sales','ln'=>'Demo','un'=>'agent+sales'+unSuffix,'al'=>'salesdm','pf'=>'Agent_Sales'},
    new Map<String, String>{'fn'=>'SalesMgr','ln'=>'Demo','un'=>'agent+smgr'+unSuffix,'al'=>'smgrdem','pf'=>'Agent_Sales_Manager'},
    new Map<String, String>{'fn'=>'Finance','ln'=>'Demo','un'=>'agent+fin'+unSuffix,'al'=>'findemo','pf'=>'Agent_Finance'},
    new Map<String, String>{'fn'=>'DealMgmt','ln'=>'Demo','un'=>'agent+deal'+unSuffix,'al'=>'dealdem','pf'=>'Agent_Deal_Management'},
    new Map<String, String>{'fn'=>'CS','ln'=>'Demo','un'=>'agent+cs'+unSuffix,'al'=>'csdemo','pf'=>'Agent_Customer_Success'},
    new Map<String, String>{'fn'=>'CSMgr','ln'=>'Demo','un'=>'agent+csmgr'+unSuffix,'al'=>'csmdemo','pf'=>'Agent_Customer_Success_Manager'}
};

List<User> users = new List<User>();
for (Map<String, String> d : defs) {
    Id pid = profileIds.get(d.get('pf'));
    if (pid == null) continue;
    users.add(new User(
        FirstName=d.get('fn'), LastName=d.get('ln'),
        Username=d.get('un'), Email=operatorEmail,
        Alias=d.get('al'), ProfileId=pid,
        TimeZoneSidKey='America/Los_Angeles', LocaleSidKey='en_US',
        EmailEncodingKey='UTF-8', LanguageLocaleKey='en_US'
    ));
}

Database.DMLOptions dmo = new Database.DMLOptions();
dmo.EmailHeader.triggerUserEmail = false;
Database.insert(users, dmo);

// 5. PSLs
List<PermissionSetLicenseAssign> psls = new List<PermissionSetLicenseAssign>();
for (User u : users) {
    if (u.Id == null) continue;
    for (Id pslId : pslIds.values()) {
        psls.add(new PermissionSetLicenseAssign(AssigneeId=u.Id, PermissionSetLicenseId=pslId));
    }
}
Database.insert(psls, false);

// 6. CPQ + AA perm sets
List<PermissionSetAssignment> psas = new List<PermissionSetAssignment>();
for (User u : users) {
    if (u.Id == null) continue;
    for (Id psId : permSetIds.values()) {
        psas.add(new PermissionSetAssignment(AssigneeId=u.Id, PermissionSetId=psId));
    }
}
Database.insert(psas, false);

// 7. Agent_Baseline (Lightning UI + Sales app + Apex class access)
PermissionSet baseline = [SELECT Id FROM PermissionSet WHERE Name = 'Agent_Baseline' LIMIT 1];
List<PermissionSetAssignment> baselineAssigns = new List<PermissionSetAssignment>();
for (User u : users) {
    if (u.Id == null) continue;
    baselineAssigns.add(new PermissionSetAssignment(AssigneeId=u.Id, PermissionSetId=baseline.Id));
}
Database.insert(baselineAssigns, false);

System.debug('Created ' + users.size() + ' users.');
```

Substitute `<OPERATOR_EMAIL>` and `<UNIQUE_SUFFIX>` before running. Then:

```bash
sf apex run -o <SANDBOX_ALIAS> -f /tmp/create-users.apex
```

Set a shared password:

```apex
// /tmp/set-passwords.apex
String pwd = '<DEMO_PASSWORD>';   // must satisfy org password policy
for (User u : [SELECT Id FROM User WHERE Username LIKE 'agent+%@<UNIQUE_SUFFIX>.demo']) {
    System.setPassword(u.Id, pwd);
}
```

```bash
sf apex run -o <SANDBOX_ALIAS> -f /tmp/set-passwords.apex
```

---

## 6. Install server dependencies

```bash
cd <project root>/server
npm install
```

Verify the build works locally before going further:

```bash
npm run build
ls dist/lambda.js dist/skills/
```

`lambda.js` should exist and `dist/skills/` should contain 8 `.md` files.

---

## 7. Path A — Local Node server + Cloudflared

### 7.1 Configure `.env`

Create `<project root>/server/.env`:

```bash
PORT=3000
MODEL_PROVIDER=anthropic
ANTHROPIC_API_KEY=<OPERATOR_ANTHROPIC_KEY>
ANTHROPIC_MODEL=claude-sonnet-4-6
```

The operator should paste their key in directly. Never echo it back; write it with redaction (`****`).

### 7.2 Start the server

```bash
cd <project root>/server
npm run dev
```

Wait for: `Claude SF Agent server running on http://localhost:3000`. Verify:

```bash
curl http://localhost:3000/health
# → {"status":"ok"}

curl -X POST http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"Reply: connected","context":{}}'
# → {"reply":"connected","threadId":"...","meta":{"provider":"anthropic",...}}
```

If the chat call returns an auth error, the API key in `.env` isn't being loaded — most commonly because the shell has `ANTHROPIC_API_KEY=""` pre-set. The server's `dotenv.config({ override: true })` handles this; if it still fails, restart the server.

### 7.3 Start the Cloudflared tunnel

In a second terminal:

```bash
cloudflared tunnel --url http://localhost:3000
```

Look for: `Your quick Tunnel has been created!` followed by `https://*.trycloudflare.com`. **Save that URL** — it changes every time cloudflared restarts.

### 7.4 Point Salesforce at the tunnel

Edit `<project root>/cld-util-bar/force-app/main/default/namedCredentials/Claude_Agent_Server.namedCredential-meta.xml`. Replace the `<endpoint>` line with the tunnel URL (no trailing slash). Redeploy that one file:

```bash
cd <project root>/cld-util-bar
sf project deploy start -o <SANDBOX_ALIAS> --ignore-conflicts \
  -m NamedCredential:Claude_Agent_Server
```

### 7.5 Verify

Save `/tmp/test-callout.apex`:

```apex
String payload = JSON.serialize(new Map<String, Object>{
    'message' => 'Reply: salesforce to local connected',
    'context' => new Map<String, Object>(),
    'threadId' => null
});
System.debug(ClaudeAgentController.sendMessage(payload));
```

Run:

```bash
sf apex run -o <SANDBOX_ALIAS> -f /tmp/test-callout.apex
```

Expected: JSON `reply` field with the requested text. `meta.provider` should be `anthropic`. `meta.capability` should be `admin` (you're running as the operator's admin user).

**Done with Path A.** Skip to Section 9 for end-user verification.

---

## 8. Path B — AWS Lambda + Bedrock

### 8.1 Confirm AWS prereqs

```bash
aws sts get-caller-identity   # returns ARN — confirm it's an admin user
aws bedrock-runtime converse \
  --model-id us.anthropic.claude-sonnet-4-6 \
  --messages '[{"role":"user","content":[{"text":"Reply: connected"}]}]' \
  --inference-config '{"maxTokens":50}' \
  --region us-east-1
```

If the second call fails with `AccessDeniedException`, Bedrock model access isn't granted yet. Open the Bedrock Playground in the AWS Console (region `us-east-1`), pick a Claude model, fill out the Anthropic use-case form when prompted. Wait a few minutes and retry.

### 8.2 Deploy

```bash
cd <project root>/server
sam --version   # if missing, brew install aws-sam-cli
npm run deploy:guided
```

Answer prompts:
- Stack name: `claude-sf-agent` (or any unique name)
- AWS Region: `us-east-1`
- Accept defaults for `BedrockModelId`, `AnthropicModel`, `ModelProvider` (or override if needed)
- Confirm changes: y
- Allow IAM role creation: y
- Disable rollback: y (easier debugging during POC)
- Function URL no auth: y (POC — switch to AWS_IAM for production)
- Save to samconfig.toml: y

Future deploys: just `npm run deploy`.

### 8.3 Capture the Function URL

```bash
aws cloudformation describe-stacks \
  --stack-name claude-sf-agent \
  --region us-east-1 \
  --query 'Stacks[0].Outputs[?OutputKey==`FunctionUrl`].OutputValue' \
  --output text
```

Strip the trailing `/`. Save the URL.

### 8.4 Smoke-test the Lambda directly

```bash
LAMBDA_URL="<paste URL here, no trailing slash>"

curl $LAMBDA_URL/health
# → {"status":"ok"}

curl $LAMBDA_URL/api/provider
# → {"provider":"bedrock","model":"us.anthropic.claude-sonnet-4-6","available":[...]}

curl -X POST $LAMBDA_URL/api/chat \
  -H "Content-Type: application/json" \
  -d '{"message":"Reply: lambda live","context":{"profileName":"Agent_Sales"}}'
# → reply + meta with capability=sales, provider=bedrock
```

If the chat call returns `Bedrock access denied`, the Lambda execution role can't reach the inference profile. The IAM policy in `template.yaml` should allow `arn:aws:bedrock:*::foundation-model/anthropic.claude-*` and `arn:aws:bedrock:*:${AWS::AccountId}:inference-profile/us.anthropic.claude-*`. If yours is missing the `*` wildcards on region, redeploy after fixing.

### 8.5 Point Salesforce at the Lambda

Edit `<project root>/cld-util-bar/force-app/main/default/namedCredentials/Claude_Agent_Server.namedCredential-meta.xml`. Set `<endpoint>` to `$LAMBDA_URL` (no trailing slash). Redeploy:

```bash
cd <project root>/cld-util-bar
sf project deploy start -o <SANDBOX_ALIAS> --ignore-conflicts \
  -m NamedCredential:Claude_Agent_Server
```

### 8.6 Verify Salesforce → Lambda → Bedrock

Same `/tmp/test-callout.apex` as Section 7.5. Run:

```bash
sf apex run -o <SANDBOX_ALIAS> -f /tmp/test-callout.apex
```

`meta.provider` should now be `bedrock`. Latency typically 1-3 seconds.

### 8.7 Tail Lambda logs (for troubleshooting)

```bash
sam logs --stack-name claude-sf-agent --name ClaudeAgentFunction --tail
# Or:
aws logs tail /aws/lambda/claude-sf-agent --follow
```

---

## 9. End-user verification (both paths)

Have the operator (or you, via `sf org open --target-org <SANDBOX_ALIAS> --target-username <test-user>`) log into Salesforce as one of the test users.

Add the LWC to a Lightning app's utility bar if not already done:
1. Setup → App Manager → Sales (or any app) → Edit
2. Utility Items → Add Utility Item → `claudeAgentPanel`
3. Save

Then test role-aware behavior:
- As `agent+sales@<suffix>.demo`: ask "Query Product2 records: SELECT Id, Name FROM Product2 LIMIT 5". Agent should refuse with a Sales-style explanation.
- As `agent+deal@<suffix>.demo`: ask the same question. Agent should run it (returns mock data: Acme Corp, Globex Corp).

Click the provider badge in the LWC header to toggle Anthropic ↔ Bedrock (Path B only — Path A only has Anthropic configured by default).

---

## 10. Code reference

If the project files aren't already in the operator's repo, create them with these contents. Every file path is relative to `<project root>/`.

### 10.1 `server/package.json`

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

### 10.2 `server/tsconfig.json`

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

### 10.3 `server/.env.example`

```
PORT=3000
MODEL_PROVIDER=anthropic

ANTHROPIC_API_KEY=your_key_here
ANTHROPIC_MODEL=claude-sonnet-4-6

AWS_REGION=us-east-1
BEDROCK_MODEL_ID=us.anthropic.claude-sonnet-4-6
```

### 10.4 `server/.gitignore`

```
node_modules/
dist/
.env
*.log
.aws-sam/
samconfig.toml
```

### 10.5 `server/src/index.ts`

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

### 10.6 `server/src/lambda.ts`

```typescript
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

export const handler = serverlessExpress({ app });
```

### 10.7 `server/src/services/modelClient.ts`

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
            ? 'bedrock' : 'anthropic';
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
                toolUse: {
                    toolUseId: block.id, name: block.name,
                    input: block.input as unknown as never,
                },
            });
            else if (block.type === 'tool_result') {
                const t = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
                content.push({
                    toolResult: {
                        toolUseId: block.tool_use_id,
                        content: [{ text: t }],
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
                type: 'tool_use', id: block.toolUse.toolUseId!,
                name: block.toolUse.name!, input: block.toolUse.input,
            } as Anthropic.ToolUseBlock);
        }
    }
    const stopReasonMap: Record<string, Anthropic.Message['stop_reason']> = {
        end_turn: 'end_turn', tool_use: 'tool_use',
        max_tokens: 'max_tokens', stop_sequence: 'stop_sequence',
    };
    return {
        id: `bedrock-${Date.now()}`,
        type: 'message', role: 'assistant', content: blocks,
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

### 10.8 Other server source files

For brevity, the remaining server files (`sessionStore.ts`, `tools.ts`, `capabilities.ts`, `prompts/system.ts`, `routes/chat.ts`, `routes/provider.ts`, `skills/*.md`) are in the source project at `<project root>/server/src/`. Copy them as-is — none of them have customer-specific configuration. If you don't have the source project, refer to the matching sections in `SETUP_GUIDE.docx` (sections 7.7–7.11 and 10.2 for the skills).

### 10.9 `server/template.yaml` (Path B only)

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

### 10.10 `server/Makefile` (Path B only)

Use TAB characters for indentation, not spaces (Make requires it).

```makefile
.PHONY: build-ClaudeAgentFunction

build-ClaudeAgentFunction:
	rm -rf node_modules
	npm ci
	npm run build
	cp -R dist/. $(ARTIFACTS_DIR)/
	cp package.json package-lock.json $(ARTIFACTS_DIR)/
	cd $(ARTIFACTS_DIR) && npm ci --omit=dev --no-audit --no-fund
```

### 10.11 Salesforce metadata files

- `cld-util-bar/force-app/main/default/classes/ClaudeAgentController.cls` and `.cls-meta.xml`
- `cld-util-bar/force-app/main/default/lwc/claudeAgentPanel/*` (html/js/css/js-meta.xml)
- `cld-util-bar/force-app/main/default/namedCredentials/Claude_Agent_Server.namedCredential-meta.xml`
- 8 profiles in `cld-util-bar/force-app/main/default/profiles/Agent_*.profile-meta.xml`
- 9 permission sets in `cld-util-bar/force-app/main/default/permissionsets/Agent_*.permissionset-meta.xml`

All file contents are reproduced verbatim in `SETUP_GUIDE.docx` sections 9.2–9.4 (Apex, LWC, Named Credential), 11.1 (profiles), 11.2 (Agent_Baseline permission set). If the operator already has the source project checked out, use those files directly — there's no per-org customization required (the Named Credential endpoint is the only value that varies, and that's set at runtime in step 7.4 or 8.5).

---

## 11. Common pitfalls

| Symptom | Cause | Fix |
|---|---|---|
| `npm install` says "up to date" but `tsc` fails with "Cannot find module '../lib/tsc.js'" during `sam build` | SAM's CopySource broke node_modules symlinks | The `rm -rf node_modules; npm ci` lines in `Makefile` recover from this. Ensure your Makefile matches Section 10.10. |
| Salesforce returns `Could not resolve authentication method` from Anthropic | `ANTHROPIC_API_KEY` is empty in the shell (Claude Desktop sets it to `""`) | `dotenv.config({ override: true })` in `src/index.ts` fixes this. Restart `npm run dev`. |
| Salesforce metadata deploy fails on NamedCredential with `name invalid at this location` | Older API version expected a `<name>` tag; newer doesn't | Remove the `<name>` element from the XML. Name comes from filename. |
| Salesforce metadata deploy fails on NamedCredential XML parse with `--` not permitted | XML comments cannot contain `--` | Strip `--` from any `<!-- ... -->` comments. |
| LWC deploy fails: `supportedFormFactors` invalid for `lightning__UtilityBar` | The tag isn't allowed for utility bar targets | Remove the `<targetConfigs>` block entirely from `claudeAgentPanel.js-meta.xml`. |
| Lambda returns `Bedrock access denied` even though model access was granted in Console | IAM policy is region-locked, but inference profile routes cross-region | Use wildcard region `arn:aws:bedrock:*::foundation-model/anthropic.claude-*` in template policy. Redeploy. |
| `sam deploy` fails: `User is not authorized to perform: cloudformation:CreateChangeSet` | IAM user lacks CloudFormation/IAM/Lambda/S3 permissions | Attach `AdministratorAccess` to the IAM user (or the specific managed policies SAM needs). |
| Cloudflared tunnel URL works once, then DNS fails | New trycloudflare URLs take 30-60s to propagate to your local DNS resolver | Use `--resolve` flag with `curl`, or just wait. Salesforce uses public DNS and is unaffected. |
| User created via Apex but can't see anything in Salesforce UI | Profile is too minimal — only API access | Assign `Agent_Baseline` permission set, which grants Lightning UI, Sales app, Apex class, and read on standard objects. |

---

## 12. Cleanup (after a sandbox refresh or POC end)

### Path A
- Stop `npm run dev` (Ctrl-C in terminal 1).
- Stop `cloudflared tunnel` (Ctrl-C in terminal 2).
- Rotate the Anthropic API key at https://console.anthropic.com → Settings → API Keys → Delete.

### Path B
```bash
cd <project root>/server
sam delete --stack-name claude-sf-agent --region us-east-1
```

That deletes the Lambda, Function URL, and IAM role. The SAM-managed S3 bucket is retained by default.

### Both
- (Optional) Delete the 8 test users in Salesforce, or simply leave them deactivated for the next demo.
- Rotate any passwords set via `System.setPassword`.

---

## 13. Reporting outcome

When done, report to the operator:

- Which path was deployed (A or B).
- The endpoint URL (Cloudflared trycloudflare URL or Lambda Function URL).
- Confirmation that `sf apex run` of the test callout returned a 200 with a sensible `reply` and the expected `meta.provider`.
- Any pitfalls encountered (so this runbook can be updated).
- Test user credentials (or note that they share `<DEMO_PASSWORD>`).
- Which Lightning app(s) had the LWC added to the utility bar.
