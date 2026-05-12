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
        'Use them proactively when the user asks about specific data you don\'t already have.',
        'When presenting query results, highlight what is most relevant to the user\'s question.',
    );

    return lines.join('\n');
}
