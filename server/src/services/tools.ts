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
                subject: { type: 'string', description: 'Task subject line' },
                relatedToId: { type: 'string', description: 'Record ID to relate the task to (WhatId)' },
                dueDate: { type: 'string', description: 'Due date in YYYY-MM-DD format' },
                description: { type: 'string', description: 'Optional task description / notes' },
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
                objectApiName: { type: 'string', description: 'API name of the object to create' },
                fields: { type: 'object', description: 'Field name/value pairs', additionalProperties: true },
            },
            required: ['objectApiName', 'fields'],
        },
    },
    {
        name: 'update_record',
        description: 'Update field values on an existing Salesforce record. Always confirm with the user before calling.',
        input_schema: {
            type: 'object' as const,
            properties: {
                recordId: { type: 'string', description: 'Record ID to update' },
                objectApiName: { type: 'string', description: 'API name of the object' },
                fields: { type: 'object', description: 'Field name/value pairs to update', additionalProperties: true },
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
                recordId: { type: 'string', description: 'Record being submitted (typically SBQQ__Quote__c Id)' },
                comments: { type: 'string', description: 'Submitter comments for the approver' },
            },
            required: ['recordId'],
        },
    },
    {
        name: 'approve_record',
        description: 'Approve a pending Advanced Approvals record. Requires the caller to be the assigned approver.',
        input_schema: {
            type: 'object' as const,
            properties: {
                approvalId: { type: 'string', description: 'sbaa__Approval__c record Id' },
                comments: { type: 'string', description: 'Approval comments' },
            },
            required: ['approvalId'],
        },
    },
    {
        name: 'search_knowledge',
        description: 'Search Salesforce Knowledge articles for documentation, troubleshooting, or policy.',
        input_schema: {
            type: 'object' as const,
            properties: {
                query: { type: 'string', description: 'Free-text search query' },
                limit: { type: 'number', description: 'Max results to return (default 5)' },
            },
            required: ['query'],
        },
    },
];

/**
 * POC: mock handlers. Replace each with a real SF REST API callout
 * scoped to the user's session token in production.
 */
export async function executeTool(name: string, input: Record<string, unknown>): Promise<string> {
    switch (name) {
        case 'query_salesforce':
            return JSON.stringify({
                records: [
                    { Id: '0010000000001AAA', Name: 'Acme Corp', AnnualRevenue: 5_000_000 },
                    { Id: '0010000000002BBB', Name: 'Globex Corp', AnnualRevenue: 12_000_000 },
                ],
                totalSize: 2,
                done: true,
                _poc: 'mock — wire SF REST API',
            });

        case 'get_record_details':
            return JSON.stringify({
                Id: input.recordId,
                Name: 'Sample Record',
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
                success: true,
                recordId: input.recordId,
                updatedFields: Object.keys((input.fields ?? {}) as Record<string, unknown>),
                _poc: 'mock',
            });

        case 'submit_for_approval':
            return JSON.stringify({
                success: true,
                approvalId: 'a0X0000000001AAA',
                status: 'Submitted',
                recordId: input.recordId,
                _poc: 'mock',
            });

        case 'approve_record':
            return JSON.stringify({
                success: true,
                approvalId: input.approvalId,
                status: 'Approved',
                _poc: 'mock',
            });

        case 'search_knowledge':
            return JSON.stringify({
                articles: [
                    { id: 'ka0000000001', title: 'How to handle non-standard discounts', summary: 'Process for routing exception pricing through Deal Desk.' },
                    { id: 'ka0000000002', title: 'CPQ quote approval matrix', summary: 'Discount thresholds by deal size and approver role.' },
                ],
                _poc: 'mock',
            });

        default:
            return JSON.stringify({ error: `Unknown tool: ${name}` });
    }
}
