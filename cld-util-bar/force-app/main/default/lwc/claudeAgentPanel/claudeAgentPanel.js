import { LightningElement, wire, track } from 'lwc';
import { CurrentPageReference } from 'lightning/navigation';
import sendMessage from '@salesforce/apex/ClaudeAgentController.sendMessage';
import getProvider from '@salesforce/apex/ClaudeAgentController.getProvider';
import setProviderApex from '@salesforce/apex/ClaudeAgentController.setProvider';

const PROVIDER_LABELS = {
    anthropic: 'Anthropic',
    bedrock: 'Bedrock',
};

export default class ClaudeAgentPanel extends LightningElement {
    @track messages = [];
    @track isLoading = false;
    @track isToggling = false;
    @track provider = 'anthropic';
    @track currentModel = '';

    inputText = '';
    threadId = null;
    currentRecordId = null;
    currentObjectApiName = null;

    @wire(CurrentPageReference)
    handlePageRef(pageRef) {
        this.currentRecordId = pageRef?.attributes?.recordId ?? null;
        this.currentObjectApiName = pageRef?.attributes?.objectApiName ?? null;
    }

    async connectedCallback() {
        this.threadId = sessionStorage.getItem('claudeAgentThreadId');
        await this.loadProvider();
    }

    async loadProvider() {
        try {
            const raw = await getProvider();
            const parsed = JSON.parse(raw);
            this.provider = parsed.provider;
            this.currentModel = parsed.model;
        } catch (err) {
            console.error('Failed to load provider:', err);
        }
    }

    get providerLabel() {
        return PROVIDER_LABELS[this.provider] ?? this.provider;
    }

    get providerBadgeClass() {
        return `provider-badge provider-${this.provider}`;
    }

    get isEmpty() {
        return this.messages.length === 0 && !this.isLoading;
    }

    get isSendDisabled() {
        return !this.inputText.trim() || this.isLoading;
    }

    handleInputChange(event) {
        this.inputText = event.target.value;
    }

    handleKeyDown(event) {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            this.handleSend();
        }
    }

    async handleToggleProvider() {
        if (this.isToggling) return;
        const next = this.provider === 'bedrock' ? 'anthropic' : 'bedrock';
        this.isToggling = true;
        try {
            const raw = await setProviderApex({ provider: next });
            const parsed = JSON.parse(raw);
            this.provider = parsed.provider;
            this.currentModel = parsed.model;
        } catch (err) {
            const msg = err?.body?.message ?? err?.message ?? 'Failed to switch provider.';
            this.addMessage('assistant', `⚠️ ${msg}`, null, true);
        } finally {
            this.isToggling = false;
        }
    }

    async handleSend() {
        const textarea = this.template.querySelector('textarea');
        const text = textarea.value.trim();
        if (!text || this.isLoading) return;

        textarea.value = '';
        this.inputText = '';

        this.addMessage('user', text, null, false);
        this.isLoading = true;

        try {
            const payload = JSON.stringify({
                message: text,
                context: {
                    recordId: this.currentRecordId,
                    objectApiName: this.currentObjectApiName,
                },
                threadId: this.threadId,
            });

            const raw = await sendMessage({ payload });
            const result = JSON.parse(raw);

            if (result.threadId) {
                this.threadId = result.threadId;
                sessionStorage.setItem('claudeAgentThreadId', this.threadId);
            }

            this.addMessage('assistant', result.reply ?? '(no response)', result.meta, false);
        } catch (error) {
            // Apex passes through the server's error body when available
            const msg = error?.body?.message ?? error?.message ?? 'Something went wrong.';
            this.addMessage('assistant', `⚠️ ${msg}`, null, true);
        } finally {
            this.isLoading = false;
            this.scrollToBottom();
        }
    }

    addMessage(role, text, meta, isError) {
        this.messages = [
            ...this.messages,
            {
                id: `${Date.now()}-${Math.random()}`,
                role,
                text,
                wrapperClass: `message-wrapper ${role}-wrapper`,
                bubbleClass: this.bubbleClass(role, isError),
                metaLabel: meta ? this.formatMeta(meta) : null,
            },
        ];
        this.scrollToBottom();
    }

    bubbleClass(role, isError) {
        if (isError) return 'message error-message';
        return `message ${role}-message`;
    }

    formatMeta(meta) {
        if (!meta) return null;
        const model = this.shortModelName(meta.model);
        const provider = PROVIDER_LABELS[meta.provider] ?? meta.provider;
        const seconds = (meta.latencyMs / 1000).toFixed(1);
        return `${model} · ${provider} · ${seconds}s`;
    }

    shortModelName(modelId) {
        if (!modelId) return '';
        // Trim Bedrock prefix and version suffix for readability
        return modelId
            .replace(/^us\.anthropic\./, '')
            .replace(/^anthropic\./, '')
            .replace(/-\d{8}.*$/, '')
            .replace(/-v\d+:\d+$/, '');
    }

    scrollToBottom() {
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            const container = this.refs.messagesContainer;
            if (container) container.scrollTop = container.scrollHeight;
        }, 50);
    }
}
