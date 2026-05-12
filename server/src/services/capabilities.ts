import { readFileSync } from 'fs';
import { join } from 'path';

export interface Capability {
    key: string;
    role: string;
    description: string;
    tools: string[];           // tool names, or ['*'] for all
    allowedObjects: string[];  // SOQL/read scope, or ['*']
    writableObjects: string[]; // DML scope, or ['*']
    skillPrompt: string;       // role-specific prompt addendum
}

const SKILL_DIR = join(__dirname, '..', 'skills');
const loadSkill = (name: string): string => readFileSync(join(SKILL_DIR, `${name}.md`), 'utf-8');

// ─────────────────────────────────────────────────────────────
// Object groupings (kept here so role bundles read clearly)
// ─────────────────────────────────────────────────────────────

const SALES_OBJECTS = [
    'Account', 'Contact', 'Opportunity', 'OpportunityLineItem',
    'Task', 'Event', 'Lead',
    'SBQQ__Quote__c', 'SBQQ__QuoteLine__c', 'SBQQ__QuoteLineGroup__c',
    'sbaa__Approval__c',
];

const FINANCE_OBJECTS = [
    'Account', 'Opportunity',
    'Order', 'OrderItem', 'Contract',
    'SBQQ__Quote__c', 'SBQQ__QuoteLine__c',
    'Product2', 'PricebookEntry', 'Pricebook2',
    'Task',
];

const CPQ_OBJECTS = [
    'Account', 'Opportunity',
    'Product2', 'PricebookEntry', 'Pricebook2',
    'SBQQ__Quote__c', 'SBQQ__QuoteLine__c', 'SBQQ__QuoteLineGroup__c',
    'SBQQ__ProductOption__c', 'SBQQ__PriceRule__c', 'SBQQ__PriceCondition__c',
    'sbaa__Approval__c', 'sbaa__ApprovalRule__c',
    'Task',
];

const CS_OBJECTS = [
    'Account', 'Contact', 'Case', 'CaseComment',
    'Order', 'OrderItem', 'Asset', 'Contract',
    'Knowledge__kav',
    'Task', 'Event',
];

// ─────────────────────────────────────────────────────────────
// Role bundles
// ─────────────────────────────────────────────────────────────

export const CAPABILITIES: Record<string, Capability> = {
    operations: {
        key: 'operations',
        role: 'Operations',
        description: 'Data hygiene, system diagnostics, reporting',
        tools: ['query_salesforce', 'get_record_details', 'create_task', 'search_knowledge'],
        allowedObjects: ['*'],
        writableObjects: ['Task'],
        skillPrompt: loadSkill('operations'),
    },

    admin: {
        key: 'admin',
        role: 'System Administrator',
        description: 'Full org administration',
        tools: ['*'],
        allowedObjects: ['*'],
        writableObjects: ['*'],
        skillPrompt: loadSkill('admin'),
    },

    sales: {
        key: 'sales',
        role: 'Sales',
        description: 'Sales rep / AE — own pipeline, submit quotes',
        tools: [
            'query_salesforce', 'get_record_details', 'create_task',
            'update_record', 'submit_for_approval', 'search_knowledge',
        ],
        allowedObjects: SALES_OBJECTS,
        writableObjects: ['Task', 'Event', 'Opportunity', 'SBQQ__Quote__c'],
        skillPrompt: loadSkill('sales'),
    },

    'sales-manager': {
        key: 'sales-manager',
        role: 'Sales Manager',
        description: 'Team pipeline visibility, quote approvals',
        tools: [
            'query_salesforce', 'get_record_details', 'create_task',
            'update_record', 'submit_for_approval', 'approve_record', 'search_knowledge',
        ],
        allowedObjects: SALES_OBJECTS,
        writableObjects: ['Task', 'Event', 'Opportunity', 'SBQQ__Quote__c'],
        skillPrompt: loadSkill('sales-manager'),
    },

    finance: {
        key: 'finance',
        role: 'Finance',
        description: 'Billing, orders, financial-discretion approvals',
        tools: [
            'query_salesforce', 'get_record_details', 'create_task',
            'update_record', 'approve_record', 'search_knowledge',
        ],
        allowedObjects: FINANCE_OBJECTS,
        writableObjects: ['Order', 'OrderItem', 'Task'],
        skillPrompt: loadSkill('finance'),
    },

    'deal-management': {
        key: 'deal-management',
        role: 'Deal Management',
        description: 'CPQ deal desk — pricing exceptions, quote restructuring',
        tools: [
            'query_salesforce', 'get_record_details', 'create_task',
            'create_record', 'update_record',
            'submit_for_approval', 'approve_record', 'search_knowledge',
        ],
        allowedObjects: CPQ_OBJECTS,
        writableObjects: [
            'SBQQ__Quote__c', 'SBQQ__QuoteLine__c', 'SBQQ__QuoteLineGroup__c',
            'sbaa__Approval__c', 'Task',
        ],
        skillPrompt: loadSkill('deal-management'),
    },

    'customer-success': {
        key: 'customer-success',
        role: 'Customer Success',
        description: 'CSM — accounts, cases, renewals',
        tools: [
            'query_salesforce', 'get_record_details', 'create_task',
            'create_record', 'update_record', 'search_knowledge',
        ],
        allowedObjects: CS_OBJECTS,
        writableObjects: ['Case', 'Task', 'Contact', 'Event'],
        skillPrompt: loadSkill('customer-success'),
    },

    'customer-success-manager': {
        key: 'customer-success-manager',
        role: 'Customer Success Manager',
        description: 'CS team management, SLA oversight, escalations',
        tools: [
            'query_salesforce', 'get_record_details', 'create_task',
            'create_record', 'update_record', 'approve_record', 'search_knowledge',
        ],
        allowedObjects: CS_OBJECTS,
        writableObjects: ['Case', 'Task', 'Contact', 'Account', 'Event'],
        skillPrompt: loadSkill('customer-success-manager'),
    },
};

// ─────────────────────────────────────────────────────────────
// Resolver: map Salesforce profile / permission set names → capability
// Accepts loose casing and common synonyms. Permission sets win over profiles.
// ─────────────────────────────────────────────────────────────

const ALIASES: Record<string, string> = {
    // admin
    'system administrator': 'admin',
    'admin': 'admin',
    'salesforce administrator': 'admin',

    // operations
    'operations': 'operations',
    'ops': 'operations',
    'revops': 'operations',
    'rev ops': 'operations',

    // sales
    'sales': 'sales',
    'sales user': 'sales',
    'standard user': 'sales',
    'account executive': 'sales',
    'ae': 'sales',
    'sdr': 'sales',

    // sales manager
    'sales manager': 'sales-manager',
    'sales-manager': 'sales-manager',

    // finance
    'finance': 'finance',
    'finance user': 'finance',
    'accounting': 'finance',

    // deal management
    'deal management': 'deal-management',
    'deal-management': 'deal-management',
    'deal desk': 'deal-management',
    'cpq user': 'deal-management',

    // customer success
    'customer success': 'customer-success',
    'customer-success': 'customer-success',
    'csm': 'customer-success',

    // cs manager
    'customer success manager': 'customer-success-manager',
    'manager customer success': 'customer-success-manager',
    'cs manager': 'customer-success-manager',
};

/**
 * Normalize a Salesforce profile or permission-set name into an alias-table key.
 * Handles: "Agent_" prefix, underscores/hyphens, casing.
 *   "Agent_Sales_Manager" → "sales manager"
 *   "Sales-Manager"       → "sales manager"
 *   "Sales Manager"       → "sales manager"
 */
function normalizeName(s: string): string {
    return s
        .toLowerCase()
        .trim()
        .replace(/^agent[_\-\s]+/, '')
        .replace(/[_\-]+/g, ' ');
}

export function resolveCapability(
    profileName?: string,
    _permissionSets: string[] = [],
): Capability {
    // Profile is the source of truth for capability. Permission sets are
    // accepted for forward-compat but intentionally not consulted here.
    if (profileName) {
        const key = ALIASES[normalizeName(profileName)];
        if (key && CAPABILITIES[key]) return CAPABILITIES[key];
    }
    // Safe default — narrowest meaningful access
    return CAPABILITIES.sales;
}

// ─────────────────────────────────────────────────────────────
// Enforcement helpers — Layer 3 of defense-in-depth
// ─────────────────────────────────────────────────────────────

export function isToolAllowed(cap: Capability, toolName: string): boolean {
    return cap.tools.includes('*') || cap.tools.includes(toolName);
}

export function isObjectReadable(cap: Capability, objectApiName: string): boolean {
    return cap.allowedObjects.includes('*') || cap.allowedObjects.includes(objectApiName);
}

export function isObjectWritable(cap: Capability, objectApiName: string): boolean {
    return cap.writableObjects.includes('*') || cap.writableObjects.includes(objectApiName);
}

/**
 * Best-effort SOQL object extraction. Doesn't handle subqueries or aliasing —
 * those go through Layer 4 (Salesforce's own permissions on the API call).
 */
export function extractObjectFromSOQL(soql: string): string | null {
    const match = soql.match(/\bFROM\s+([A-Za-z_][\w_]*)/i);
    return match ? match[1] : null;
}
