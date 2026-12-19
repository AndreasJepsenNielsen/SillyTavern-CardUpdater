// Card Updater: sending the drafting request.
// Three ways: an OpenAI-compatible endpoint called directly (like Summaryception), a Connection Profile,
// or the chat's own connection. None of them sends your chat preset's prompts.

function ctx() {
    return SillyTavern.getContext();
}

/** Turns a base URL into a chat completions URL: ".../v1" → ".../v1/chat/completions". */
export function completionsUrl(url) {
    let u = String(url ?? '').trim().replace(/\/+$/, '');
    if (!u) return '';
    if (u.endsWith('/chat/completions')) return u;
    if (u.endsWith('/v1')) return `${u}/chat/completions`;
    if (u.includes('/chat/completions')) return u;
    return `${u}/v1/chat/completions`;
}

export function isLocalUrl(url) {
    return /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?/i.test(String(url));
}

/** An error with the end of the model's thinking attached, so the window can show what it was doing. */
export class ModelError extends Error {
    constructor(message, { reasoningTail = '', retryable = false, kind = '' } = {}) {
        super(message);
        this.reasoningTail = reasoningTail;
        this.retryable = retryable;
        // 'length' (cut off at max tokens), 'loop' (stopped repeating itself), 'empty'
        this.kind = kind;
    }
}

/**
 * True when the end of the text is repeating itself: its last stretch already appears at least three times
 * in the stretch before it. A model caught in a loop writes the same paragraph over and over.
 */
export function isLooping(text, { tail = 300, window = 40000, repeats = 3 } = {}) {
    const t = String(text ?? '');
    if (t.length < tail * (repeats + 2)) return false;
    const end = t.slice(-tail);
    const before = t.slice(Math.max(0, t.length - window), t.length - tail);
    let count = 0;
    let at = before.indexOf(end);
    while (at !== -1) {
        count++;
        if (count >= repeats) return true;
        at = before.indexOf(end, at + 1);
    }
    return false;
}

/**
 * Reads a streamed (SSE) chat completion. Stops early when the thinking or the reply starts repeating itself.
 * @returns {Promise<{content: string, reasoningChars: number, reasoningTail: string, finishReason: string}>} the reply without reasoning
 */
export async function readStream(response, onProgress, onProvider) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let content = '';
    let reasoning = '';
    let reasoningChars = 0;
    let finishReason = '';
    let usage = null;
    let provider = '';
    let buffer = '';
    let nextCheck = 6000;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                const t = line.trim();
                if (!t.startsWith('data:')) continue;
                const data = t.slice(5).trim();
                if (!data || data === '[DONE]') continue;
                try {
                    const parsed = JSON.parse(data);
                    if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
                    if (parsed.usage) usage = parsed.usage;
                    if (parsed.provider && !provider) {
                        provider = String(parsed.provider);
                        if (onProvider) onProvider(provider); // (0.18.0) for keeping the rest of the run on it
                    }
                    const choice = parsed.choices?.[0] || {};
                    if (choice.finish_reason) finishReason = String(choice.finish_reason);
                    const delta = choice.delta || {};
                    if (delta.content) content += delta.content;
                    const r = delta.reasoning || delta.reasoning_content;
                    if (r) {
                        reasoningChars += String(r).length;
                        reasoning = (reasoning + String(r)).slice(-60000);
                    }
                    if (onProgress) onProgress({ contentChars: content.length, reasoningChars });
                } catch (err) {
                    if (err instanceof SyntaxError) continue;
                    throw err;
                }
                if (reasoningChars + content.length >= nextCheck) {
                    nextCheck += 3000;
                    if (isLooping(reasoning) || isLooping(content)) {
                        reader.cancel().catch(() => {});
                        throw new ModelError(`The model got stuck repeating itself after ${reasoningChars.toLocaleString()} characters of thinking, so it was stopped.`, { reasoningTail: reasoning.slice(-3000), retryable: true, kind: 'loop' });
                    }
                }
            }
        }
    } finally {
        try {
            reader.releaseLock();
        } catch { /* already cancelled */ }
    }
    return { content, reasoningChars, reasoningTail: reasoning.slice(-3000), finishReason, usage, provider };
}

/** Thinking levels the settings offer. Thinking is never turned off: the level only sets the effort. */
export const THINKING_LEVELS = ['low', 'medium', 'high'];

/** The OpenRouter `reasoning` field for a thinking level: the effort only. Anything else counts as medium. */
export function reasoningField(level) {
    return { effort: THINKING_LEVELS.includes(level) ? level : 'medium' };
}

// ---------------------------------------------------------------- extra body parameters

function parseScalar(raw) {
    const s = String(raw ?? '').trim();
    if (s === '') return '';
    if (s.startsWith('"')) return JSON.parse(s);
    if (s.startsWith('\'') && s.endsWith('\'') && s.length >= 2) return s.slice(1, -1).replace(/''/g, '\'');
    if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
    if (/^(null|~)$/i.test(s)) return null;
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return Number(s);
    return s;
}

/** Reads a flow value: {a: b, c: [1, 2]}, quoted or bare words. */
function parseFlow(src) {
    const s = String(src);
    let i = 0;
    const fail = (what) => { throw new Error(`${what} at "${s.slice(i, i + 20)}"`); };
    const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
    const token = (stops) => {
        ws();
        if (s[i] === '"' || s[i] === '\'') {
            const q = s[i];
            let j = i + 1;
            while (j < s.length && (s[j] !== q || (q === '"' && s[j - 1] === '\\') || (q === '\'' && s[j + 1] === '\'' && ++j))) j++;
            if (j >= s.length) fail('Unclosed quote');
            const raw = s.slice(i, j + 1);
            i = j + 1;
            return { quoted: true, value: parseScalar(raw) };
        }
        let j = i;
        while (j < s.length && !stops.includes(s[j])) j++;
        const raw = s.slice(i, j).trim();
        i = j;
        return { quoted: false, raw };
    };
    const value = () => {
        ws();
        if (s[i] === '{') {
            i++;
            const out = {};
            ws();
            if (s[i] === '}') { i++; return out; }
            for (;;) {
                const k = token([':', ',', '}']);
                ws();
                if (s[i] !== ':') fail('Expected ":"');
                i++;
                out[k.quoted ? String(k.value) : k.raw] = value();
                ws();
                if (s[i] === ',') { i++; continue; }
                if (s[i] === '}') { i++; return out; }
                fail('Expected "," or "}"');
            }
        }
        if (s[i] === '[') {
            i++;
            const out = [];
            ws();
            if (s[i] === ']') { i++; return out; }
            for (;;) {
                out.push(value());
                ws();
                if (s[i] === ',') { i++; continue; }
                if (s[i] === ']') { i++; return out; }
                fail('Expected "," or "]"');
            }
        }
        const t = token([',', '}', ']']);
        return t.quoted ? t.value : parseScalar(t.raw);
    };
    const v = value();
    ws();
    if (i < s.length) fail('Unexpected text');
    return v;
}

function valueOf(raw) {
    const s = String(raw ?? '').trim();
    return s.startsWith('{') || s.startsWith('[') ? parseFlow(s) : parseScalar(s.replace(/\s+#.*$/, ''));
}

/** Block YAML: "key: value", nested maps by indentation, "- item" lists. */
function parseBlock(lines) {
    let i = 0;
    const indentOf = l => l.match(/^ */)[0].length;
    const node = (indent) => {
        if (i < lines.length && /^\s*-(\s|$)/.test(lines[i]) && indentOf(lines[i]) === indent) {
            const out = [];
            while (i < lines.length && indentOf(lines[i]) === indent && /^\s*-(\s|$)/.test(lines[i])) {
                const rest = lines[i].trim().slice(1).trim();
                i++;
                if (rest) out.push(valueOf(rest));
                else out.push(i < lines.length && indentOf(lines[i]) > indent ? node(indentOf(lines[i])) : null);
            }
            return out;
        }
        const out = {};
        while (i < lines.length && indentOf(lines[i]) === indent) {
            const line = lines[i].trim();
            const m = line.match(/^("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+(.*))?$/);
            if (!m) throw new Error(`Can't read "${line}"`);
            const key = /^["']/.test(m[1]) ? String(parseScalar(m[1])) : m[1].trim();
            i++;
            if (m[2] !== undefined && m[2].trim() !== '') out[key] = valueOf(m[2]);
            else out[key] = i < lines.length && indentOf(lines[i]) > indent ? node(indentOf(lines[i])) : null;
        }
        if (i < lines.length && indentOf(lines[i]) > indent) throw new Error(`Unexpected indentation at "${lines[i].trim()}"`);
        return out;
    };
    const first = lines.length ? indentOf(lines[0]) : 0;
    const out = node(first);
    if (i < lines.length) throw new Error(`Unexpected indentation at "${lines[i].trim()}"`);
    return out;
}

/**
 * Reads the Extra body parameters field: JSON, or YAML the way SillyTavern's "Include Body Parameters" takes it
 * ("thinking: {type: enabled}"). @returns {{value: object, error: string}}
 */
export function parseBodyParams(text) {
    const src = String(text ?? '').replace(/\t/g, '  ');
    if (!src.trim()) return { value: {}, error: '' };
    try {
        let value;
        const trimmed = src.trim();
        if (trimmed.startsWith('{')) {
            try {
                value = JSON.parse(trimmed);
            } catch {
                value = parseFlow(trimmed);
            }
        } else {
            value = parseBlock(src.split(/\r?\n/).filter(l => l.trim() && !/^\s*#/.test(l)));
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return { value: {}, error: 'Extra body parameters must be a set of fields (key: value).' };
        return { value, error: '' };
    } catch (err) {
        return { value: {}, error: `Extra body parameters: ${err?.message || err}` };
    }
}

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** (0.18.0) OpenRouter's slug for a provider name as its replies give it ("BaseTen" → "baseten", "Google AI Studio" → "google-ai-studio"). */
export function providerSlug(name) {
    return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Merges extra fields into a request body. A field set to null is removed. @returns {object} the body */
export function mergeBody(body, extra) {
    for (const [k, v] of Object.entries(extra || {})) {
        if (v === null) delete body[k];
        else if (isPlainObject(v) && isPlainObject(body[k])) mergeBody(body[k], v);
        else body[k] = isPlainObject(v) ? mergeBody({}, v) : v;
    }
    return body;
}

async function sendDirect(s, system, user, { signal, onProgress, maxTokens, reasoning, model, onMeta, prefix = '', pin = '', onProvider } = {}) {
    const endpoint = completionsUrl(s.apiUrl);
    if (!endpoint) throw new Error('Set the endpoint URL in Card Updater settings.');
    const modelName = String(model || s.apiModel || '').trim();
    if (!modelName) throw new Error('Set the model name in Card Updater settings.');
    const headers = { 'Content-Type': 'application/json' };
    if (s.apiKey) headers.Authorization = `Bearer ${s.apiKey}`;
    const body = {
        model: modelName,
        // (0.18.0) A run's shared context goes first, the same in every request of the run, so the provider's
        // prompt cache serves it after the first request.
        messages: [{ role: 'system', content: prefix ? `${prefix}\n\n${system}` : system }, { role: 'user', content: user }],
        temperature: Number.isFinite(Number(s.temperature)) ? Number(s.temperature) : 0.8,
        stream: true,
    };
    body.reasoning = reasoningField(reasoning);
    const limit = Number(maxTokens ?? s.maxTokens) || 0;
    if (limit > 0) body.max_tokens = limit;
    // OpenRouter (0.14.0): the fastest provider first unless turned off, and the token counts back for the run report.
    if (/openrouter\.ai/i.test(endpoint)) {
        // (0.18.0) The rest of a run stays on the provider that served its first request, where the cache is; any
        // other provider only if that one fails.
        if (pin) body.provider = { order: [providerSlug(pin)], allow_fallbacks: true };
        else if (s.fastestProvider !== false) body.provider = { sort: 'throughput' };
        body.usage = { include: true };
    }
    const extra = parseBodyParams(s.bodyParams);
    if (extra.error) throw new Error(extra.error);
    mergeBody(body, extra.value);

    let response;
    if (isLocalUrl(endpoint)) {
        // Local servers usually need SillyTavern's CORS proxy (enableCorsProxy: true in config.yaml).
        try {
            response = await fetch(`/proxy/${endpoint}`, { method: 'POST', headers: { ...ctx().getRequestHeaders(), ...headers }, body: JSON.stringify(body), signal });
        } catch (proxyErr) {
            if (signal?.aborted) throw proxyErr;
            response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
        }
    } else {
        response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
    }
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        if (response.status === 401) throw new Error('The endpoint answered 401 Unauthorized. Check the API key.');
        throw new Error(`The endpoint answered ${response.status}: ${text.slice(0, 300)}`);
    }
    const { content, reasoningChars, reasoningTail, finishReason, usage, provider } = await readStream(response, onProgress, onProvider);
    if (onMeta) onMeta({ usage, provider, finishReason, reasoningChars, contentChars: content.length });
    if (!content.trim()) {
        if (finishReason === 'length') {
            throw new ModelError(`The model used all ${limit || 'its'} max tokens thinking (${reasoningChars.toLocaleString()} characters) before writing anything.`, { reasoningTail, retryable: true, kind: 'length' });
        }
        throw new ModelError(`The model sent back an empty reply${reasoningChars ? ` after ${reasoningChars.toLocaleString()} characters of thinking` : ''}.`, { reasoningTail, retryable: true, kind: 'empty' });
    }
    if (finishReason === 'length') {
        throw new ModelError('The reply was cut off at Max tokens before it was finished.', { reasoningTail, retryable: true, kind: 'length' });
    }
    return content;
}

async function sendProfile(s, system, user, { signal, maxTokens } = {}) {
    const c = ctx();
    if (!s.profileId) throw new Error('Pick a Connection Profile in Card Updater settings.');
    const res = await c.ConnectionManagerRequestService.sendRequest(
        s.profileId,
        [{ role: 'system', content: system }, { role: 'user', content: user }],
        Number(maxTokens ?? s.maxTokens) || 16000,
        { stream: false, signal, extractData: true, includePreset: true, includeInstruct: true },
    );
    const content = typeof res === 'string' ? res : res?.content;
    if (!content || !String(content).trim()) throw new Error('The profile sent back an empty reply.');
    return String(content);
}

async function sendChat(s, system, user, { maxTokens } = {}) {
    const c = ctx();
    const content = await c.generateRaw({ systemPrompt: system, prompt: user, responseLength: Number(maxTokens ?? s.maxTokens) || 16000, trimNames: false });
    if (!content || !String(content).trim()) throw new Error('The chat connection sent back an empty reply.');
    return String(content);
}

/**
 * Sends one drafting request with the connection set in the settings.
 * @param {object} s settings
 * @param {string} system
 * @param {string} user
 * @param {{signal?: AbortSignal, onProgress?: Function, maxTokens?: number}} [opts]
 */
export async function send(s, system, user, opts = {}) {
    switch (s.source) {
        case 'profile':
            return sendProfile(s, system, user, opts);
        case 'chat':
            return sendChat(s, system, user, opts);
        default:
            return sendDirect(s, system, user, opts);
    }
}

export async function testConnection(s) {
    const reply = await send(s, 'You are a connection test.', 'Reply with exactly: CONNECTION_OK', { maxTokens: s.source === 'openai' ? 4000 : 200, reasoning: 'low' });
    return reply.trim().slice(0, 100);
}

/** Summaryception's saved OpenAI-compatible connection, if it has one. */
export function summaryceptionConnection() {
    const sc = ctx().extensionSettings?.summaryception;
    if (!sc || !sc.openaiUrl) return null;
    return { apiUrl: sc.openaiUrl, apiKey: sc.openaiKey || '', apiModel: sc.openaiModel || '', maxTokens: Number(sc.openaiMaxTokens) || 0 };
}
