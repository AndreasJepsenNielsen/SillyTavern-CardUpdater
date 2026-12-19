import assert from 'node:assert/strict';
import test from 'node:test';
import * as U from '../updater.js';
import { completionsUrl, isLocalUrl, readStream } from '../connection.js';

const CARD = `# RUE BENNETT — *Lead*

CANON POINT
Portrayed at Season 2, Episode 3. Nothing after this has happened.

IDENTITY
17. Lives with her mother Leslie and sister Gia.

PERSONALITY
1. Alone: lies on the floor with the TV on.
9. Crossed: goes cold, says the cruellest true thing, then leaves.

SPEECH AND VOICE
Calm, dry, reasonable even when lying.
(Teased) "Okay, wow. Rude."

HISTORY
Age 13: her dad dies.
Saturday 13 October 2018: Laurie gives her the suitcase.

RELATIONSHIPS

JULES VAUGHN (girlfriend)
- Wants: for Jules to stay.
- Speech: quieter, more questions.

HER DAD
Died when she was 13. She still wears his hoodie.

LEON KENNEDY (cousin)
- Doesn't know: him at all.
- Speech: flat, sarcastic.

ADDICTION
- Prefers pills.

LIMITS
Won't sell to Gia. (At a limit) "No. Not her."`;

test('sections: ranges by heading; relationships run to the next known section', () => {
    const r = U.sectionRanges(CARD);
    assert.deepEqual(r.map(x => x.kind), ['preamble', 'canon', 'identity', 'personality', 'speech', 'history', 'relationships', 'limits']);
    const lines = CARD.split('\n');
    const rel = U.rangeBody(lines, r.find(x => x.kind === 'relationships'));
    assert.ok(rel.includes('HER DAD') && rel.includes('LEON KENNEDY') && rel.includes('ADDICTION'), 'own sections inside RELATIONSHIPS stay in its range');
    assert.ok(!rel.includes('LIMITS'));
    assert.equal(U.rangeBody(lines, r.find(x => x.kind === 'history')), 'Age 13: her dad dies.\nSaturday 13 October 2018: Laurie gives her the suitcase.');
});

test('sections: custom heading outside relationships is its own range', () => {
    const card = 'IDENTITY\nX.\n\nSPEECH AND VOICE\nFlat.\n\nFAITH AND USING\nPrays.\n\nHISTORY\nAge 5: born.';
    assert.deepEqual(U.sectionRanges(card).map(x => x.kind), ['identity', 'speech', 'custom', 'history']);
});

test('updatable ranges skip speech, limits and the preamble', () => {
    const kinds = U.updatableRanges(CARD).map(r => r.kind);
    assert.deepEqual(kinds, ['identity', 'personality', 'history', 'relationships']);
    assert.deepEqual(U.updatableRanges(CARD, new Set(['history'])).map(r => r.kind), ['history']);
});

test('applying replacements changes only those sections, byte for byte elsewhere', () => {
    const ranges = U.sectionRanges(CARD);
    const hist = ranges.find(x => x.kind === 'history');
    const ident = ranges.find(x => x.kind === 'identity');
    const out = U.applyReplacements(CARD, [
        { start: hist.start, end: hist.end, body: 'Age 13: her dad dies.\nSaturday 13 October 2018: Laurie gives her the suitcase.\nDay 3 - Monday 14 October: meets Leon at the Marlowe.' },
        { start: ident.start, end: ident.end, body: '17. Lives with Lexi Howard since Day 2 - Sunday 13 October.\n\n' },
    ]);
    assert.ok(out.includes('HISTORY\nAge 13: her dad dies.\nSaturday 13 October 2018: Laurie gives her the suitcase.\nDay 3 - Monday 14 October: meets Leon at the Marlowe.\n\nRELATIONSHIPS'));
    assert.ok(out.includes('IDENTITY\n17. Lives with Lexi Howard since Day 2 - Sunday 13 October.\n\nPERSONALITY'));
    // everything else unchanged
    const strip = (t) => t.replace(/IDENTITY\n[^\n]*\n/, '').replace(/HISTORY\n[\s\S]*?\n\nRELATIONSHIPS/, 'HISTORY\n\nRELATIONSHIPS');
    assert.equal(strip(out), strip(CARD));
});

test('replacing the last section adds no trailing blank lines', () => {
    const r = U.sectionRanges(CARD).find(x => x.kind === 'limits');
    const out = U.applyReplacements(CARD, [{ start: r.start, end: r.end, body: 'Won\'t sell to Gia.' }]);
    assert.ok(out.endsWith('LIMITS\nWon\'t sell to Gia.'));
});

test('canon point gets the update date, and replaces an older one', () => {
    const once = U.canonPointBody('Portrayed at Season 2, Episode 3. Nothing after this has happened.', 'Day 3 - Monday 14 October');
    assert.equal(once, 'Portrayed at Season 2, Episode 3, updated with the story up to Day 3 - Monday 14 October. Nothing after this has happened.');
    const twice = U.canonPointBody(once, 'Day 9 - Sunday 20 October');
    assert.equal(twice, 'Portrayed at Season 2, Episode 3, updated with the story up to Day 9 - Sunday 20 October. Nothing after this has happened.');
});

test('reply parsing: updates, storydate, none, thinking stripped', () => {
    const reply = `<think>let me think <update><heading>X</heading><text>no</text></update></think>
<update>
<heading>**HISTORY**</heading>
<reason>She met Leon at the Marlowe.</reason>
<text>
Age 13: her dad dies.
Day 3 - Monday 14 October: meets Leon.
</text>
</update>
<storydate>Day 3 - Monday 14 October</storydate>`;
    const p = U.parseReply(reply);
    assert.equal(p.updates.length, 1);
    assert.equal(p.updates[0].heading, 'HISTORY');
    assert.equal(p.updates[0].text, 'Age 13: her dad dies.\nDay 3 - Monday 14 October: meets Leon.');
    assert.equal(p.storyDate, 'Day 3 - Monday 14 October');
    assert.equal(U.parseReply('<none/>\n<storydate>Day 1</storydate>').none, true);
});

test('matching a heading to a section: exact title, then kind', () => {
    const ranges = U.updatableRanges('WHAT SHE LIKES AND WANTS\nx\nSPEECH AND VOICE\ny\nHISTORY OF RUE\nz\nRELATIONSHIPS\nJULES\n- Wants: a', new Set(['history', 'relationships']));
    assert.equal(U.matchRange(ranges, 'HISTORY OF RUE').kind, 'history');
    assert.equal(U.matchRange(ranges, 'History').kind, 'history');
    assert.equal(U.matchRange(ranges, 'Relationships').kind, 'relationships');
    assert.equal(U.matchRange(ranges, 'PERSONALITY'), null);
});

test('checks: removed history lines, dropped entries, words counting from a day, personality', () => {
    const w1 = U.checkUpdate('history', 'Age 13: dad dies.\nAge 16: overdoses.', 'Age 13: dad dies.\nYesterday she met Leon.');
    assert.ok(w1.some(w => w.includes('Removes or rewrites 1 existing history line')));
    assert.ok(w1.some(w => w.includes('yesterday')));
    const w2 = U.checkUpdate('relationships', 'JULES VAUGHN (girlfriend)\n- Wants: x\n\nHER DAD\nDied.', 'JULES VAUGHN (girlfriend)\n- Wants: y');
    assert.ok(w2.some(w => w.includes('Drops "HER DAD"')));
    const w3 = U.checkUpdate('history', 'a', 'a\nClean since Day 3 - Monday. Says "I\'ll do it tomorrow" to Ali.');
    assert.equal(w3.length, 0, 'quoted speech and named dates are fine');
    assert.ok(U.checkUpdate('personality', 'a', 'b').some(w => w.startsWith('Personality change')));
    assert.deepEqual(U.relativeTimeWords('Four days clean. Moved in three days ago.').sort(), ['four days clean', 'three days ago']);
});

test('diff marks added and removed lines', () => {
    const d = U.lineDiff('a\nb\nc', 'a\nc\nd');
    assert.deepEqual(d.map(x => x.type + x.line), ['samea', 'delb', 'samec', 'addd']);
});

const STATE = (who) => `<!-- GFX_START --><internal_states><details><summary>📓 GM NOTEBOOK</summary>\n1. [R] Rue knows Leon paints.\n2. [T] Nate meets Cal at 8 PM.\n</details><details><summary>💞 BONDS</summary>\n- <b>Rue</b> | BOND 3\n</details>\n- Physics: ${who}\n</internal_states><!-- GFX_END -->`;

const CHAT = [
    { is_user: false, is_system: true, name: 'Narrator', mes: 'Day 1: Rue meets Leon at the gallery.', extra: { sc_ghosted: true } }, // 0 summarised
    { is_user: true, mes: 'I look at the painting.' }, // 1 summarised (user, not hidden)
    { is_user: false, is_system: true, name: 'Narrator', mes: 'Nate drives to Cal\'s.', extra: { sc_ghosted: true } }, // 2 summarised
    { is_user: false, name: 'Narrator', mes: `[ 🕰️ 9:00 AM | 🗓️ Day 3 - Monday 14 October | 📍 Lexi's ]\nShe wakes on the couch.${STATE('Rue on the couch, Lexi in the kitchen')}` }, // 3: Rue only in Physics
    { is_user: true, mes: 'I text her: "Coffee?"' }, // 4: user right after a Rue reply
    { is_user: false, name: 'Narrator', mes: `Across town, Nate cleans his car.${STATE('Nate in the garage')}` }, // 5
    { is_user: true, mes: 'I wait.' }, // 6
    { is_user: false, is_system: true, name: 'Narrator', mes: 'hidden note' }, // 7 user-hidden
];
const STORE = { layers: [[{ text: 'Day 1: Rue met Leon at the gallery. Nate drove to Cal.', turnRange: [0, 2] }], [{ text: 'Day 0: older events.' }]], summarizedUpTo: 2 };

test('story pieces, first run: whole summary oldest layer first, then the unsummarised chat', () => {
    const { items, end } = U.storyItems(CHAT, STORE, { userName: 'Leon Kennedy' });
    assert.equal(end, 7);
    assert.deepEqual(items.map(x => x.kind + x.from), ['summary-1', 'summary0', 'message3', 'message4', 'message5', 'message6']);
    assert.ok(items[2].text.startsWith('[#3] Narrator: [ 🕰️ 9:00 AM'));
    assert.ok(!items[2].text.includes('GM NOTEBOOK'), 'state block not in the story text');
    assert.equal(items[2].presence.trim(), '- Physics: Rue on the couch, Lexi in the kitchen');
    assert.ok(items[3].text.includes('[#4] Leon Kennedy: I text her'));
});

test('story pieces, later run: only after the log ends; summarised messages read raw', () => {
    const { items } = U.storyItems(CHAT, STORE, { userName: 'Leon', since: 1 });
    assert.deepEqual(items.map(x => x.kind + x.from), ['message2', 'message3', 'message4', 'message5', 'message6'], 'ghosted message 2 is read, the user-hidden note is not');
    const fromStart = U.storyItems(CHAT, STORE, { userName: 'Leon', since: -1 }).items;
    assert.deepEqual(fromStart.map(x => x.kind + x.from), ['message0', 'message1', 'message2', 'message3', 'message4', 'message5', 'message6'], '0.13.0: the messages a snippet covers are read, since log lines must quote them');
    const gone = [{ is_user: false, is_system: true, name: 'Narrator', mes: 'x' }, { is_user: false, is_system: true, name: 'Narrator', mes: 'y' }, { is_user: false, is_system: true, name: 'Narrator', mes: 'z' }, ...CHAT.slice(3)];
    const fallback = U.storyItems(gone, STORE, { userName: 'Leon', since: -1 }).items;
    assert.equal(fallback[0].kind, 'summary', 'a snippet stands in only where its messages are gone');
    assert.equal(fallback[1].from, 3);
});

test('filter: names in text or Physics row, plus the player\'s messages next to a kept reply', () => {
    const { items } = U.storyItems(CHAT, STORE, { userName: 'Leon' });
    const rue = U.filterForCharacter(items, ['Rue', 'Rue Bennett']).map(x => x.kind + x.from);
    assert.deepEqual(rue, ['summary0', 'message3', 'message4']);
    const nate = U.filterForCharacter(items, ['Nate']).map(x => x.kind + x.from);
    assert.deepEqual(nate, ['summary0', 'message5', 'message4', 'message6'].sort((a, b) => items.findIndex(x => x.kind + x.from === a) - items.findIndex(x => x.kind + x.from === b)));
});

test('chunks stay under the size and remember the last message they cover', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ kind: 'message', from: i, to: i, text: 'x'.repeat(1000) }));
    const chunks = U.chunkItems(items, 2500);
    assert.equal(chunks.length, 5);
    assert.equal(chunks[4].to, 9);
    assert.ok(chunks.every(c => c.text.length <= 2500));
});

test('tracker rows about the character, with their section', () => {
    const t = U.trackerLines(CHAT, ['Rue']);
    assert.ok(!t.includes('[R] Rue knows Leon paints.'), '[R] rows naming her go to the notebook block instead');
    assert.deepEqual(U.notebookLines(CHAT, ['Rue']), ['[R] Rue knows Leon paints.']);
    assert.ok(t.includes('💞 BONDS: - Rue | BOND 3'));
    assert.ok(!t.includes('Nate meets Cal'));
});

test('log replies: lines kept, NONE is empty, thinking stripped', () => {
    assert.deepEqual(U.parseLog('<think>- not this</think>\nHere:\n- Day 3: wakes at Lexi\'s. Present: Rue, Lexi.\n* Day 3: Leon texts her "Coffee?".\n'), ['- Day 3: wakes at Lexi\'s. Present: Rue, Lexi.', '- Day 3: Leon texts her "Coffee?".']);
    assert.deepEqual(U.parseLog('NONE'), []);
    assert.deepEqual(U.parseLog('none.'), []);
});

test('story date from the newest header, or before a given message', () => {
    assert.equal(U.storyDateFrom(CHAT), 'Day 3 - Monday 14 October');
    assert.equal(U.storyDateFrom(CHAT, 2), '');
});

test('prompts name the character and the player, list sections and log lines', () => {
    assert.ok(U.systemPrompt('Leon Kennedy').includes('their entry for Leon Kennedy under RELATIONSHIPS'));
    assert.ok(U.logSystemPrompt('Rue Bennett', 'Leon Kennedy').includes('Everything between Rue Bennett and Leon Kennedy, including where Leon Kennedy says he stands and any terms he sets, in his words.'));
    const up = U.userPrompt({ card: 'X', title: 'Rue Bennett', sections: ['HISTORY', 'RELATIONSHIPS'], log: ['- a', '- b'], trackers: 't', storyDate: 'Day 3' });
    assert.ok(up.includes('SECTIONS YOU MAY UPDATE: HISTORY, RELATIONSHIPS'));
    assert.ok(up.includes('<log>\nL1| - a\nL2| - b\n</log>'), '0.15.0: the log is numbered');
    assert.ok(up.includes('CURRENT STORY DATE: Day 3'));
    const lp = U.logUserPrompt({ name: 'Rue Bennett', names: ['Rue', 'R.B.'], text: 'story', lastDate: 'Day 2' });
    assert.ok(lp.includes('also written as: Rue, R.B.') && lp.includes('Day 2') && lp.includes('<story_part>\nstory\n</story_part>'));
});

test('connection: URLs and local detection', () => {
    assert.equal(completionsUrl('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(completionsUrl('https://openrouter.ai/api/v1/chat/completions'), 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(completionsUrl('http://localhost:1234/'), 'http://localhost:1234/v1/chat/completions');
    assert.ok(isLocalUrl('http://192.168.1.20:5001/v1'));
    assert.ok(!isLocalUrl('https://openrouter.ai/api/v1'));
});

test('connection: streamed reply keeps content, counts reasoning, survives split chunks', async () => {
    const chunks = [
        'data: {"choices":[{"delta":{"reasoning":"hmm "}}]}\n',
        'data: {"choices":[{"delta":{"content":"<upd',
        'ate>"}}]}\n\ndata: {"choices":[{"delta":{"content":"ok</update>"}}]}\n',
        ': keep-alive\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
        'data: [DONE]\n',
    ];
    const enc = new TextEncoder();
    const body = new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } });
    let last = null;
    const out = await readStream({ body }, (p) => { last = p; });
    assert.equal(out.content, '<update>ok</update>');
    assert.equal(out.reasoningChars, 4);
    assert.equal(out.finishReason, 'stop');
    assert.equal(last.reasoningChars, 4);
});

test('connection: a reply that ran out of tokens while thinking says so', async () => {
    const { send } = await import('../connection.js');
    const enc = new TextEncoder();
    const sse = (chunks) => new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } });
    const realFetch = globalThis.fetch;
    const s = { source: 'openai', apiUrl: 'https://example.test/api/v1', apiKey: 'k', apiModel: 'm', maxTokens: 1000, temperature: 0.5 };
    try {
        globalThis.fetch = async () => ({ ok: true, body: sse(['data: {"choices":[{"delta":{"reasoning":"' + 'x'.repeat(50) + '"}}]}\n', 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n']) });
        await assert.rejects(send(s, 'sys', 'user'), /used all 1000 max tokens thinking \(50 characters\)/);
        globalThis.fetch = async () => ({ ok: true, body: sse(['data: {"choices":[{"delta":{"content":"<update>half"}}]}\n', 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n']) });
        await assert.rejects(send(s, 'sys', 'user'), /cut off at Max tokens/);
        globalThis.fetch = async () => ({ ok: false, status: 401, text: async () => 'no' });
        await assert.rejects(send(s, 'sys', 'user'), /401 Unauthorized/);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('loop guard: repeating thinking is caught, normal thinking is not', async () => {
    const { isLooping, reasoningField } = await import('../connection.js');
    const para = 'Wait, does Jules know about this? She was at the gallery, so she saw it. Let me check the next line again. ';
    assert.equal(isLooping(para.repeat(40)), true);
    const normal = Array.from({ length: 200 }, (_, i) => `Line ${i}: event number ${i * 7} happens at the party with person ${i % 13}.`).join(' ');
    assert.equal(isLooping(normal), false);
    assert.equal(isLooping('short'), false);
    assert.deepEqual(reasoningField('low'), { effort: 'low' });
    assert.deepEqual(reasoningField('high'), { effort: 'high' });
    assert.deepEqual(reasoningField('off'), { effort: 'medium' }, 'thinking is never turned off');
    assert.deepEqual(reasoningField('default'), { effort: 'medium' });
});

test('connection: a looping stream is stopped early with the end of the thinking attached', async () => {
    const { send, ModelError } = await import('../connection.js');
    const enc = new TextEncoder();
    const para = 'Hmm, should this line go in? Let me reconsider the whole part from the top once more. ';
    let sentChunks = 0;
    const body = new ReadableStream({
        pull(c) {
            if (sentChunks++ > 2000) return c.close();
            c.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { reasoning: para } }] }) + '\n'));
        },
    });
    const realFetch = globalThis.fetch;
    let sent = null;
    try {
        globalThis.fetch = async (url, init) => { sent = JSON.parse(init.body); return { ok: true, body }; };
        const s = { source: 'openai', apiUrl: 'https://example.test/api/v1', apiModel: 'm', maxTokens: 60000, temperature: 0.8 };
        const err = await send(s, 'sys', 'user', { reasoning: 'high' }).catch(e => e);
        assert.ok(err instanceof ModelError && err.retryable, String(err));
        assert.match(err.message, /stuck repeating itself/);
        assert.ok(err.reasoningTail.includes('reconsider the whole part'));
        assert.ok(sentChunks < 400, `stopped early (${sentChunks} chunks)`);
        assert.deepEqual(sent.reasoning, { effort: 'high' });
        assert.equal(sent.temperature, 0.8);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('0.11: thinking off is never sent; a 400 is an ordinary error; extra body parameters go in last', async () => {
    const { send, testConnection } = await import('../connection.js');
    const realFetch = globalThis.fetch;
    const sent = [];
    try {
        globalThis.fetch = async (url, init) => {
            sent.push(JSON.parse(init.body));
            return { ok: false, status: 400, text: async () => '{"error":{"message":"Reasoning is mandatory for this endpoint and cannot be disabled.","code":400}}' };
        };
        const s = { source: 'openai', apiUrl: 'https://example.test/api/v1', apiModel: 'z-ai/glm-5.3', maxTokens: 1000 };
        await assert.rejects(send(s, 'sys', 'user', { reasoning: 'off' }), e => /400/.test(e.message));
        assert.deepEqual(sent[0].reasoning, { effort: 'medium' });
        await testConnection(s).catch(() => {});
        assert.ok(sent.length >= 2 && sent.every(b => !b.reasoning || b.reasoning.enabled !== false), 'test connection sends no thinking-off either');
        sent.length = 0;
        await send({ ...s, bodyParams: 'thinking: {type: enabled}\nreasoning: null\nprovider:\n  order:\n    - z-ai' }, 'sys', 'user', { reasoning: 'high' }).catch(() => {});
        assert.deepEqual(sent[0].thinking, { type: 'enabled' });
        assert.ok(!('reasoning' in sent[0]), 'a null removes the field');
        assert.deepEqual(sent[0].provider, { order: ['z-ai'] });
        await assert.rejects(send({ ...s, bodyParams: 'bad line' }, 'sys', 'user', {}), e => /Extra body parameters/.test(e.message));
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('0.11: extra body parameters read YAML or JSON', async () => {
    const { parseBodyParams, mergeBody } = await import('../connection.js');
    assert.deepEqual(parseBodyParams('').value, {});
    assert.deepEqual(parseBodyParams('{"top_k": 40, "stop": ["</card>"]}').value, { top_k: 40, stop: ['</card>'] });
    assert.deepEqual(parseBodyParams('top_p: 0.9 # nucleus\nthinking: {type: enabled, budget: 2000}').value, { top_p: 0.9, thinking: { type: 'enabled', budget: 2000 } });
    assert.ok(parseBodyParams('a: {b: 1').error);
    const body = { model: 'm', reasoning: { effort: 'low' }, provider: { sort: 'price' } };
    mergeBody(body, { reasoning: null, provider: { order: ['x'] } });
    assert.deepEqual(body, { model: 'm', provider: { sort: 'price', order: ['x'] } });
});

test('tighten: only lines added in play are marked, headings and other sections are not', () => {
    const original = 'IDENTITY\n17. Lives with her mother.\n\nHISTORY\nAge 13: her dad dies.\n\nLIMITS\nWon\'t sell to Gia.';
    const updated = 'IDENTITY\n17. Lives with her mother.\nNow sleeps on Lexi\'s couch.\n\nHISTORY\nAge 13: her dad dies.\nDay 3 - Monday 14 October: wakes at Lexi\'s.\nDay 3 - Monday 14 October: wakes on Lexi\'s couch, texts Leon.\n\nLIMITS\nWon\'t sell to Gia.\nAdded limit outside the ticked sections.';
    const ranges = U.updatableRanges(updated, new Set(['identity', 'history']));
    const m = U.markNewLines(updated, original, ranges);
    assert.equal(m.newLines, 3);
    assert.ok(m.text.includes('[new] Now sleeps on Lexi\'s couch.'));
    assert.ok(m.text.includes('\n17. Lives with her mother.\n'), 'original line unmarked');
    assert.ok(m.text.includes('\nAdded limit outside the ticked sections.'), 'sections not ticked are left unmarked');
    assert.ok(!m.text.includes('[new] HISTORY'));
    assert.equal(U.stripNewMarks('[new] a\n  [new] - b\nc'), 'a\n  - b\nc');
});

test('tighten: flags changes to lines from the original card', () => {
    const original = 'HISTORY\nAge 13: her dad dies.\nAge 16: overdoses.';
    assert.deepEqual(U.lostOriginalLines('Age 13: her dad dies.\nAge 16: overdoses.\nDay 3: x.\nDay 3: x again.', 'Age 13: her dad dies.\nAge 16: overdoses.\nDay 3: x.', original), []);
    assert.deepEqual(U.lostOriginalLines('Age 13: her dad dies.\nAge 16: overdoses.\nDay 3: x.', 'Age 13: dad dies.\nAge 16: overdoses.', original), ['Age 13: her dad dies.']);
});

test('prompts: say-it-once, keep-it-short and the size note', () => {
    const sys = U.systemPrompt('Leon');
    assert.ok(sys.includes('SAY IT ONCE') && sys.includes('KEEP IT SHORT AND PLAIN'));
    assert.ok(sys.includes('one scene, one line') && sys.includes('Leave out clock times'), '0.15.1: one scene, one line');
    assert.ok(U.tightenSystemPrompt('Leon').includes('Split a [new] line that crams several events'));
    assert.ok(U.tightenSystemPrompt('Leon').includes('Only lines marked [new]'));
    assert.match(U.sizeNote(8012, 5000), /about 8,012 tokens\. LIMIT: 5,000 tokens\. The card is already over the limit/);
    assert.match(U.sizeNote(3000, 5000), /must not take the card over the limit/);
    assert.equal(U.sizeNote(3000, 0), 'CARD SIZE: about 3,000 tokens.');
    const up = U.userPrompt({ card: 'X', title: 'Jules', sections: ['HISTORY'], log: ['- a'], tokens: 8000, limit: 5000 });
    assert.ok(!up.includes('CARD SIZE'), '0.15.0: no size work in the update; the cuts step handles size');
    const tp = U.tightenUserPrompt({ card: '[new] x', title: 'Jules', sections: ['HISTORY', 'RELATIONSHIPS'], tokens: 8000, limit: 5000 });
    assert.ok(tp.includes('SECTIONS YOU MAY TIGHTEN: HISTORY, RELATIONSHIPS') && tp.includes('LIMIT: 5,000'));
});

test('0.4 rules: keep order, names, contradictions, homes, explicit facts', () => {
    const sys = U.systemPrompt('Leon');
    // 0.15.0 took the condense list, [check:] and contradiction reports out of the update.
    for (const part of ['What they hide: SECRETS']) {
        assert.ok(sys.includes(part), part);
    }
    assert.ok(U.logSystemPrompt('Jules', 'Leon').includes('write "unclear who" rather than guessing'));
    assert.ok(U.logSystemPrompt('Jules', 'Leon').includes('Never turn one act into another'));
    assert.ok(U.logSystemPrompt('Jules', 'Leon').includes("don't list them with a note that Jules missed them"));
    assert.ok(sys.includes('never swap who watched and who acted') && sys.includes('A Speech line says how this character talks to that person'));
    assert.ok(U.tightenSystemPrompt('Leon').includes('Only lines marked [new]'));
    const withOriginal = U.tightenSystemPrompt('Leon', { original: true });
    assert.ok(withOriginal.includes('one line per period') && !withOriginal.includes('Only lines marked [new]'));
});

test('0.4 reply: conflicts are read, [check:] and very long lines are flagged', () => {
    const p = U.parseReply('<update><heading>HISTORY</heading><text>a</text></update>\n<conflict>"closest person: she has none" -> calls Leon the only thing she has, Day 6</conflict>\n<conflict> </conflict>');
    assert.deepEqual(p.conflicts, ['"closest person: she has none" -> calls Leon the only thing she has, Day 6']);
    assert.deepEqual(U.parseReply('<none/>\n<conflict>x -> y</conflict>').conflicts, ['x -> y']);
    const w = U.checkUpdate('knowledge', 'a', 'a\n- Does not know: what [check: who hurt Leon\'s face] did over four years.');
    assert.ok(w.some(x => x.includes('Unsure who did it') && x.includes("who hurt Leon's face")));
    const long = U.checkUpdate('relationships', 'a', `a\n- ${'word '.repeat(80)}`);
    assert.ok(long.some(x => x.includes('over 70 words')));
});

test('0.5: strict homes and edit-not-rewrite are in the update rules', () => {
    const sys = U.systemPrompt('Leon');
    assert.ok(sys.includes('Anything involving Leon, even when other people were there too: only in their entry for Leon'));
    assert.ok(sys.includes('HISTORY only gets life changes'));
    assert.ok(sys.includes("You don't rewrite the card. You return a short list of changes"));
});

test('0.5: check replies are read; nothing readable is null', () => {
    const r = U.parseCheck('<think>x</think><lost section="RELATIONSHIPS">the part where he doesn\'t ask her to be anything</lost>\n<unsupported section="RELATIONSHIPS">Ellis checks the counters</unsupported>\n<twice section="HISTORY">she had sex with Leon -> RELATIONSHIPS / LEON</twice>');
    assert.deepEqual(r.map(x => x.kind + ':' + x.section), ['lost:RELATIONSHIPS', 'unsupported:RELATIONSHIPS', 'twice:HISTORY']);
    assert.deepEqual(U.parseCheck('<ok/>'), []);
    assert.equal(U.parseCheck('I looked and it seems fine.'), null);
    assert.ok(U.checkSystemPrompt('Leon').includes('belongs only in their entry for Leon'));
    assert.ok(U.checkSystemPrompt('Leon', { tighten: true }).includes('now nowhere in the card'));
    const up = U.checkUserPrompt({ card: 'C', title: 'Jules', items: [{ title: 'HISTORY', oldBody: 'a', newBody: 'b' }], log: ['- x'] });
    assert.ok(up.includes('<section heading="HISTORY">\n<old>\na\n</old>\n<new>\nb\n</new>\n</section>') && up.includes('<log>\n- x\n</log>'));
});

test('0.5: repeats across sections are found, with where the other copy is', () => {
    const card = `HISTORY
- Day 7 - Friday 23 May: she had sex with Leon in her kitchen; Leon delayed Ellis at the elevator while she cleaned.

KNOWLEDGE
- Knows the desk man told Ellis about Leon shoving past the marshal.

RELATIONSHIPS

LEON (neighbor)
- Now: her lover since Day 7.
- Shared history:
  - Day 7, afternoon: they had sex in her kitchen; Leon delayed Ellis at the elevator while she cleaned up.

ELLIS
- Wants: to keep him.`;
    const reps = U.findRepeats(card, ['- Day 7 - Friday 23 May: she had sex with Leon in her kitchen; Leon delayed Ellis at the elevator while she cleaned.'], ['Jules', 'Leon']);
    assert.equal(reps.length, 1);
    assert.equal(reps[0].where, 'RELATIONSHIPS / LEON');
    assert.deepEqual(U.findRepeats(card, ['- Wants: to keep him.'], []), [], 'short lines are not compared');
    const labels = U.lineLabels(card);
    assert.equal(labels[1], 'HISTORY');
    assert.equal(labels[14], 'RELATIONSHIPS / ELLIS');
});

test('0.5: the long-line warning ignores an existing long line that only got a sentence added', () => {
    const old = '- ' + 'word '.repeat(75).trim() + '.';
    const appended = old.replace(/\.$/, '') + '. Fridays he can run late.';
    assert.deepEqual(U.checkUpdate('ordinary', old, appended).filter(w => w.includes('70 words')), []);
    assert.equal(U.checkUpdate('ordinary', 'short', '- ' + 'word '.repeat(80)).filter(w => w.includes('70 words')).length, 1);
});

// ---------------------------------------------------------------- 0.6: change lists

const JULES = `JULES VAUGHN — Lead

CANON POINT
Portrayed after the slap (Season 3, Episode 6). Nothing after this has happened.

IDENTITY
- Paid mistress of Ellis. He is her only client.
- Her terms with Ellis: paid, kept in his apartment, and exclusive to him by his rule, because he will not bring anything home to his wife.

PERSONALITY
1. Alone: paints for hours.
2. With her closest person: she has none. With Ellis she is light and agreeable.

SPEECH AND VOICE
Cool and low.

HISTORY
- Age 17: met Rue at a party.
- Early May: slept with Rue in the penthouse.

RELATIONSHIPS
ELLIS
- Wants: to keep him.

LEON (the neighbor)
- Now: eats with him at his place on a standing invitation from Monday 19 May.
- Shared history:
  - Monday 19 May: tea at his place, where she set her terms.
  - Day 6 - Thursday 22 May: the real talk.
- As it grows: a straight answer earns more.

APPEARANCE
- Hands: long, with paint in the creases.`;

test('0.6: the card is numbered from 1 and the numbers come back off', () => {
    const n = U.numberCard('a\n\n  - b');
    assert.equal(n, '1| a\n2|\n3|   - b');
    assert.equal(U.stripLineNumbers('3|   - b\n12| - c\nno number'), '  - b\n- c\nno number');
    const spans = U.sectionSpans(JULES, U.updatableRanges(JULES));
    assert.ok(spans.includes('IDENTITY (lines 6-8)') && spans.includes('HISTORY (lines 17-19)') && spans.includes('RELATIONSHIPS (lines 21-30)'), spans.join(' | '));
});

test('0.6: change lists are read: edit with and without find, add, remove, aliases, drop and keep', () => {
    const p = U.parseOps(`<think>…</think>
<change type="edit" line="25"><find>eats with him</find><new>her lover since Day 7; eats with him</new><reason>log 3</reason></change>
<change type="edit" line="12">
<new>2. With her closest person: Leon.</new>
<reason>log 4</reason>
</change>
<change type="add" after="29">
<new>  - Day 7 - Friday 23 May: first sex, in her kitchen.</new>
<reason>log 5</reason>
</change>
<change type="remove" line="19"><reason>repeats</reason></change>
<change type='insert' after=8><new>- x</new></change>
<change type="edit" line="7"><new></new><reason>gone</reason></change>
<change type="edit" line="7"><find></find><new>y</new></change>
<change type="bogus" line="7"><new>y</new></change>
<change op="3" type="edit" line="12"><new>fixed</new></change>
<drop op="4"/>
<drop op="5"><reason>not in the log</reason></drop>
<keep op="6"><reason>the log says so on Day 7</reason></keep>
<conflict>a -> b</conflict>
<storydate>Day 7 - Friday 23 May</storydate>`);
    assert.deepEqual(p.ops.map(o => `${o.type}:${o.line}`), ['edit:25', 'edit:12', 'add:29', 'remove:19', 'add:8', 'remove:7', 'edit:12']);
    assert.equal(p.ops[0].find, 'eats with him');
    assert.equal(p.ops[1].find, null);
    assert.equal(p.ops[2].text, '  - Day 7 - Friday 23 May: first sex, in her kitchen.', 'leading spaces kept');
    assert.equal(p.ops[6].ref, 3);
    assert.deepEqual(p.drops, [{ ref: 4, reason: '' }, { ref: 5, reason: 'not in the log' }]);
    assert.deepEqual(p.keeps, [{ ref: 6, reason: 'the log says so on Day 7' }]);
    assert.deepEqual(p.conflicts, ['a -> b']);
    assert.equal(p.storyDate, 'Day 7 - Friday 23 May');
    assert.equal(U.parseOps('<none/>').none, true);
    assert.equal(U.parseOps('<change type="edit" line="2"><new>12| - copied number</new></change>').ops[0].text, '- copied number');
});

test('0.6: changes are placed, applied by original line, and everything else stays byte for byte', () => {
    const ranges = U.updatableRanges(JULES);
    const raw = U.parseOps(`<change type="edit" line="26"><find>eats with him</find><new>her lover since Day 7 - Friday 23 May; eats with him</new></change>
<change type="edit" line="12"><new>2. With her closest person: Leon. With Ellis she is light and agreeable.</new></change>
<change type="add" after="29"><new>- Day 7 - Friday 23 May: first sex, in her kitchen.</new></change>
<change type="add" after="29"><new>- Day 7 - Friday 23 May: she asked him to stay.</new></change>
<change type="remove" line="18"></change>`).ops.map((o, k) => ({ ...o, id: k + 1 }));
    const ops = U.resolveOps(JULES, raw, ranges);
    assert.ok(ops.every(o => !o.invalid && !o.outside), JSON.stringify(ops.map(o => o.invalid)));
    assert.equal(ops[0].label, 'RELATIONSHIPS / LEON');
    assert.equal(ops[0].result[0], '- Now: her lover since Day 7 - Friday 23 May; eats with him at his place on a standing invitation from Monday 19 May.');
    assert.deepEqual(ops[2].result, ['  - Day 7 - Friday 23 May: first sex, in her kitchen.'], 'indented like the dated lines around it');
    const after = U.applyOps(JULES, ops);
    const a = after.split('\n');
    assert.equal(a[11], '2. With her closest person: Leon. With Ellis she is light and agreeable.');
    assert.ok(!after.includes('Age 17: met Rue'));
    assert.deepEqual(a.slice(26, 31), [
        '  - Monday 19 May: tea at his place, where she set her terms.',
        '  - Day 6 - Thursday 22 May: the real talk.',
        '  - Day 7 - Friday 23 May: first sex, in her kitchen.',
        '  - Day 7 - Friday 23 May: she asked him to stay.',
        '- As it grows: a straight answer earns more.',
    ], 'adds after the same line keep their order');
    // Only the five changes differ.
    const diff = U.lineDiff(JULES, after).filter(d => d.type !== 'same');
    assert.equal(diff.filter(d => d.type === 'del').length, 3);
    assert.equal(diff.filter(d => d.type === 'add').length, 4);
    assert.equal(U.applyOps(JULES, []), JULES);
});

test('0.6: bad line numbers, blank lines, two changes to one line, sections not ticked', () => {
    const ranges = U.updatableRanges(JULES, new Set(['history', 'relationships']));
    const raw = U.parseOps(`<change type="edit" line="400"><new>x</new></change>
<change type="edit" line="16"><new>x</new></change>
<change type="remove" line="18"></change>
<change type="edit" line="18"><new>- Age 17: met Rue.</new></change>
<change type="edit" line="7"><find>only client</find><new>main client</new></change>
<change type="edit" line="26"><find>words that are not there</find><new>x</new></change>
<change type="edit" line="33"><new>- Hands: long, with paint in the creases.</new></change>`).ops.map((o, k) => ({ ...o, id: k + 1 }));
    const ops = U.resolveOps(JULES, raw, ranges);
    assert.match(ops[0].invalid, /no line 400/);
    assert.match(ops[1].invalid, /blank/);
    assert.equal(ops[2].invalid, '');
    assert.match(ops[3].invalid, /#3 already changes line 18/);
    assert.equal(ops[4].outside, true, 'IDENTITY was not ticked');
    assert.match(ops[5].invalid, /not in line 26/);
    assert.match(ops[6].invalid, /leaves the line as it is/);
    const after = U.applyOps(JULES, ops);
    assert.ok(!after.includes('Age 17'), 'valid change applied');
    assert.ok(U.applyOps(JULES, ops.filter(o => !o.outside)).includes('only client'), 'changes outside the ticked sections are applied only when passed');
    const w = U.opWarnings(ops[4]);
    assert.ok(w.untick && w.warnings.some(x => x === "IDENTITY isn't one of the sections you ticked: check before accepting."));
});

test('0.6: an edit one line off is moved to the line it plainly fits; quoted words found loosely', () => {
    const ranges = U.updatableRanges(JULES);
    const raw = U.parseOps(`<change type="edit" line="11"><new>2. With her closest person: Leon, her lover. With Ellis she is light and agreeable.</new></change>
<change type="edit" line="25"><find>EATS with him at his place on a standing invitation from Monday 19 May</find><new>is his lover and eats with him</new></change>
<change type="edit" line="27"><find>tea at his place, where she set her terms</find><new>tea at his place, where she set her terms (company and food)</new></change>`).ops.map((o, k) => ({ ...o, id: k + 1 }));
    const ops = U.resolveOps(JULES, raw, ranges);
    assert.deepEqual(ops[0].moved, { from: 11, to: 12 });
    assert.equal(ops[0].index, 11);
    assert.deepEqual(ops[1].moved, { from: 25, to: 26 });
    assert.equal(ops[1].result[0], '- Now: is his lover and eats with him.');
    assert.deepEqual(ops[2].moved, { from: 27, to: 28 });
    assert.ok(U.opWarnings(ops[0]).warnings[0].includes('said line 11; it fits line 12'));
    assert.deepEqual(U.findLoose('She said “stay” — once.', '"stay" - once'), { start: 9, end: 22 });
    assert.equal(U.findLoose('abc', 'xyz'), null);
});

test('0.6: an edit that rewrites a short labelled line stays on its line', () => {
    const ranges = U.updatableRanges(JULES);
    const ops = U.resolveOps(JULES, [{ id: 1, type: 'edit', line: 26, find: null, text: '- Now: her lover. Eats with him at his place.' }], ranges);
    assert.equal(ops[0].moved, null);
    assert.equal(ops[0].index, 25);
    const off = U.resolveOps(JULES, [{ id: 1, type: 'edit', line: 25, find: null, text: '- Now: her lover. Eats with him at his place.' }], ranges);
    assert.deepEqual(off[0].moved, { from: 25, to: 26 }, 'the label says which line it is');
});

test('0.6: warnings: Leon outside his entry, clock times, dropped names, personality, long lines', () => {
    const ranges = U.updatableRanges(JULES);
    const raw = U.parseOps(`<change type="add" after="19"><new>- Day 7 - Friday 23 May: slept with Leon in her kitchen at 3:33 PM.</new></change>
<change type="edit" line="7"><new>- Paid mistress. He is her only client.</new></change>
<change type="edit" line="12"><new>2. With her closest person: Leon.</new></change>
<change type="add" after="29"><new>  - Day 7: ${'word '.repeat(75).trim()}.</new></change>
<change type="edit" line="26"><find>at his place</find><new>at his place ~10 PM "at 9:00 sharp"</new></change>`).ops.map((o, k) => ({ ...o, id: k + 1 }));
    const ops = U.resolveOps(JULES, raw, ranges);
    const w = ops.map(o => U.opWarnings(o, { personaNames: ['Leon'] }));
    assert.ok(w[0].untick && w[0].warnings.some(x => x.includes('Mentions Leon in HISTORY')));
    assert.ok(w[0].warnings.some(x => x.includes('Clock time: 3:33 PM')));
    assert.ok(w[1].warnings.some(x => x === 'No longer says: Ellis'), w[1].warnings.join(' | '));
    assert.ok(!w[1].untick);
    assert.ok(w[2].untick && w[2].warnings.some(x => x.includes('Personality change')));
    assert.ok(w[2].warnings.some(x => x.startsWith('Cuts from the line: "she has none. With Ellis she is light and agreeable."')), w[2].warnings.join(' | '));
    assert.ok(w[3].warnings.some(x => /new line is 7\d words long/.test(x)), w[3].warnings.join(' | '));
    assert.ok(w[4].warnings.some(x => x.includes('Clock time: 10 PM')) && !w[4].warnings.some(x => x.includes('9:00')), 'quoted times are speech');
    assert.deepEqual(U.clockTimes('at ~3:42 PM, then 11:45pm, "7:08" and 3 amazing days'), ['3:42 PM', '11:45pm']);
    assert.deepEqual(U.droppedTerms('- Knows Rue owed Laurie $10,000 on Day 5.', '- Knows Rue owed Laurie money.'), ['10,000', '5']);
});

test('0.6: repeats are reported for what a change adds, not for similarity the line already had', () => {
    const card = `HISTORY
- Day 7 - Friday 23 May: she had sex with Leon in her kitchen; Leon delayed Ellis at the elevator while she cleaned.

RELATIONSHIPS
LEON (neighbor)
- Shared history:
  - Day 7, afternoon: they had sex in her kitchen; Leon delayed Ellis at the elevator while she cleaned up.
- Now: her lover.`;
    const ranges = U.updatableRanges(card);
    const add = U.resolveOps(card, [{ id: 1, type: 'add', line: 6, find: null, text: '  - Day 7: sex in her kitchen while Leon delayed Ellis at the elevator and she cleaned the counters.' }], ranges)[0];
    const reps = U.opRepeats(add, U.applyOps(card, [add]), ['Jules', 'Leon']);
    assert.equal(reps.length, 1);
    assert.match(reps[0].where, /HISTORY|RELATIONSHIPS \/ LEON/);
    const edit = U.resolveOps(card, [{ id: 1, type: 'edit', line: 6, find: 'cleaned up', text: 'cleaned up and he left', find2: null }], ranges)[0];
    assert.deepEqual(U.opRepeats(edit, U.applyOps(card, [edit]), ['Jules', 'Leon']), [], 'the old line already matched HISTORY');
});

test('0.6: the log is cleaned for the update: clock times dropped, glued lines split, repeats left out', () => {
    const out = U.normalizeLogLines([
        '- Day 6 - Thursday 22 May, ~7:08 PM: Building fire alarm. Present: Jules, Leon.',
        '- Day 7, ~12:01 AM: Jules came in. Present: Jules, Leon.',
        '- Day 7 - Friday 23 May, 3:12 PM: she watched.',
        '- Day 6, evening: Ellis arrived.',
        '- Day 7 - Friday 23 May: Jules opened the door. Present: Jules, Ellis, Simon (on landing).- Day 7 - Friday 23 May: Jules told Leon "Ten minutes. Go." Present: Jules, Leon.',
        '- Day 7: Jules came in. Present: Jules, Leon.',
        '- undated: Jules said "meet me at 7:30" to Ellis.',
    ]);
    assert.deepEqual(out, [
        '- Day 6 - Thursday 22 May: Building fire alarm. Present: Jules, Leon.',
        '- Day 7: Jules came in. Present: Jules, Leon.',
        '- Day 7 - Friday 23 May: she watched.',
        '- Day 6, evening: Ellis arrived.',
        '- Day 7 - Friday 23 May: Jules opened the door. Present: Jules, Ellis, Simon (on landing).',
        '- Day 7 - Friday 23 May: Jules told Leon "Ten minutes. Go." Present: Jules, Leon.',
        '- undated: Jules said "meet me at 7:30" to Ellis.',
    ]);
    assert.ok(U.logSystemPrompt('Jules', 'Leon').includes('without the clock time'));
});

test('0.6: check of a change list: prompt, problems by change number, stale lines, unreadable is null', () => {
    const ranges = U.updatableRanges(JULES);
    const ops = U.resolveOps(JULES, [
        { id: 1, type: 'edit', line: 26, find: 'eats with him', text: 'her lover; eats with him' },
        { id: 2, type: 'add', line: 29, find: null, text: '  - Day 7: first sex.' },
        { id: 3, type: 'remove', line: 18, find: null, text: '' },
    ], ranges);
    const up = U.opsCheckUserPrompt({ card: U.numberCard(JULES), title: 'Jules', ops, log: ['- Day 7: x'] });
    assert.ok(up.includes('#1 CHANGE line 26 (RELATIONSHIPS / LEON)\nOLD: - Now: eats with him') && up.includes('REPLACES THE WORDS: "eats with him"\nWITH: "her lover; eats with him"'));
    assert.ok(up.includes('#2 ADD after line 29 (RELATIONSHIPS / LEON)\nAFTER: - Day 6 - Thursday 22 May: the real talk.\nNEW: - Day 7: first sex.'));
    assert.ok(up.includes('#3 REMOVE line 18 (HISTORY)\nOLD: - Age 17: met Rue at a party.'));
    assert.ok(up.includes('26| - Now: eats with him'));
    const only = U.opsCheckUserPrompt({ card: 'C', title: 'Jules', ops, log: [], only: [ops[0], ops[2]] });
    assert.ok(only.includes('Check only changes #1 and #3'));
    const sys = U.opsCheckSystemPrompt('Leon');
    assert.ok(sys.includes('<stale line=') && sys.includes('only in the entry for Leon'));
    assert.ok(!U.opsCheckSystemPrompt('Leon', { stale: false }).includes('<stale'));
    const r = U.parseOpsCheck('<problem change="2" kind="twice">first sex -> line 25 says it</problem><problem change="9" kind="Invented">x</problem><stale line="12">she has none -> Leon is now her closest person, Day 7</stale>');
    assert.deepEqual(r.problems.map(p => `${p.id}:${p.kind}`), ['2:twice', '9:unsupported']);
    assert.deepEqual(r.stale, [{ line: 12, text: 'she has none -> Leon is now her closest person, Day 7' }]);
    assert.deepEqual(U.parseOpsCheck('<ok/>'), { problems: [], stale: [], missing: [] });
    assert.equal(U.parseOpsCheck('Looks fine to me.'), null);
});

test('0.6: fix prompt lists every change, what the check found and the stale lines', () => {
    const ops = U.resolveOps(JULES, [{ id: 1, type: 'edit', line: 26, find: 'eats with him', text: 'her lover; eats with him' }], U.updatableRanges(JULES));
    const up = U.fixUserPrompt({ card: 'NUMBERED', title: 'Jules', sections: ['HISTORY (lines 17-19)'], log: ['- a'], ops, problems: [{ id: 1, kind: 'unsupported', text: 'her lover -> not in the log' }], stale: [{ line: 12, label: 'PERSONALITY', text: 'she has none -> Leon' }] });
    assert.ok(up.includes('#1 UNSUPPORTED: her lover -> not in the log'));
    assert.ok(up.includes('line 12 (PERSONALITY): she has none -> Leon'));
    assert.ok(up.includes('YOUR CHANGES:\n#1 CHANGE line 26'));
    const sys = U.fixSystemPrompt('Leon');
    assert.ok(sys.includes('<drop op="3">') && sys.includes('<keep op="3">') && sys.includes('stale="19"'));
    assert.ok(sys.includes('SAY IT ONCE') && sys.includes('Line numbers always refer to the card as it is now'));
});

test('0.6: update prompt asks for a change list with find for long lines and line spans', () => {
    const sys = U.systemPrompt('Leon');
    assert.ok(sys.includes('<change type="edit" line="57">\n<source>') && sys.includes('<change type="add" after="80">') && sys.includes('<change type="remove" line="12">'));
    assert.ok(sys.includes('Use this for any line longer than about thirty words'));
    assert.ok(sys.includes('that something was unannounced'));
    const up = U.userPrompt({ card: '1| X', title: 'Jules', sections: ['HISTORY (lines 17-19)'], log: ['- a'] });
    assert.ok(up.includes('(each line starts with its number)') && up.includes('SECTIONS YOU MAY UPDATE: HISTORY (lines 17-19)'));
});

test('0.6: word diff keeps unchanged words and marks the rest', () => {
    const d = U.wordDiff('she has none. With Ellis', 'she has Leon. With Ellis');
    assert.deepEqual(d, [{ type: 'same', text: 'she has ' }, { type: 'del', text: 'none.' }, { type: 'add', text: 'Leon.' }, { type: 'same', text: ' With Ellis' }]);
    const e = U.wordDiff("- Doesn't know: him at all.", '- Knows: he lives next to Jules.');
    assert.deepEqual(e, [{ type: 'same', text: '- ' }, { type: 'del', text: "Doesn't know: him at all." }, { type: 'add', text: 'Knows: he lives next to Jules.' }]);
});

// ---------------------------------------------------------------- 0.6.1

test('0.6.1: secrets, Knows, angles, growing lines, the player\'s looks and short Shared history are in the rules', () => {
    const sys = U.systemPrompt('Leon');
    for (const part of [
        'A secret is out only when the log shows that exact fact told to someone or seen by them',
        'read the Hides line in that person\'s entry; change both or neither',
        'What they told someone else is an event: Shared history, or nowhere',
        'A different angle is not a repeat',
        'add the new part and keep the earlier parts that still hold',
        'Never write how Leon looks or what they wear or carry',
    ]) assert.ok(sys.includes(part), part);
    assert.ok(U.fixSystemPrompt('Leon').includes('A secret is out only when'), 'the fix step gets the same rules');
    const chk = U.opsCheckSystemPrompt('Leon');
    for (const part of ['crying in front of someone does not tell them', 'something this character told someone written as what they know', 'Not a repeat: the same event in two people\'s entries', 'how Leon looks or what they wear or carry', 'A want, like or piece of knowledge replaced by a newer one is lost']) assert.ok(chk.includes(part), part);
    assert.ok(U.logSystemPrompt('Jules', 'Leon').includes('How Leon looks, or what they wear or carry'));
});

test('0.6.1: words an edit cuts are named, also in a quoted-words edit', () => {
    const c = U.cutPhrases("- Wants: since Day 6, his company plus the part where he doesn't ask her to be anything.", '- Wants: since Day 7, him.');
    assert.equal(c.words, 14);
    const ranges = U.updatableRanges(JULES);
    const [op] = U.resolveOps(JULES, [{ id: 1, type: 'edit', line: 26, find: 'eats with him at his place on a standing invitation from Monday 19 May', text: 'her lover' }], ranges);
    assert.ok(U.opWarnings(op).warnings.some(w => w.startsWith('Cuts from the line: "eats with him at his place on a standing invitation from Monday 19 May')));
    assert.deepEqual(U.cutPhrases('- Now: eats with him.', '- Now: her lover; eats with him.'), { words: 0, phrases: [] }, 'adding cuts nothing');
});

test('0.6.1: the version in the window matches the manifest', async () => {
    const fs = await import('node:fs');
    const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url)));
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.equal(index.match(/const VERSION = '([^']+)'/)[1], manifest.version);
});

// ---------------------------------------------------------------- 0.7.0

const DAY9 = `JULES — Lead

CANON POINT
Portrayed after the slap.

IDENTITY
- Lives alone in Ellis's penthouse.

SPEECH AND VOICE
Cool, low and unhurried; does not shout.
Sample lines:
1. (Dry) "And yet you showed up here."

SMALL HABITS
- Smokes, outside or at a window.

GOALS
- Keep the penthouse and the time to paint.

RELATIONSHIPS
ELLIS
- Wants: to keep him, the apartment and the allowance.

LEON (the neighbor)
- Now: since Day 6 she knocks; since Day 7 her lover.
- Shared history:
  - Saturday 17 May: on the landing she worked out who he is.
  - Day 8 - Saturday 24 May, afternoon: she met Dez on the stairs.
  - Day 8 - Saturday 24 May, night: she slept at his place.
- As it grows: a straight answer earns more.

APPEARANCE
- Hands: long, with paint in the creases.`;

const DATES = new Map([[1, 'Day 1 - Saturday 17 May'], [8, 'Day 8 - Saturday 24 May'], [9, 'Day 9 - Sunday 25 May']]);

test('0.7: story days come from the chat headers; short dates are written out in full', () => {
    const d = U.storyDates([{ mes: '[ 🕰️ 9:00 AM | 🗓️ Day 1 - Saturday 17 May | 📍 x ]' }, { mes: 'no header' }, { mes: '[ 🗓️ Day 9 - Sunday 25 May ]' }, { mes: '[ 🗓️ Day 9 - Sunday 25 May ]' }]);
    assert.deepEqual([...d.entries()], [[1, 'Day 1 - Saturday 17 May'], [9, 'Day 9 - Sunday 25 May']]);
    assert.equal(U.storyDaysNote(d), 'STORY DAYS (write dates in this form): Day 1 - Saturday 17 May; Day 9 - Sunday 25 May');
    assert.equal(U.expandLeadDate('  - Day 9, evening: x', d), '  - Day 9 - Sunday 25 May, evening: x');
    assert.equal(U.expandLeadDate('- Day 9 - Sunday 25 May: x', d), '- Day 9 - Sunday 25 May: x');
    assert.equal(U.expandLeadDate('- Day 4: x', d), '- Day 4: x', 'unknown days stay');
    assert.equal(U.expandLeadDate('- She moved in on Day 9.', d), '- She moved in on Day 9.', 'only a date at the start of a line');
    assert.deepEqual(U.normalizeLogLines(['- Day 9, ~6:10 PM: she moved in.'], d), ['- Day 9 - Sunday 25 May: she moved in.']);
});

test('0.7: a new dated line goes in date order, by day, calendar date and time of day', () => {
    const lines = DAY9.split('\n');
    const at = t => lines.findIndex(l => l.includes(t));
    const night = at('night: she slept');
    const afternoon = at('afternoon: she met Dez');
    assert.equal(U.datedPlace(lines, night, '  - Day 8 - Saturday 24 May, evening: they cooked.', DATES), afternoon, 'evening goes before night');
    assert.equal(U.datedPlace(lines, night, '  - Day 9 - Sunday 25 May: she moved in.', DATES), night, 'a later day stays at the end');
    assert.equal(U.datedPlace(lines, night, '  - Sunday 18 May: pasta at her door.', DATES), at('Saturday 17 May'), 'calendar dates order lines without day numbers');
    assert.equal(U.datedPlace(lines, at('- Shared history:'), '  - Day 9 - Sunday 25 May: she moved in.', DATES), night, 'added under the label, moved to its place');
    assert.equal(U.datedPlace(lines, night, '- Wants: him.', DATES), night, 'undated lines are left where the model put them');
    const [op] = U.resolveOps(DAY9, [{ id: 1, type: 'add', line: night + 1, find: null, text: '- Day 8, evening: they cooked together.' }], U.updatableRanges(DAY9), { dates: DATES });
    assert.deepEqual(op.result, ['  - Day 8 - Saturday 24 May, evening: they cooked together.'], 'indented and written out in full');
    assert.deepEqual(op.reordered, { from: night + 1, to: afternoon + 1 });
    assert.ok(U.opWarnings(op).warnings.some(w => w.startsWith(`Put in date order: after line ${afternoon + 1}`)));
    const after = U.applyOps(DAY9, [op]).split('\n');
    assert.deepEqual(after.slice(afternoon, afternoon + 3).map(l => l.trim().slice(0, 32)), ['- Day 8 - Saturday 24 May, after', '- Day 8 - Saturday 24 May, eveni', '- Day 8 - Saturday 24 May, night']);
});

test('0.7: locked sections can be changed but come unticked; canon, top lines and sample lines cannot', () => {
    const lines = DAY9.split('\n');
    const at = t => lines.findIndex(l => l.includes(t)) + 1;
    const ops = U.resolveOps(DAY9, [
        { id: 1, type: 'edit', line: at('Smokes, outside'), find: 'outside or at a window', text: 'on the street only, then showers and changes' },
        { id: 2, type: 'edit', line: at('Cool, low'), find: 'does not shout', text: 'does not shout; with Leon, since Day 8 - Saturday 24 May, louder' },
        { id: 3, type: 'edit', line: at('And yet you showed up'), find: 'And yet', text: 'But' },
        { id: 4, type: 'edit', line: at('Portrayed after'), find: 'after the slap', text: 'later' },
        { id: 5, type: 'edit', line: 1, find: 'Lead', text: 'Main' },
    ], U.updatableRanges(DAY9), { dates: DATES });
    assert.equal(ops[0].invalid, '');
    assert.equal(ops[0].outside, true);
    const w = U.opWarnings(ops[0]);
    assert.ok(w.untick && w.warnings.includes("SMALL HABITS isn't one of the sections you ticked: check before accepting."));
    assert.equal(ops[1].outside, true);
    assert.match(ops[2].invalid, /Sample lines/);
    assert.match(ops[3].invalid, /CANON POINT/);
    assert.match(ops[4].invalid, /CANON POINT/);
    const ed = U.editableRanges(DAY9).map(r => r.kind);
    assert.ok(ed.includes('speech') && ed.includes('habits') && !ed.includes('canon') && !ed.includes('preamble'));
});

test('0.7: a new relationship entry gets a blank line before its name', () => {
    const lines = DAY9.split('\n');
    const end = lines.findIndex(l => l.includes('As it grows'));
    const [op] = U.resolveOps(DAY9, [{ id: 1, type: 'add', line: end + 1, find: null, text: 'DEZ (Leon\'s other girl)\n- Now: Leon\'s girl for one more week; nothing of hers comes upstairs.\n- Speech: polite, short.' }], U.updatableRanges(DAY9), { dates: DATES });
    assert.equal(op.invalid, '');
    assert.equal(op.result[0], '');
    const after = U.applyOps(DAY9, [op]);
    assert.ok(after.includes("- As it grows: a straight answer earns more.\n\nDEZ (Leon's other girl)\n- Now: Leon's girl for one more week; nothing of hers comes upstairs.\n- Speech: polite, short.\n\nAPPEARANCE"));
    assert.equal(U.lineLabels(after).at(after.split('\n').indexOf('- Speech: polite, short.')), 'RELATIONSHIPS / DEZ');
    assert.ok(!U.opWarnings(op).warnings.some(w => w.includes('words long')));
});

test('0.7: Now and Wants written as a chain of dates are flagged', () => {
    const lines = DAY9.split('\n');
    const now = lines.findIndex(l => l.startsWith('- Now: since Day 6')) + 1;
    const [op] = U.resolveOps(DAY9, [{ id: 1, type: 'edit', line: now, find: 'her lover.', text: 'her lover; since Day 8 she sleeps there; since Day 9 she lives there.' }], U.updatableRanges(DAY9));
    assert.ok(U.opWarnings(op).warnings.some(w => w.startsWith('Reads as a chain of dates')));
    const [ok] = U.resolveOps(DAY9, [{ id: 1, type: 'edit', line: now, find: null, text: '- Now: her boyfriend; she lives with him.' }], U.updatableRanges(DAY9));
    assert.ok(!U.opWarnings(ok).warnings.some(w => w.startsWith('Reads as a chain')));
});

test('0.7: the update lists what is true now first, and the rules for ending old facts, general lines and new entries', () => {
    const p = U.parseOps('<now>\n- Lives in Leon\'s apartment since Day 9 - Sunday 25 May.\n- Tells Ellis it is over on Tuesday 27 May.\n</now>\n<change type="remove" line="20"><reason>x</reason></change>');
    assert.deepEqual(p.now, ["- Lives in Leon's apartment since Day 9 - Sunday 25 May.", '- Tells Ellis it is over on Tuesday 27 May.']);
    assert.deepEqual(U.parseOps('<none/>').now, []);
    const sys = U.systemPrompt('Leon');
    // 0.15.3: lines the new facts make untrue are the stale-line step's; date order is code's.
    for (const part of ['<now>', '("With Leon she cries in front of him.")', 'a sentence of its own about that person', 'Never join it onto another sentence', 'The latest word wins', 'add an entry for them at the end of RELATIONSHIPS', 'Now, Wants, Hides and Speech lines say how things stand today', 'see STORY DAYS', 'quoted sample line']) assert.ok(sys.includes(part), part);
    const up = U.userPrompt({ card: 'C', title: 'Jules', sections: ['GOALS (lines 1-2)'], log: ['- a'], days: 'STORY DAYS (write dates in this form): Day 9 - Sunday 25 May' });
    assert.ok(up.includes('STORY DAYS (write dates in this form): Day 9 - Sunday 25 May') && up.includes('Return only the <now> block'));
    assert.match(U.sizeNote(7800, 5000), /Still put every lasting fact on it/);
    assert.match(U.sizeNote(7800, 5000, { tighten: true }), /cut until it is under/);
    assert.ok(U.opsCheckSystemPrompt('Leon').includes("a line that now says two things that can't both be true"));
    assert.ok(U.fixSystemPrompt('Leon').includes('For each stale line the checker listed: a change without op'));
});

test('0.7: the pass for lines no longer true gets the card, what is true now, the log and the planned changes', () => {
    const sys = U.sweepSystemPrompt('Leon');
    // 0.15.0: the sweep answers only the lines it is given, with a change or a <holds>.
    for (const part of ['<change type="edit" line="57">', '<holds line="N">untouched</holds>', '<holds line="N">unsure</holds>']) assert.ok(sys.includes(part), part);
    const ops = U.resolveOps(DAY9, [{ id: 1, type: 'edit', line: 7, find: 'alone in Ellis\'s penthouse', text: 'with Leon in his apartment' }], U.updatableRanges(DAY9));
    const up = U.sweepUserPrompt({ card: U.numberCard(DAY9), title: 'Jules', sections: ['IDENTITY (lines 6-7)'], now: ['- Lives with Leon.'], log: ['- Day 9: moved in.'], ops, days: 'STORY DAYS: x', toTest: [{ index: 6, line: 7, label: 'IDENTITY', text: '- Kept.' }] });
    assert.ok(up.includes('<now>\n- Lives with Leon.\n</now>') && up.includes('LINES TO TEST') && up.includes('line 7 (IDENTITY): - Kept.') && up.includes('L1| - Day 9: moved in.') && up.includes('STORY DAYS: x'));
    assert.ok(U.sweepUserPrompt({ card: 'C', title: 'J', sections: [], now: [], log: [], ops: [] }).includes('(not listed; use the log)'));
});

test('0.7: Tighten may condense the player\'s own entry by default, and flags only other original lines', () => {
    const persona = U.personaEntryLines(DAY9, ['Leon Kennedy', 'Leon']);
    const lines = DAY9.split('\n');
    assert.deepEqual([...persona].map(i => lines[i].trim().slice(0, 12)), ['- Now: since', '- Shared his', '- Saturday 1', '- Day 8 - Sa', '- Day 8 - Sa', '- As it grow']);
    const marked = U.markNewLines(DAY9, DAY9, U.updatableRanges(DAY9), { also: persona });
    assert.equal(marked.newLines, 6);
    assert.ok(marked.text.includes('[new] - Now: since Day 6') && !marked.text.includes('[new] - Wants: to keep him'));
    const exempt = new Set([...persona].map(i => lines[i].trim()));
    assert.deepEqual(U.lostOriginalLines('- Now: since Day 6 she knocks; since Day 7 her lover.\n- Wants: x', '- Wants: x', DAY9, { exempt }), []);
    assert.deepEqual(U.lostOriginalLines('- Wants: to keep him, the apartment and the allowance.', '- Wants: nothing.', DAY9, { exempt }), ['- Wants: to keep him, the apartment and the allowance.']);
    const t = U.tightenSystemPrompt('Leon');
    assert.ok(t.includes('at most eight dated lines') && t.includes('Write dates in full, as listed under STORY DAYS'));
    assert.ok(U.tightenUserPrompt({ card: 'C', title: 'J', sections: ['HISTORY'], tokens: 7800, limit: 5000, days: 'STORY DAYS: x' }).includes('STORY DAYS: x'));
});

// ---------------------------------------------------------------- 0.7.1

const D11 = new Map([[1, 'Day 1 - Saturday 17 May'], [9, 'Day 9 - Sunday 25 May'], [10, 'Day 10 - Monday 26 May'], [11, 'Day 11 - Tuesday 27 May']]);

test('0.7.1: "Day 1" never matches the start of "Day 10"', () => {
    assert.equal(U.expandLeadDate('  - Day 10 - Monday 26 May: she told Ellis.', D11), '  - Day 10 - Monday 26 May: she told Ellis.');
    assert.equal(U.expandLeadDate('  - Day 10, evening: x', D11), '  - Day 10 - Monday 26 May, evening: x');
    assert.equal(U.expandLeadDate('  - Day 1: x', D11), '  - Day 1 - Saturday 17 May: x');
    assert.deepEqual(U.normalizeLogLines(['- Day 10 - Monday 26 May, evening: a', '- Day 11, ~3 PM: b'], D11), ['- Day 10 - Monday 26 May, evening: a', '- Day 11 - Tuesday 27 May: b']);
});

test('0.7.1: day labels are checked against the chat headers; labels broken by 0.7.0 are repaired', () => {
    assert.deepEqual(U.checkDayLabels('  - Day 1 - Saturday 17 May0 - Monday 26 May, evening: she told Ellis.', D11), { line: '  - Day 10 - Monday 26 May, evening: she told Ellis.', repaired: true, mismatches: [] });
    assert.deepEqual(U.checkDayLabels('  - Day 9 - Monday 26 May: x', D11).mismatches, [{ found: 'Day 9 - Monday 26 May', want: 'Day 10 - Monday 26 May' }]);
    assert.deepEqual(U.checkDayLabels('  - Day 11 - Tuesday 27 May: x; since Day 10 - Monday 26 May.', D11).mismatches, []);
    assert.deepEqual(U.checkDayLabels('  - Day 30 - Monday 26 June: x', D11).mismatches, [], 'days the headers don\'t name are left alone');
    const card = 'RELATIONSHIPS\nLEON\n- Shared history:\n  - Day 1 - Saturday 17 May0 - Monday 26 May: she told Ellis.\n  - Day 9 - Monday 26 May: x\n  - Day 11 - Tuesday 27 May: y';
    const ops = U.dayLabelOps(card, D11, U.editableRanges(card));
    assert.deepEqual(ops.map(o => [o.line, o.text, o.dateFix]), [
        [4, '  - Day 10 - Monday 26 May: she told Ellis.', 'repair'],
        [5, '  - Day 10 - Monday 26 May: x', 'mismatch'],
    ]);
    const resolved = U.resolveOps(card, ops.map((o, k) => ({ ...o, id: k + 1 })), U.updatableRanges(card), { dates: D11 });
    const w = resolved.map(o => U.opWarnings(o, { dates: D11 }));
    assert.equal(w[0].untick, false, 'a repair is certain');
    assert.ok(w[1].untick && w[1].warnings[0].startsWith('Check which is right'), 'a disagreement is for you to decide');
});

test('0.7.1: what the model writes gets broken labels repaired, and wrong labels flagged as a rule break', () => {
    const card = 'RELATIONSHIPS\nLEON\n- Shared history:\n  - Day 9 - Sunday 25 May: she moved in.';
    const [a, b] = U.resolveOps(card, [
        { id: 1, type: 'add', line: 4, find: null, text: '  - Day 1 - Saturday 17 May0 - Monday 26 May: she told Ellis.' },
        { id: 2, type: 'add', line: 4, find: null, text: '  - Day 9 - Tuesday 27 May: she went back for her paints.' },
    ], U.updatableRanges(card), { dates: D11 });
    assert.deepEqual(a.result, ['  - Day 10 - Monday 26 May: she told Ellis.']);
    const w = U.opWarnings(b, { dates: D11 });
    assert.ok(w.untick && w.problems.some(p => p.includes('"Day 9 - Tuesday 27 May" doesn\'t match the chat headers, which have "Day 11 - Tuesday 27 May"')));
});

test('0.7.1: rule breaks are problems: they untick the change and go to the fix step', () => {
    const card = 'RELATIONSHIPS\nLEON\n- Now: her boyfriend.\n- Shared history:\n  - Day 9 - Sunday 25 May: she moved in.';
    const ranges = U.updatableRanges(card);
    const [chain] = U.resolveOps(card, [{ id: 1, type: 'edit', line: 3, find: null, text: '- Now: her boyfriend since Day 9; since Day 10 she has told Ellis; since Day 11 she has no key.' }], ranges);
    const wc = U.opWarnings(chain);
    assert.ok(wc.untick && wc.problems.length === 1 && wc.problems[0].startsWith('Reads as a chain of dates'));
    const [clock] = U.resolveOps(card, [{ id: 1, type: 'add', line: 5, find: null, text: '  - Day 10 - Monday 26 May: she told Ellis at 9:15 PM.' }], ranges);
    assert.ok(U.opWarnings(clock).untick && U.opWarnings(clock).problems.some(p => p.startsWith('Clock time')));
    const [cut] = U.resolveOps(card, [{ id: 1, type: 'edit', line: 3, find: null, text: '- Now: hers.' }], ranges);
    assert.deepEqual(U.opWarnings(cut).problems, [], 'what an edit cuts is shown, not a rule break');
    assert.ok(U.fixUserPrompt({ card: 'C', title: 'J', sections: [], log: [], ops: [chain], problems: [{ id: 1, kind: 'rule', text: 'Reads as a chain of dates.' }], stale: [] }).includes('#1 BREAKS A RULE: Reads as a chain of dates.'));
});

test('0.7.1: whole lines and agreeing changes are checked; story slips are kept out of the log', () => {
    const card = 'IDENTITY\n- Lives with Leon; she broke it with Leon; Ellis does not know.';
    const [op] = U.resolveOps(card, [{ id: 1, type: 'edit', line: 2, find: 'Lives with Leon', text: 'Lived with Ellis until Day 10' }], U.updatableRanges(card));
    assert.ok(U.describeOp(op).includes('NEW LINE: - Lived with Ellis until Day 10; she broke it with Leon; Ellis does not know.'));
    const sys = U.systemPrompt('Leon');
    assert.ok(sys.includes('read the whole line as it will read afterwards against what is true now') && sys.includes('Every fact you write must agree with your other changes'));
    const chk = U.opsCheckSystemPrompt('Leon');
    assert.ok(chk.includes("Read each change's whole new line") && chk.includes('Two changes that state facts that disagree with each other'));
    assert.ok(U.logSystemPrompt('Jules', 'Leon').includes('When the story contradicts itself'));
});

// ---------------------------------------------------------------- 0.8.0

const NOTEBOOK_CHAT = [
    { mes: 'old <internal_states><details><summary>📓 GM\'S NOTEBOOK</summary>\n1. [R] Jules has heard from Leon: old line.\n</details></internal_states>' },
    { mes: 'Newest reply.\n<!-- GFX_START --><internal_states><details><summary>📓 GM\'S NOTEBOOK</summary>\n1. [R] Jules has heard from Leon: his mother killed herself.\n2. [R] Jules has heard where Leon stands: he wants her to move in for good.\n3. [R] Jules told Leon: she finishes maybe once a month.\n4. [R] Dez has heard from Leon: something else.\n5. [R] Jules knows the desk man talks.\n- [R] [Jules] told [Leon]: she tells Ellis on Tuesday.\n</details></internal_states><!-- GFX_END -->' },
    { is_user: true, mes: 'My turn, no notebook.' },
];

test('0.8: notebook rows naming the character are read from the newest notebook', () => {
    assert.deepEqual(U.notebookLines(NOTEBOOK_CHAT, ['Jules', 'Jules Vaughn']), [
        '[R] Jules has heard from Leon: his mother killed herself.',
        '[R] Jules has heard where Leon stands: he wants her to move in for good.',
        '[R] Jules told Leon: she finishes maybe once a month.',
        '[R] Jules knows the desk man talks.',
        '[R] [Jules] told [Leon]: she tells Ellis on Tuesday.',
    ]);
    assert.deepEqual(U.notebookLines([{ mes: 'no block' }], ['Jules']), []);
    const t = U.trackerLines(NOTEBOOK_CHAT, ['Jules']);
    assert.ok(!t.includes('has heard from') && !t.includes('told Leon') && !t.includes('desk man'), 'tracker rows leave them out; they get their own block');
});

test('0.8: the update must put every notebook line on the card; the check reports the ones it did not', () => {
    const nb = U.notebookLines(NOTEBOOK_CHAT, ['Jules']);
    const up = U.userPrompt({ card: 'C', title: 'Jules', sections: ['RELATIONSHIPS (lines 1-9)'], log: [], notebook: nb });
    assert.ok(up.includes("NOTEBOOK: THE GAME'S RECORD OF WHAT PEOPLE SAW, HEARD, FOUND OUT, KNOW AND TOLD, LINES NAMING Jules (the game deletes these lines") && up.includes('<notebook>\n[R] Jules has heard from Leon: his mother killed herself.'));
    assert.ok(!U.userPrompt({ card: 'C', title: 'Jules', sections: [], log: [] }).includes('NOTEBOOK'), 'no block without notebook lines');
    const sys = U.systemPrompt('Leon');
    assert.ok(sys.includes('keep a Knows list of what this character has learned about Leon') && sys.includes('NOTEBOOK lines (when given)'));
    const chk = U.opsCheckUserPrompt({ card: 'C', title: 'Jules', ops: [], log: [], notebook: nb });
    assert.ok(chk.includes('must be on the card'));
    const re = U.opsCheckUserPrompt({ card: 'C', title: 'Jules', ops: [], log: [], notebook: nb, only: [] });
    assert.ok(re.includes('(a source, like the log)') && re.includes('[R] Jules told Leon'), 'the re-check of fixes gets them as a source');
    assert.ok(U.opsCheckSystemPrompt('Leon').includes('<missing>the notebook line, as it reads</missing>'));
    assert.deepEqual(U.parseOpsCheck('<missing>[R] Jules told Leon: she finishes maybe once a month.</missing>').missing, ['[R] Jules told Leon: she finishes maybe once a month.']);
    const fx = U.fixUserPrompt({ card: 'C', title: 'J', sections: [], log: [], ops: [], problems: [], stale: [], missing: ['[R] Jules told Leon: x.'] });
    assert.ok(fx.includes("NOTEBOOK LINES THE CARD DOESN'T HOLD YET (the game deletes them after this update):\n1. [R] Jules told Leon: x."));
    assert.ok(U.fixSystemPrompt('Leon').includes('<change missing="1,3,4" type="add" after="80">'));
    assert.deepEqual(U.parseOps('<change missing="2" type="add" after="9"><new>- Knows: x.</new></change>').ops[0].missing, [2]);
    assert.ok(U.tightenSystemPrompt('Leon').includes('Its Knows list keeps every item that is still true'));
});

test('0.8: the canon point keeps one form', () => {
    assert.equal(U.canonPointBody('Portrayed after the slap. Nothing after this has happened.', 'Day 11 - Tuesday 27 May'), 'Portrayed after the slap, updated with the story up to Day 11 - Tuesday 27 May. Nothing after this has happened.');
    assert.equal(U.canonPointBody('Portrayed after the slap, updated with the story up to Day 9 - Sunday 25 May. Nothing after.', 'Day 11 - Tuesday 27 May'), 'Portrayed after the slap, updated with the story up to Day 11 - Tuesday 27 May. Nothing after.');
});

// ---------------------------------------------------------------- 0.8.1

test('0.8.1: every [R] row naming the character is read; [T] rows and rows marked Untrue stay tracker rows', () => {
    const chat = [{ mes: '<internal_states><details><summary>📓 GM\'S NOTEBOOK</summary>\n1. [R] Dez saw on the thread on Day 10 that it has Jules Vaughn\'s full name; she has told no one.\n2. [R] Leon told Jules that Dez texts too much.\n3. [T] Dez thinks Leon will leave.\n4. [R] Dez believes Jules is Leon\'s cousin. Untrue.\n5. [R] Bree told Nate about the party.\n</details></internal_states>' }];
    assert.deepEqual(U.notebookLines(chat, ['Dez']), [
        "[R] Dez saw on the thread on Day 10 that it has Jules Vaughn's full name; she has told no one.",
        '[R] Leon told Jules that Dez texts too much.',
    ], 'the model decides whether she is in it or only talked about');
    const t = U.trackerLines(chat, ['Dez']);
    assert.ok(t.includes('[T] Dez thinks Leon will leave.') && t.includes('Untrue') && !t.includes('full name'));
});

test('0.8.1: the notebook rules: knowledge, secrets with who knows, what they told; only lines they are in', () => {
    const sys = U.systemPrompt('Leon');
    for (const part of ['names this character as telling, being told, seeing, overhearing, finding out or knowing something', 'anything else they found out or were told: KNOWLEDGE, or the entry for the person it is about', 'a secret: SECRETS, saying who knows it and who it is kept from', 'only mentions this character as what other people talk about']) assert.ok(sys.includes(part), part);
    const chk = U.opsCheckSystemPrompt('Leon');
    assert.ok(chk.includes('neither the log, the NOTEBOOK lines, the tracker rows nor the card') && chk.includes('The NOTEBOOK is a source just like the log'));
    assert.ok(U.opsCheckSystemPrompt('Leon', { stale: false }).includes('The NOTEBOOK is a source just like the log'), 'also when checking the fixes');
    const nb = ['[R] Dez saw x.'];
    assert.ok(U.fixUserPrompt({ card: 'C', title: 'Dez', sections: [], log: [], ops: [], problems: [], stale: [], notebook: nb }).includes('<notebook>\n[R] Dez saw x.'));
    assert.ok(!U.sweepUserPrompt({ card: 'C', title: 'Dez', sections: [], now: [], log: [], ops: [], notebook: nb }).includes('<notebook>'), '0.15.0: the sweep gets only the lines to test, what is true now and the log');
});

test('0.8.1: a card without CANON POINT gets one before its first section', () => {
    const card = 'DEZ — Supporting\n\nTHIS CHARACTER IS AN ADULT\n\nIDENTITY\n- 22.\n\nHISTORY\n- x';
    const op = U.canonOp(card, 'Day 12 - Thursday 29 May');
    assert.equal(U.applyOps(card, [op]), 'DEZ — Supporting\n\nTHIS CHARACTER IS AN ADULT\n\nCANON POINT\nCard updated with the story up to Day 12 - Thursday 29 May.\n\nIDENTITY\n- 22.\n\nHISTORY\n- x');
    assert.match(op.reason, /had no CANON POINT/);
    assert.equal(U.applyOps('IDENTITY\n- 22.', [U.canonOp('IDENTITY\n- 22.', 'Day 12 - Thursday 29 May')]), 'CANON POINT\nCard updated with the story up to Day 12 - Thursday 29 May.\n\nIDENTITY\n- 22.');
    const stamped = U.applyOps(card, [op]);
    assert.equal(U.canonOp(stamped, 'Day 12 - Thursday 29 May'), null, 'nothing to do once stamped');
    assert.equal(U.canonOp(stamped, 'Day 13 - Friday 30 May').result[0], 'Card updated with the story up to Day 13 - Friday 30 May.', 'the next update moves the date');
    const existing = U.canonOp('CANON POINT\nPortrayed after the slap. Nothing after.\n\nIDENTITY\n- x', 'Day 12 - Thursday 29 May');
    assert.equal(existing.type, 'edit');
    assert.equal(existing.result[0], 'Portrayed after the slap, updated with the story up to Day 12 - Thursday 29 May. Nothing after.');
});

// ---------------------------------------------------------------- 0.9.0: new cards

const STORY = [
    { mes: '[ 🗓️ Day 7 - Friday 23 May ]\n[Simon] (Smug, Relaxed): <gold:"measured">"The museum gets nothing until you say so."</gold>\n[Jules] (Tired): "Go."\n<internal_states><details><summary>NPC AGENDAS</summary>\n- <b>Ellis</b> | Agenda: drive home.\n</details></internal_states>' },
    { is_user: true, mes: '[Leon] (Calm): "Hi."' },
    { mes: '[ 🗓️ Day 8 - Saturday 24 May ]\n[Simon Aldridge] (Cornered):\n"I only came for the paintings."\n[Narrator] (Quiet): The hall empties.\n[Desk Man] (Bored): "Sign here."' },
    { mes: '[Simon] (Smug, Relaxed): <gold:"measured">"The museum gets nothing until you say so."</gold>' },
];

test('0.9: people who speak on screen or have an agenda row, without a card, are found and grouped', () => {
    const found = U.uncardedPeople(STORY, { known: ['Jules', 'Jules Vaughn'], persona: ['Leon Kennedy', 'Leon'] });
    assert.deepEqual(found.map(p => [p.name, p.count]), [['Simon Aldridge', 3], ['Desk Man', 1], ['Ellis', 1]]);
    assert.deepEqual(found[0].forms, ['Simon Aldridge', 'Simon']);
    assert.deepEqual(U.uncardedPeople(STORY, { known: ['Simon', 'Ellis', 'Desk Man', 'Jules'], persona: ['Leon'] }), []);
});

test('0.9: their own lines are collected with the story\'s state, tags taken out, repeats once', () => {
    assert.deepEqual(U.spokenLines(STORY, ['Simon', 'Simon Aldridge']), [
        '(Smug, Relaxed) "The museum gets nothing until you say so."',
        '(Cornered) "I only came for the paintings."',
    ]);
    assert.deepEqual(U.spokenLines(STORY, ['Nobody']), []);
});





// ---------------------------------------------------------------- 0.9.1: one heading per list

const KNOWS_CARD = `RELATIONSHIPS
LEON (the neighbor)
- Now: her boyfriend.
- Shared history:
  - Day 9 - Sunday 25 May: she moved in.
- As it grows: x.

DEZ
- Now: Leon's other girl.
- Knows:
  - Leon showers before he touches her.
- Speech: polite.`;

test('0.9.1: a Knows section is created once, with its items as plain lines under the heading', () => {
    const r = U.updatableRanges(KNOWS_CARD);
    const ops = U.resolveOps(KNOWS_CARD, [
        { id: 1, type: 'add', line: 3, find: null, text: '- Knows: his mother killed herself.' },
        { id: 2, type: 'add', line: 3, find: null, text: '- Knows: he grew up in Chicago.' },
    ], r);
    assert.deepEqual(ops[0].result, ['- Knows:', '  - his mother killed herself.']);
    assert.deepEqual(ops[1].result, ['  - he grew up in Chicago.']);
    assert.equal(U.applyOps(KNOWS_CARD, ops).split('\n').slice(1, 6).join('\n'), 'LEON (the neighbor)\n- Now: her boyfriend.\n- Knows:\n  - his mother killed herself.\n  - he grew up in Chicago.');
});

test('0.9.1: one change with several labelled lines becomes one heading and plain items', () => {
    const [op] = U.resolveOps(KNOWS_CARD, [{ id: 1, type: 'add', line: 3, find: null, text: '- Knows: his mother killed herself.\n- Knows: he grew up in Chicago.\n- Knows: he boxes.' }], U.updatableRanges(KNOWS_CARD));
    assert.deepEqual(op.result, ['- Knows:', '  - his mother killed herself.', '  - he grew up in Chicago.', '  - he boxes.']);
    const [h] = U.resolveOps(KNOWS_CARD, [{ id: 1, type: 'add', line: 3, find: null, text: '- Knows:\n- his mother killed herself.\n- he boxes.' }], U.updatableRanges(KNOWS_CARD));
    assert.deepEqual(h.result, ['- Knows:', '  - his mother killed herself.', '  - he boxes.'], 'items written flat under a heading are indented under it');
});

test('0.9.1: items for an entry that has the block go after its last line, without the label', () => {
    const lines = KNOWS_CARD.split('\n');
    const [op] = U.resolveOps(KNOWS_CARD, [{ id: 1, type: 'add', line: lines.indexOf("- Now: Leon's other girl.") + 1, find: null, text: '- Knows: nothing of hers comes upstairs.' }], U.updatableRanges(KNOWS_CARD));
    assert.deepEqual(op.result, ['  - nothing of hers comes upstairs.']);
    assert.equal(op.index, lines.indexOf('  - Leon showers before he touches her.'));
    const shared = U.resolveOps(KNOWS_CARD, [{ id: 1, type: 'add', line: 3, find: null, text: '- Shared history: Day 10 - Monday 26 May: she told Ellis.' }], U.updatableRanges(KNOWS_CARD))[0];
    assert.deepEqual(shared.result, ['  - Day 10 - Monday 26 May: she told Ellis.']);
    assert.equal(shared.index, lines.indexOf('  - Day 9 - Sunday 25 May: she moved in.'));
    const now = U.resolveOps(KNOWS_CARD, [{ id: 1, type: 'add', line: 3, find: null, text: '- Wants: him.' }], U.updatableRanges(KNOWS_CARD))[0];
    assert.deepEqual(now.result, ['- Wants: him.'], 'other fields are left as written');
});

test('0.9.1: missing notebook items come back as one change per block, covering several rows', () => {
    const sys = U.fixSystemPrompt('Leon');
    assert.ok(sys.includes('All the items that go in the same block are one change') && sys.includes('that change starts with the heading line "- Knows:"'));
    assert.deepEqual(U.parseOps('<change missing="1, 3,4" type="add" after="9"><new>- Knows:\n  - x.\n  - y.</new></change>').ops[0].missing, [1, 3, 4]);
    assert.ok(U.systemPrompt('Leon').includes('create the heading line "- Knows:" the first time') && U.systemPrompt('Leon').includes('Never repeat the label on every line'));
});

// ---------------------------------------------------------------- 0.9.2: BODY, INTIMACY, body parts named plainly

const ADULT_CARD = `MASHIRO — Lead

CANON POINT
Portrayed at the start of term. Nothing after this has happened.

IDENTITY
Kohinata Mashiro, 20, second-year art student.

RELATIONSHIPS

LEON
- Wants: him to stay.
- Speech: quiet, short.

AIKO (roommate)
- Wants: her approval.
- Speech: teasing.

LIMITS
Won't be filmed. (At a limit) "No... put it away."

SMALL HABITS
- Tucks her hair behind her ear.

APPEARANCE
- Oversized sweaters.

BODY
- Slim, small breasts, pale pink nipples.
- Bare pussy, pale lips.

INTIMACY
Likes and limits: see LIKE AND WANT and LIMITS.
Quiet at first, louder once relaxed.`;

test('0.9.2: BODY and INTIMACY are sections of their own, after RELATIONSHIPS and its entries', () => {
    const r = U.sectionRanges(ADULT_CARD);
    assert.deepEqual(r.map(x => x.kind), ['preamble', 'canon', 'identity', 'relationships', 'limits', 'habits', 'appearance', 'body', 'intimacy']);
    const lines = ADULT_CARD.split('\n');
    assert.equal(U.rangeBody(lines, r.find(x => x.kind === 'body')), '- Slim, small breasts, pale pink nipples.\n- Bare pussy, pale lips.');
    assert.equal(U.rangeBody(lines, r.find(x => x.kind === 'intimacy')), 'Likes and limits: see LIKE AND WANT and LIMITS.\nQuiet at first, louder once relaxed.');
    // Straight after RELATIONSHIPS they end its range instead of being read as people.
    const direct = 'IDENTITY\nX, 25.\n\nRELATIONSHIPS\n\nLEON\n- Wants: x.\n\nAIKO\n- Wants: y.\n\nBODY\n- Tall.\n\nINTIMACY\nLoud.';
    const d = U.sectionRanges(direct);
    assert.deepEqual(d.map(x => x.kind), ['identity', 'relationships', 'body', 'intimacy']);
    const rel = U.rangeBody(direct.split('\n'), d.find(x => x.kind === 'relationships'));
    assert.ok(rel.includes('AIKO') && !rel.includes('BODY') && !rel.includes('Tall'));
});

test('0.9.2: heading kinds: BODY and INTIMACY, never BODY LANGUAGE or BODY IMAGE', async () => {
    const P = await import('../cardparse.js');
    for (const [h, k] of [['BODY', 'body'], ['BODY (ADULTS ONLY)', 'body'], ['INTIMACY', 'intimacy'], ['INTIMATE LIFE', 'intimacy'], ['SEX AND INTIMACY', 'intimacy'],
        ['APPEARANCE', 'appearance'], ['LIMITS', 'limits'], ['WHAT THEY LIKE AND WANT', 'likes']]) {
        assert.equal(P.classifyHeading(P.headingInfo(h).core), k, h);
    }
    for (const h of ['BODY LANGUAGE', 'BODY IMAGE', 'SOMEBODY']) assert.equal(P.classifyHeading(h), null, h);
    assert.equal(P.SECTION_LABELS.body, 'Body');
    assert.equal(P.SECTION_LABELS.intimacy, 'Intimacy');
});

test('0.9.2: the updater may change BODY and INTIMACY, offered after Appearance', () => {
    const order = U.UPDATABLE.map(([k]) => k);
    assert.deepEqual(order.slice(order.indexOf('appearance'), order.indexOf('appearance') + 3), ['appearance', 'body', 'intimacy']);
    assert.deepEqual(U.updatableRanges(ADULT_CARD).map(r => r.kind), ['identity', 'relationships', 'appearance', 'body', 'intimacy']);
    const sys = U.systemPrompt('Leon');
    for (const part of [
        '- BODY changes only for something lasting on the body: a new tattoo, a piercing, a scar. Never marks, bruises, soreness or anything that fades within days.',
        '- INTIMACY changes when the story lastingly changes how they are in bed: a first time, experience gained, something they now like or refuse. Rewrite the line that no longer holds as a description of how they act and how their voice changes, never as a quoted line or a list of words.',
        '- Name body parts by their plain word (breasts, nipples, pussy, lips, clit, cock, balls, ass), never a stand-in (the pink of her, her sex, down there). The roleplay model copies the card\'s wording into the story.',
    ]) {
        assert.ok(sys.includes(part), part.slice(0, 40));
    }
});

test('0.9.2: stand-ins for body parts are found; the same words meaning something else are not', () => {
    for (const s of ['the pink of her showed swollen', 'the pale pink of her was wet', 'touched her sex', 'his sex hardened', 'reached down there',
        'heat in her core', 'her center ached', 'his length', 'his member', 'his manhood', 'her womanhood', 'nether regions', 'THE PINK OF HER']) {
        assert.equal(U.standInWords(s).length, 1, s);
    }
    for (const s of ['the pink of her lips', 'the pale pink of her nipples', 'her sex life', 'her sex drive', 'his sex-positive friends', 'her core values',
        'her core group of friends', 'her center of gravity', 'his length of service', 'a member of the band', 'the Netherlands', 'pink nipples']) {
        assert.deepEqual(U.standInWords(s), [], s);
    }
    assert.deepEqual(U.standInWords('The pink of her. Down there. down  there.'), ['the pink of her', 'down there']);
});

test('0.9.2: a section update with a stand-in is flagged', () => {
    const w = U.checkUpdate('intimacy', 'Quiet.', 'Quiet. Since Day 10, the pale pink of her flushes when he looks.');
    assert.ok(w.includes('Stand-in for a body part: the pale pink of her. Name the part plainly (breasts, nipples, pussy, lips, clit, cock, balls, ass).'));
    assert.ok(!U.checkUpdate('body', 'Slim.', 'Slim. Pale pink nipples. A rose tattoo on her hip since Day 12.').some(x => x.startsWith('Stand-in')));
});



// ---------------------------------------------------------------- 0.10: how they are with the player character, the final read

const WITH_LEON = `JULES VAUGHN — Lead character

CANON POINT
Portrayed after the slap, updated with the story up to Day 9 - Sunday 25 May.

IDENTITY
- Paid mistress of Ellis.

PERSONALITY
1. Alone: paints for hours.
2. With her closest person: Leon, since Day 9 - Sunday 25 May. With Ellis she is light and agreeable.

SPEECH AND VOICE
Cool, low and unhurried; on the back foot she promises; with Leon, since Day 9 - Sunday 25 May, the soft voice instead.
Sample lines:
1. (To Leon, dry) "And yet you showed up here."

RELATIONSHIPS

ELLIS
- Wants: to keep him.

LEON KENNEDY
- Has seen: he moved in on Tuesday 13 May.
- Now: her lover across the hall; the when hers. Since Day 9 he sets the terms.
- Wants: to be picked out loud by him, once.
- Speech: soft and asking; she speaks only when he asks.
- Knows:
 - he is from Fontana.
 - Bree: he sent her a photo.
- Shared history:
 - Day 2 - Sunday 18 May: their first night.

INTIMACY
- With Leon he leads: silent on his order.`;

test('0.10: the lines that say how she is with the player character: the entry\'s fields and the general lines naming him', () => {
    const t = U.portraitTargets(WITH_LEON, ['Leon', 'Leon Kennedy']);
    assert.equal(t.entry, 'LEON KENNEDY');
    const at = s => WITH_LEON.split('\n').findIndex(l => l.startsWith(s));
    assert.deepEqual(t.fields.map(f => f.index), [at('- Now:'), at('- Wants: to be picked'), at('- Speech: soft')]);
    assert.deepEqual(t.general.map(g => g.index), [at('2. With her closest person'), at('Cool, low and unhurried'), at('- With Leon he leads')]);
    assert.ok(!t.general.some(g => g.text.includes('And yet you showed up')), 'sample lines stay');
    assert.ok(!t.fields.some(f => /Bree|Fontana|Has seen|Knows|Shared history/.test(f.text)), 'lists and first impressions stay');
    assert.deepEqual(U.portraitTargets(WITH_LEON, []), { entry: '', fields: [], general: [] });
});

test('0.10: the scenes are the chat itself, from the last save, newest kept', () => {
    const chat = [
        { is_user: true, mes: 'old' },
        { name: 'Narrator', mes: '[Jules] (Calm): "Before the save."' },
        { is_user: true, mes: 'I say "Be her."' },
        { name: 'Narrator', mes: 'Jules laughs. <internal_states>## Physics\n- Jules: here</internal_states>' },
        { name: 'Narrator', mes: 'Somewhere else, Ellis drives.' },
        { is_user: true, mes: 'I say "Tell me about the ocean."' },
        { name: 'Narrator', mes: 'Jules talks about the ocean at her grandmother\'s for a long time.' },
    ];
    const s = U.sceneText(chat, ['Jules'], { from: 2, userName: 'Leon' });
    assert.ok(s.text.startsWith('[#2] Leon: I say "Be her."') && s.text.includes('[#3] Narrator: Jules laughs.') && s.text.includes('[#6] Narrator: Jules talks about the ocean'));
    assert.ok(!s.text.includes('Before the save') && !s.text.includes('Ellis drives') && !s.text.includes('internal_states'));
    const short = U.sceneText(chat, ['Jules'], { from: 2, userName: 'Leon', maxChars: 120 });
    assert.ok(short.cut && short.text.includes('the ocean') && !short.text.includes('Be her'));
});

test('0.10: the rewrite prompt reads the scenes to the end and describes the earlier self, not the label', () => {
    const sys = U.portraitSystemPrompt('Leon');
    for (const part of ['The latest word wins', 'is not a standing rule unless the speaker says it is', 'find that self in the card', 'Never write only the label', 'is a pointer, not the description', 'two to five plain sentences', 'a sentence of its own, never a clause joined onto another sentence', 'Only lines listed under THE LINES TO REWRITE', '<none/>']) assert.ok(sys.includes(part), part);
    const targets = U.portraitTargets(WITH_LEON, ['Leon']);
    const up = U.portraitUserPrompt({ card: U.numberCard(WITH_LEON), title: 'Jules', entry: targets.entry, targets, scenes: '[#5] Narrator: x', cut: true, log: ['- Day 9: y'], days: 'STORY DAYS: z' });
    assert.ok(up.includes(`THE LINES TO REWRITE (the entry is LEON KENNEDY):\nline ${WITH_LEON.split('\n').findIndex(l => l.startsWith('2. With her'))+1} (PERSONALITY): 2. With her closest person`) && up.includes('older scenes left out for length') && up.includes('<scenes>\n[#5] Narrator: x\n</scenes>') && up.includes('STORY DAYS: z'));
    // The other steps leave those lines to it, and the log keeps the last word of a scene.
    // 0.15.0: lines another step writes are left out of the card a step sees, not ruled out in its prompt.
    assert.ok(!U.systemPrompt('Leon', { portrait: true }).includes('LINES THAT ANOTHER STEP WRITES') && !U.sweepSystemPrompt('Leon', { portrait: true }).includes('LINES THAT ANOTHER STEP WRITES'));
    const log = U.logSystemPrompt('Jules', 'Leon');
    assert.ok(log.includes('The latest word wins') && log.includes('A "Lasting" line holds only what still holds at the end of this part') && log.includes('not only the label'));
    for (const p of [U.systemPrompt('Leon'), U.sweepSystemPrompt('Leon'), U.tightenSystemPrompt('Leon')]) assert.ok(!p.includes('short clause such as'), 'no spliced clauses');
});

test('0.10: a rewritten line may be a few sentences, and the rewrite and the final read may touch Speech and Personality', () => {
    const ranges = U.updatableRanges(WITH_LEON);
    const lines = WITH_LEON.split('\n');
    const speech = lines.findIndex(l => l.startsWith('Cool, low'));
    const now = lines.findIndex(l => l.startsWith('- Now:'));
    const long = `- Now: ${'She talks all the time with him and laughs at his jokes. '.repeat(9).trim()}`;
    const [a, b] = U.resolveOps(WITH_LEON, [
        { id: 1, type: 'edit', line: now + 1, find: null, text: long, source: 'portrait' },
        { id: 2, type: 'edit', line: speech + 1, find: null, text: 'Cool, low and unhurried; on the back foot she promises. With Leon, since Day 9 - Sunday 25 May, she talks fast and all the time.', source: 'portrait' },
    ], ranges);
    const wa = U.opWarnings(a, { personaNames: ['Leon'] });
    assert.ok(!wa.untick, wa.warnings.join(' | '));
    const wb = U.opWarnings(b, { personaNames: ['Leon'] });
    assert.ok(b.outside && !wb.untick && wb.warnings.some(w => w.includes("isn't one of the sections you ticked")));
    const tooLong = U.resolveOps(WITH_LEON, [{ id: 3, type: 'edit', line: now + 1, find: null, text: `- Now: ${'word '.repeat(160)}`, source: 'portrait' }], ranges)[0];
    assert.ok(U.opWarnings(tooLong, { personaNames: ['Leon'] }).untick);
    const plain = U.resolveOps(WITH_LEON, [{ id: 4, type: 'edit', line: now + 1, find: null, text: long }], ranges)[0];
    assert.ok(U.opWarnings(plain, { personaNames: ['Leon'] }).untick, 'the update step itself still keeps lines short');
});

test('0.10: the final read sees the card as it will be and its fixes land on the right change', () => {
    const ranges = U.updatableRanges(WITH_LEON);
    const lines = WITH_LEON.split('\n');
    const now = lines.findIndex(l => l.startsWith('- Now:'));
    const wants = lines.findIndex(l => l.startsWith('- Wants: to be picked'));
    const fontana = lines.findIndex(l => l.includes('he is from Fontana'));
    let ops = U.resolveOps(WITH_LEON, [
        { id: 1, type: 'edit', line: now + 1, find: null, text: '- Now: her lover; she talks all the time with him, she speaks only when he asks.', source: 'portrait' },
        { id: 2, type: 'add', line: fontana + 1, text: ' - he boxes.', source: 'update' },
    ], ranges);
    const after = U.cardAfter(WITH_LEON, ops);
    assert.equal(after.text, U.applyOps(WITH_LEON, ops));
    const numbered = U.numberAfter(after, ops);
    const nowAt = after.text.split('\n').findIndex(l => l.startsWith('- Now:'));
    const boxAt = after.text.split('\n').findIndex(l => l.includes('he boxes'));
    const speechAt = after.text.split('\n').findIndex(l => l.startsWith('- Speech: soft'));
    assert.ok(numbered.includes(`${nowAt + 1}| [changed] - Now:`) && numbered.includes(`${boxAt + 1}| [new]  - he boxes.`) && numbered.includes(`${speechAt + 1}| - Speech: soft`));
    const found = U.parseOps([
        `<change type="edit" line="${nowAt + 1}"><new>- Now: her lover; she talks all the time with him.</new><reason>clashed with itself</reason></change>`,
        `<change type="edit" line="${speechAt + 1}"><new>- Speech: fast and bright, all the time.</new><reason>clashes with Now</reason></change>`,
        `<change type="remove" line="${boxAt + 1}"><reason>not on the card elsewhere; cut</reason></change>`,
        `<change type="edit" line="${wants + 1}"><new>- Wants: x</new><reason>a line number that is out of the card after the changes</reason></change>`,
    ].join('\n')).ops;
    const fx = U.applyCoherence(WITH_LEON, ops, after.origin, found, ranges);
    const byId = new Map(fx.ops.map(o => [o.id, o]));
    assert.equal(byId.get(1).result[0], '- Now: her lover; she talks all the time with him.');
    assert.ok(byId.get(1).coherence && byId.get(1).coherence.before.includes('speaks only when he asks'));
    assert.ok(fx.dropped.some(o => o.id === 2) && !byId.has(2));
    const fresh = fx.ops.find(o => o.source === 'coherence' && o.result?.[0] === '- Speech: fast and bright, all the time.');
    assert.ok(fresh && !fresh.invalid && fresh.index === lines.findIndex(l => l.startsWith('- Speech: soft')));
    assert.equal(fx.revised, 2);
    ops = fx.ops;
    const final = U.applyOps(WITH_LEON, ops);
    assert.ok(final.includes('- Speech: fast and bright') && !final.includes('he boxes') && !final.includes('speaks only when he asks.\n- Wants'));
    assert.ok(U.coherenceSystemPrompt('Leon').includes('A splice') && U.coherenceSystemPrompt('Leon').includes('Add no facts'));
});

// ---------------------------------------------------------------- 0.11

const MAYA = `MAYA — Supporting character

CANON POINT
Written from the story.

IDENTITY
- Works night shifts at the downtown clinic under strict supervisors, earning decent wages.

RELATIONSHIPS
SAM
- Now: friends who eat together.
- Knows:
  - he grew up by the sea (him, Day 2 - Monday 3 March).
  - he quit his job (him, Day 3 - Tuesday 4 March).
  - his brother is in prison (Theo, Day 4 - Wednesday 5 March).
- Shared history:
   - Day 2 - Monday 3 March: met at the clinic.
- Wants: more time with him.`;

test('0.11: the prompts carry the new rules, with no names from any story', () => {
    const sys = U.systemPrompt('Sam');
    for (const part of ['is a plan: a dated line in Shared history saying it was set', 'One act is history, not behaviour', 'What a character thinks, guesses, suspects or jokes is not a fact', 'Count by occasion, never by message bubble',
        'rewrite the whole line from how the newest scene ended', 'word for word, punctuation included', 'where he stands with them and the terms he set', 'A stance stays until he takes it back on screen',
        'what they told Sam about themselves is Shared history', 'the terms he set: the Knows list',
        'Two lines never give different figures for the same thing', 'How the character took it is left out', 'An event goes in Shared history, dated']) assert.ok(sys.includes(part), part);
    const log = U.logSystemPrompt('Maya', 'Sam');
    for (const part of ['logged as a plan', 'never as what happened; a joke is logged as a joke', 'one line per occasion, not per bubble', 'where Sam says he stands and any terms he sets']) assert.ok(log.includes(part), part);
    const chk = U.opsCheckSystemPrompt('Sam');
    for (const part of ['that the log shows on one day only', 'a guess, suspicion or joke written as fact', 'Tracker rows show the current situation only', 'a manner phrase in a Shared history line', 'two lines that give different figures for the same thing', 'still assume the old home or relationship']) assert.ok(chk.includes(part), part);
    const pt = U.portraitSystemPrompt('Sam');
    assert.ok(pt.includes('Keep what still holds from the old line, in its own words') && pt.includes('Each thing is said once.'));
    assert.ok(U.checkSystemPrompt('Sam').includes('a planned event written as if it happened'));
    // 0.16.0: the fill step's own words name no one either (the v13 template it carries uses its own examples).
    const fillOwn = U.fillSystemPrompt('Maya', 'Sam').split('THE TEMPLATE (how every card')[0];
    const all = [sys, log, chk, U.sweepSystemPrompt('Sam'), pt, U.fixSystemPrompt('Sam'), U.tightenSystemPrompt('Sam'), U.coherenceSystemPrompt('Sam'), U.checkSystemPrompt('Sam'), fillOwn].join('\n');
    assert.ok(!/\b(Jules|Ellis|Alamo|Leon|Rue|Nate|Sofia|Euphoria)\b/.test(all), all.match(/\b(Jules|Ellis|Alamo|Leon|Rue|Nate|Sofia|Euphoria)\b/)?.[0]);
});

test('0.11: thought rows never reach the update as tracker rows', () => {
    const chat = [{ mes: 'Reply.<internal_states><details><summary>💞 BONDS</summary>\n- Maya | BOND 4\n- Maya thoughts: he must have seen the fire.\n- 💭 Maya wonders where he was.\n</details><details><summary>🧠 INTERNAL THOUGHTS</summary>\n- Maya: two years and she never said no to him.\n</details></internal_states>' }];
    const t = U.trackerLines(chat, ['Maya']);
    assert.ok(t.includes('BOND 4'), t);
    assert.ok(!/never said no|seen the fire|wonders/.test(t), t);
});

test('0.11: [changed] and [new] marks never reach the card', () => {
    const p = U.parseOps('<change type="edit" line="12"><new>12| [changed] - Now: friends again.</new></change><change type="add" after="12"><new>[new]   - x.</new></change><change type="edit" line="11"><find>[changed] - Now: friends</find><new>- Now: close</new></change>');
    assert.equal(p.ops[0].text, '- Now: friends again.');
    assert.equal(p.ops[1].text, '  - x.');
    assert.equal(p.ops[2].find, '- Now: friends');
    assert.equal(U.applyOps('a\nb', [{ type: 'edit', index: 1, result: ['[changed] b2'] }, { type: 'add', index: 0, result: ['  [new] - c'] }]), 'a\n  - c\nb2');
    assert.equal(U.stripNewMarks('[changed] a\n7| [new] b'), 'a\n7| b');
});

test('0.11: an edit keeps the full stop the line had', () => {
    const ops = U.resolveOps(MAYA, [{ id: 1, type: 'edit', line: 11, find: null, text: '- Now: friends who eat together and swim on weekends' }], U.updatableRanges(MAYA));
    assert.equal(ops[0].result[0], '- Now: friends who eat together and swim on weekends.');
});

test("0.11: cutting the author's words is a problem; lines added in play only get the usual warning", () => {
    const oldLine = '1. Several evenings a week, never on a set day, he comes by after work.';
    const op = { id: 1, type: 'edit', kind: 'identity', label: 'IDENTITY', oldLine, result: ['1. He comes Tuesday evenings after work.'] };
    const original = new Set([oldLine]);
    const w = U.opWarnings(op, { original });
    assert.ok(w.untick && w.problems.some(p => p.startsWith('Cuts words from the original card: ')), JSON.stringify(w));
    const plain = U.opWarnings(op, { original: new Set() });
    assert.ok(!plain.problems.length && plain.warnings.some(x => x.startsWith('Cuts from the line')));
    const kept = { ...op, result: ['1. Several evenings a week, never on a set day, he comes by after work; since Day 9 he texts first.'] };
    assert.ok(!U.opWarnings(kept, { original }).problems.length);
});

test('0.11: a kept half of an old line next to an unrelated new sentence is flagged', () => {
    const oldLine = '- Anyone who sees a visitor at the flat. She gets the person out fast.';
    const newLine = '- Anything that tips her landlord off that she has moved out. She gets the person out fast.';
    assert.deepEqual(U.joinedSentences(oldLine, newLine), ['Anything that tips her landlord off that she has moved out.', 'She gets the person out fast.']);
    assert.equal(U.joinedSentences('Talks fast. Swears.', 'Talks fast. With Sam she goes quiet.'), null, 'the per-person sentence is allowed');
    assert.equal(U.joinedSentences('She paints every night.', 'She paints every night. Painting keeps her steady.'), null, 'shares a word');
    const w = U.opWarnings({ id: 1, type: 'edit', kind: 'fears', label: 'FEARS', oldLine, result: [newLine] });
    assert.ok(w.problems.some(x => x.startsWith('Joins a sentence onto one it has nothing to do with')) && w.untick, '0.13.0: a problem, not a warning');
    assert.equal(U.joinedSentences('- Paid mistress of Ellis. He is her only client.', '- Paid mistress. He is her only client.'), null, 'a kept sentence with words cut is not a new one');
});

test('0.11: two lines in one entry that say the same, or a label twice, are found', () => {
    const ops = U.resolveOps(MAYA, [
        { id: 1, type: 'add', line: 18, text: '- Wants: more time with him.' },
        { id: 2, type: 'add', line: 7, text: '- Works night shifts at the downtown clinic under strict supervisors for decent wages.' },
    ], U.updatableRanges(MAYA));
    const found = U.nearRepeats(U.cardAfter(MAYA, ops), ['Maya', 'Sam']);
    const label = found.find(f => f.kind === 'label');
    assert.ok(label && label.ops.includes(1) && label.label === 'Wants' && label.where === 'RELATIONSHIPS / SAM', JSON.stringify(found));
    const rep = found.find(f => f.kind === 'repeat');
    assert.ok(rep && rep.ops.includes(2) && rep.where === 'IDENTITY', JSON.stringify(found));
    assert.deepEqual(U.nearRepeats(U.cardAfter(MAYA, [])), [], 'nothing a change wrote, nothing found');
});

test('0.11: list items take the first item\'s indent; a Knows item without who told them is noted', () => {
    const ops = U.resolveOps(MAYA, [
        { id: 1, type: 'add', line: 15, text: '- he boxes on Fridays (Day 5 - Thursday 6 March).' },
        { id: 2, type: 'add', line: 17, text: '  - Day 3 - Tuesday 4 March: he cooked for her.' },
        { id: 3, type: 'add', line: 15, text: '- he can sail (him, Day 5 - Thursday 6 March).' },
    ], U.updatableRanges(MAYA));
    assert.equal(ops[0].result[0], '  - he boxes on Fridays (Day 5 - Thursday 6 March).');
    assert.ok(ops[0].tagNote && /doesn't say who told them/.test(ops[0].tagNote));
    assert.ok(U.opWarnings(ops[0]).warnings.includes(ops[0].tagNote));
    assert.equal(ops[1].result[0], '   - Day 3 - Tuesday 4 March: he cooked for her.');
    assert.ok(ops[1].indentFit);
    assert.ok(!ops[2].tagNote && !ops[2].indentFit);
    assert.deepEqual(U.sourceTag('  - x (her, Day 12 - Wednesday 28 May).'), { text: 'her, Day 12 - Wednesday 28 May', who: true, date: true });
});

test('0.11: the size check warns by tier and never cuts', () => {
    assert.equal(U.cardTier(`MAYA — Supporting character\n${'x'.repeat(20000)}`).tier, 'supporting', 'a tier the card names wins');
    assert.deepEqual(U.cardTier('x'.repeat(3000)), { tier: 'minor', limit: 700, named: false });
    assert.equal(U.cardTier('x'.repeat(8000)).limit, 1800);
    assert.deepEqual(U.cardTier('x'.repeat(20000), 7000), { tier: 'lead', limit: 7000, named: false });
    assert.equal(U.cardTier('x'.repeat(20000), 0).limit, 0, '0: no lead warning');
    const w = U.sizeWarnings(MAYA, { tier: 'minor', limit: 100, personaNames: ['Sam'], share: 30 });
    assert.equal(w.warnings.length, 2, JSON.stringify(w));
    assert.ok(w.warnings[0].startsWith('Over the minor card warning of 100 tokens') && w.warnings[1].startsWith('The entry for Sam is ≈'));
    assert.deepEqual(U.sizeWarnings(MAYA, { tier: 'lead', limit: 0, personaNames: ['Sam'] }).warnings, []);
});

// ---------------------------------------------------------------- 0.12.0: sources first, and the checks on them

const SRC_CARD = `JULES — Lead character

PERSONALITY
1. Alone: paints.

SPEECH AND VOICE
Cool and low.

RELATIONSHIPS

ELLIS
- Now: kept by him.
- Wants: the money.
- Shared history:
  - Day 30 - Thursday 12 June: dinner.

LEON (the man in the other apartment on her floor)
- Now: neighbours.
- Speech: plain questions.
- Knows:
  - plays poker (him, Day 2 - Sunday 18 May).
- Shared history:
  - Day 2 - Sunday 18 May: met in the hall.

CONTRADICTIONS
- Says one thing.
- Does another.`;

const SRC_CHAT = [
    { is_user: false, name: 'Narrator', mes: '[ 🕰️ 09:00 PM | 🗓️ Day 38 - Friday 20 June | 📍 Hall ]\nJules says, "I always text first when I want something."' },
    { is_user: true, name: 'Leon', mes: 'I say "Leave Sofia out of this, I\'m asking about you."' },
    { is_user: false, name: 'Narrator', mes: '[ 🕰️ 09:00 PM | 🗓️ Day 39 - Saturday 21 June | 📍 Hall ]\nJules texts Ellis, "It\'s over."' },
];

const SRC_LOG = [
    '- Day 38 - Friday 20 June: Jules said "I always text first when I want something." (#0)',
    '- Day 39 - Saturday 21 June: Leon said "Leave Sofia out of this, I\'m asking about you." (#1)',
    '- Day 39 - Saturday 21 June: Jules texted Ellis "It\'s over." (#2)',
];

const SRC = { log: SRC_LOG, extra: [], chat: SRC_CHAT };
const srcOp = (o) => U.resolveOps(SRC_CARD, [{ id: 1, find: null, source: 'update', ...o }], U.updatableRanges(SRC_CARD))[0];

test('0.12.0: log lines without a message number, or with a quote the story part doesn\'t have, are marked', () => {
    const items = [{ kind: 'message', from: 1, to: 1, text: '[#1] Leon: I say "Leave Sofia out of this, I\'m asking about you."' }, { kind: 'summary', from: -1, to: -1, text: 'They argued in the hall.' }];
    const out = U.checkLogLines([
        '- Day 39: Leon said "Leave Sofia out of this, I\'m asking about you." (#1)',
        '- Day 39: Leon said "Sofia is off the table." (#1)',
        '- Day 39: they argued in the hall.',
        '- Day 38: they argued. (summary)',
    ], items);
    assert.equal(out[0], '- Day 39: Leon said "Leave Sofia out of this, I\'m asking about you." (#1)');
    assert.ok(out[1].endsWith('[quote not found]'));
    assert.ok(out[2].endsWith('[no source]'));
    assert.equal(out[3], '- Day 38: they argued. (summary)');
    assert.deepEqual(U.quotesIn('she said "one... two words here" and "ok"'), ['two words here']);
});

test('0.12.0: the log prompt asks for message numbers and exact words; changes open with their source', () => {
    const log = U.logSystemPrompt('Jules', 'Leon');
    assert.ok(log.includes('End every line with the message it comes from') && log.includes('copied letter for letter in quotes') && log.includes('never reworded inside the quotes'));
    const sys = U.systemPrompt('Leon');
    assert.ok(sys.includes('name the log lines the change rests on by their numbers (L12, L15)') && sys.includes('<source>L12, L15 (the numbers of the log lines it rests on)</source>'), '0.15.0: sources are log line numbers');
    assert.ok(sys.includes('needs log lines from two different days in its source'));
    const p = U.portraitSystemPrompt('Leon');
    assert.ok(p.includes('Now carries no date') && p.includes('six to twelve words'), '0.15.7: short portrait sources');
    assert.ok(U.coherenceSystemPrompt('Leon').includes('A sentence that doesn\'t read') && U.coherenceSystemPrompt('Leon').includes('never split one line of a list into two'));
    assert.ok(U.opsCheckSystemPrompt('Leon').includes('what its SOURCE says'));
    const [op] = U.parseOps('<change type="edit" line="3"><source>- Day 39: x (#2)</source><new>y</new></change>').ops;
    assert.equal(op.sourceText, '- Day 39: x (#2)');
    assert.ok(U.describeOp({ ...op, id: 1, result: ['y'], oldLine: 'x' }).includes('SOURCE: - Day 39: x (#2)'));
});

test('0.12.0: a change with no source, or a source not in the log, is a problem', () => {
    const none = srcOp({ type: 'edit', line: 13, text: '- Wants: out.' });
    assert.ok(U.opWarnings(none, { src: SRC }).problems.some(p => p.startsWith('No source quoted')));
    const made = srcOp({ type: 'edit', line: 13, text: '- Wants: out.', sourceText: '- Day 39 - Saturday 21 June: Jules told Ellis she wants out. (#2)' });
    assert.ok(U.opWarnings(made, { src: SRC }).problems.some(p => p.startsWith('Source not in the log')));
    const marked = srcOp({ type: 'edit', line: 13, text: '- Wants: out.', sourceText: '- Day 39: Jules said "never again". (#2) [quote not found]' });
    assert.ok(U.opWarnings(marked, { src: { ...SRC, log: [...SRC_LOG, '- Day 39: Jules said "never again". (#2) [quote not found]'] } }).problems.some(p => p.includes('[quote not found]')));
    const dates = srcOp({ type: 'edit', line: 4, text: '1. Alone: paints.', sourceText: '' });
    assert.ok(dates.invalid, 'an edit that changes nothing is invalid, not checked');
    // 0.13.0: the final read needs no source while it only cuts; a word it adds needs a quoted message.
    assert.ok(U.opWarnings({ ...srcOp({ type: 'edit', line: 13, text: '- Wants: out.' }), source: 'coherence' }, { src: SRC }).problems.some(p => p.startsWith('Adds words the line didn\'t have (out)')));
    const line13 = srcOp({ type: 'edit', line: 13, text: '- Wants: out.' }).oldLine;
    const cut = line13.replace(/[,;] [^,;]*\.?$/, '.');
    if (cut !== line13) assert.deepEqual(U.opWarnings({ ...srcOp({ type: 'edit', line: 13, text: cut }), source: 'coherence' }, { src: SRC }).problems, [], 'a cut needs no source');
});

test('0.12.0: a Knows line from his words needs his words quoted', () => {
    const bad = srcOp({ type: 'add', line: 21, text: '  - Sofia is back off the table (him, Day 39 - Saturday 21 June).', sourceText: '- Day 39 - Saturday 21 June: Jules texted Ellis "It\'s over." (#2)' });
    assert.ok(U.opWarnings(bad, { src: SRC, personaNames: ['Leon'] }).problems.some(p => p.startsWith('A Knows line from his words')));
    const good = srcOp({ type: 'add', line: 21, text: '  - wants her answer about herself, not about Sofia (him, Day 39 - Saturday 21 June).', sourceText: SRC_LOG[1] });
    assert.ok(!U.opWarnings(good, { src: SRC, personaNames: ['Leon'] }).problems.some(p => p.startsWith('A Knows line from his words')));
});

test('0.12.0: a behaviour line from one day is a problem unless it is the character\'s own words', () => {
    const one = srcOp({ type: 'edit', line: 19, text: '- Speech: when he counts her nights she counts his, out loud and exact.', sourceText: SRC_LOG[2] });
    assert.ok(U.opWarnings(one, { src: SRC }).problems.some(p => p.startsWith('From one day only (Day 39)')));
    const two = srcOp({ type: 'edit', line: 19, text: '- Speech: texts first when she wants something, and says so plainly.', sourceText: `${SRC_LOG[0]}\n${SRC_LOG[2]}` });
    assert.ok(!U.opWarnings(two, { src: SRC }).problems.some(p => p.startsWith('From one day')));
    const own = srcOp({ type: 'edit', line: 13, text: '- Wants: to text first whenever she wants something from him.', sourceText: SRC_LOG[0] });
    assert.ok(!U.opWarnings(own, { src: SRC }).problems.some(p => p.startsWith('From one day')), 'her own words saying it is hers are enough');
    const small = srcOp({ type: 'edit', line: 19, text: '- Speech: plain questions, short.', sourceText: SRC_LOG[2] });
    assert.ok(!U.opWarnings(small, { src: SRC }).problems.some(p => p.startsWith('From one day')), 'an edit that adds almost nothing is not a new behaviour');
});

test('0.12.0: a number or time the source doesn\'t have is a problem', () => {
    const op = srcOp({ type: 'add', line: 15, text: '  - Day 39 - Saturday 21 June: texted Ellis it is over, with dinner at eight set.', sourceText: SRC_LOG[2] });
    const w = U.opWarnings(op, { src: SRC });
    assert.ok(w.problems.some(p => p.startsWith('"eight" isn\'t in its source')));
    assert.ok(!w.problems.some(p => /"39"|"21"/.test(p)), 'numbers inside the date label don\'t count');
});

test('0.12.0: Now with a date or a chain of events, running verdicts and message counts are problems', () => {
    const dated = srcOp({ type: 'edit', line: 18, text: '- Now: together since the hall; on Day 39 she told him the truth.', sourceText: SRC_LOG[1] });
    assert.ok(U.opWarnings(dated).problems.some(p => p.startsWith('Now has a date')));
    const chain = srcOp({ type: 'edit', line: 18, text: '- Now: She kept writing through his silence. She has owned it. She has asked him to stay.', sourceText: SRC_LOG[1] });
    const cw = U.opWarnings(chain).problems;
    assert.ok(cw.some(p => p.startsWith('Now reads as a chain of events')) && cw.some(p => p.startsWith('Running verdict: "kept writing"')));
    const count = srcOp({ type: 'edit', line: 13, text: '- Wants: him; she sent seven texts in two sittings.', sourceText: SRC_LOG[2] });
    assert.ok(U.opWarnings(count).problems.some(p => p.startsWith('Counts messages: "seven texts"')));
    const fine = srcOp({ type: 'edit', line: 18, text: '- Now: together; she is scared of losing him.', sourceText: SRC_LOG[1] });
    assert.deepEqual(U.opWarnings(fine).problems, []);
});

test('0.12.0: an event retold in more than two places is a problem on each retelling', () => {
    const card = SRC_CARD;
    const ranges = U.updatableRanges(card);
    const ops = U.resolveOps(card, [
        { id: 1, type: 'add', line: 15, find: null, text: '  - Day 39 - Saturday 21 June: texted Ellis that the arrangement is finished.', source: 'update' },
        { id: 2, type: 'edit', line: 13, find: null, text: '- Wants: out of the arrangement, finished since she texted him.', source: 'update' },
        { id: 3, type: 'edit', line: 12, find: null, text: '- Now: she texted him on Day 39.', source: 'update' },
        { id: 4, type: 'edit', line: 4, find: null, text: '1. Alone: paints; the arrangement she texted finished.', source: 'update' },
        { id: 5, type: 'edit', line: 18, find: null, text: '- Now: neighbours; she texted Ellis the arrangement is finished.', source: 'update' },
    ], ranges);
    const r = U.retellings(ops, ['Jules', 'Leon']);
    assert.ok(r.has(2) && r.has(3) && r.has(5) && !r.has(1), [...r.entries()].join(' | '));
    assert.ok(r.get(3).startsWith('Retells the Day 39 event, also in'));
    assert.equal(U.retellings(ops.slice(0, 3), ['Jules', 'Leon']).size, 0, 'two places are allowed');
});

test('0.12.0: a list line written without its "- " gets it back', () => {
    const card = SRC_CARD;
    const ranges = U.editableRanges(card);
    const [split] = U.resolveOps(card, [{ id: 1, type: 'edit', line: 26, find: null, text: '- Says one thing.\nSays it twice.', source: 'coherence' }], ranges);
    assert.deepEqual(split.result, ['- Says one thing.', '- Says it twice.']);
    assert.ok(split.bulletFit && U.opWarnings(split).warnings.includes('Put back the "- " the lines around it have.'));
    const [added] = U.resolveOps(card, [{ id: 1, type: 'add', line: 26, find: null, text: 'Means a third.', source: 'update' }], ranges);
    assert.deepEqual(added.result, ['- Means a third.']);
    const [para] = U.resolveOps(card, [{ id: 1, type: 'edit', line: 7, find: null, text: 'Cool, low and slow.', source: 'update' }], ranges);
    assert.ok(!para.bulletFit, 'a paragraph section stays a paragraph');
});

test('0.12.0: the persona entry is found by the name at the start of its heading, and a missing one is said', () => {
    const lines = SRC_CARD.split('\n');
    const entry = [...U.personaEntryLines(SRC_CARD, ['Leon Kennedy', 'Leon'])].map(i => lines[i].trim());
    assert.ok(entry.includes('- Now: neighbours.') && !entry.includes('- Now: kept by him.'));
    const long = SRC_CARD.replace('LEON (the man in the other apartment on her floor)', `LEON (${'the man in the other apartment on her floor, '.repeat(4)}who plays cards)`);
    assert.ok([...U.personaEntryLines(long, ['Leon'])].map(i => long.split('\n')[i].trim()).includes('- Now: neighbours.'));
    const none = U.sizeWarnings(SRC_CARD, { tier: 'lead', limit: 7000, personaNames: ['Marcus'], share: 30 });
    assert.ok(none.warnings.some(w => w.startsWith('Couldn\'t find the entry for Marcus')) && !none.entryFound);
    const big = SRC_CARD.replace('- Now: neighbours.', `- Now: ${'neighbours who talk in the hall. '.repeat(40)}`);
    const w = U.sizeWarnings(big, { tier: 'lead', limit: 1000, personaNames: ['Leon'], share: 30 });
    assert.ok(w.entryFound && w.warnings.some(x => x.includes('over 30% of the card\'s limit')));
});

test('0.12.0: history lines nothing else on the card refers to are found, and come unticked', () => {
    const card = SRC_CARD.replace('  - Day 2 - Sunday 18 May: met in the hall.', '  - Day 2 - Sunday 18 May: met in the hall.\n  - Day 12 - Wednesday 28 May: doesn\'t drink around people.').replace('1. Alone: paints.', '1. Alone: paints in the hall.');
    const idx = U.unreferencedHistory(card, ['Leon'], ['Jules']);
    const lines = card.split('\n');
    assert.deepEqual(idx.map(i => lines[i].trim()), ['- Day 12 - Wednesday 28 May: doesn\'t drink around people.']);
    const [rm] = U.resolveOps(card, idx.map(i => ({ id: 9, type: 'remove', line: i + 1, find: null, text: '', source: 'history' })), U.updatableRanges(card));
    assert.ok(U.opWarnings(rm).untick);
});

// ---------------------------------------------------------------- 0.12.1

const DAYS_CHAT = [
    { mes: '[ 🕰️ 9:00 AM | 🗓️ Day 33 - Wednesday 18 June | 📍 Flat ]\nMorning.' }, // 0
    { is_user: true, mes: 'I sleep.' }, // 1
    { mes: '[ 🕰️ 8:00 AM | 🗓️ Day 34 - Thursday 19 June | 📍 Flat ]\nShe wakes.' }, // 2
    { is_user: true, mes: 'I call her.' }, // 3
    { mes: '[ 🕰️ 9:00 PM | 🗓️ Day 34 - Thursday 19 June | 📍 Bar ]\nShe answers.' }, // 4
    { is_user: true, mes: 'Next day.' }, // 5
    { mes: '[ 🕰️ 1:00 PM | 🗓️ Day 36 - Saturday 21 June | 📍 Park ]\nThey walk.' }, // 6
    { mes: '[ 🕰️ 6:00 PM | 🗓️ Day 39 - Tuesday 24 June | 📍 Flat ]\nShe texts.' }, // 7
];

test('0.12.1: the CANON POINT stamp, its day and the first message of that day', () => {
    const card = 'JULES — Lead character\n\nCANON POINT\nPortrayed after the slap, updated with the story up to Day 34 - Thursday 19 June. Nothing after.\n\nIDENTITY\n- x';
    assert.equal(U.canonStamp(card), 'Day 34 - Thursday 19 June');
    assert.equal(U.canonStamp('JULES\n\nIDENTITY\n- updated with the story up to Day 2.'), '', 'only the CANON POINT counts');
    assert.equal(U.dayOf('Day 34 - Thursday 19 June'), 34);
    assert.equal(U.dayOf('Saturday 21 June', DAYS_CHAT), 36, 'a date without a day number is looked up in the headers');
    assert.equal(U.dayOf('', DAYS_CHAT), null);
    assert.equal(U.firstMessageOfDay(DAYS_CHAT, 34), 1, "the player's message before the day's first reply belongs to that day");
    assert.equal(U.firstMessageOfDay(DAYS_CHAT, 35), 5, 'a day the chat skips: the next day it has');
    assert.equal(U.firstMessageOfDay(DAYS_CHAT, 40), null);
    assert.equal(U.dayAtMessage(DAYS_CHAT, 5), 34);
});

test('0.12.1: reading again keeps the log lines from before the start', () => {
    const lines = ['- Day 33 - Wednesday 18 June: a (#0)', '- Day 34 - Thursday 19 June: b (#2, #4)', '- Day 33 - Wednesday 18 June: c (summary)', '- Day 34 - Thursday 19 June: d', '- undated: e', '- Day 36 - Saturday 21 June: f (#6) [quote not found]'];
    assert.deepEqual(U.keepLogBefore(lines, 1, DAYS_CHAT), ['- Day 33 - Wednesday 18 June: a (#0)', '- Day 33 - Wednesday 18 June: c (summary)', '- undated: e']);
    assert.deepEqual(U.keepLogBefore(lines, 6, DAYS_CHAT), ['- Day 33 - Wednesday 18 June: a (#0)', '- Day 34 - Thursday 19 June: b (#2, #4)', '- Day 33 - Wednesday 18 June: c (summary)', '- Day 34 - Thursday 19 June: d', '- undated: e']);
});

test('0.12.1: where a run starts', () => {
    const stamp = { date: 'Day 34 - Thursday 19 June', day: 34, from: 1 };
    const saved = { day: 39, storyDate: 'Day 39 - Tuesday 24 June' };
    // A restored card, older than its last saved update: reads again from its stamped day by itself.
    const auto = U.readStart({ choice: 'continue', stamp, saved, hasLog: true, chatLength: 8 });
    assert.equal(auto.from, 1);
    assert.ok(auto.note.includes('card stamped Day 34 - Thursday 19 June, but last saved at Day 39 - Tuesday 24 June'), auto.note);
    // The usual case: stamp and save point agree, so it continues where the log left off.
    assert.deepEqual(U.readStart({ choice: 'continue', stamp: { ...stamp, day: 39, from: 7 }, saved, hasLog: true, chatLength: 8 }), { from: null, rebuild: false, note: '' });
    assert.equal(U.readStart({ choice: 'continue', stamp, saved, hasLog: false, chatLength: 8 }).from, null, 'no log: a first run, as before');
    assert.equal(U.readStart({ choice: 'continue', stamp, saved: null, hasLog: true, chatLength: 8 }).from, null, 'no save point: nothing to compare');
    assert.equal(U.readStart({ choice: 'stamp', stamp, hasLog: false, chatLength: 8 }).from, 1);
    assert.match(U.readStart({ choice: 'stamp', stamp: { date: 'Day 90 - x', day: 90, from: null }, chatLength: 8 }).note, /isn't in the chat headers/);
    assert.match(U.readStart({ choice: 'stamp', stamp: { date: '', day: null, from: null }, chatLength: 8 }).note, /no stamp/);
    assert.deepEqual(U.readStart({ choice: 'start', chatLength: 8 }), { from: null, rebuild: true, note: 'reads the whole story again' });
    assert.equal(U.readStart({ choice: 'message', pick: 5, chatLength: 8 }).from, 5);
    assert.equal(U.readStart({ choice: 'message', pick: 0, chatLength: 8 }).from, 0);
    assert.equal(U.readStart({ choice: 'message', pick: 8, chatLength: 8 }).from, null);
    assert.equal(U.readStart({ choice: 'message', pick: null, chatLength: 8 }).from, null);
});

// ---------------------------------------------------------------- 0.12.2

test('0.12.2: his stances are logged in his words, must reach Knows, and are never dropped', () => {
    assert.ok(U.logSystemPrompt('Jules', 'Sam').includes('write it as its own line starting "Stance:", with his words in quotes exactly as he said them'));
    assert.ok(U.systemPrompt('Sam').includes('A stance or term he states (every "Stance:" log line) goes in Knows with his words in quotes'));
    const fx = U.fixSystemPrompt('Sam');
    assert.ok(fx.includes('A Knows item about where Sam stands or a term he set is never dropped') && fx.includes('<change stance="1,2" type="add" after="80">'));
    const fu = U.fixUserPrompt({ card: 'C', title: 'J', sections: [], log: [], ops: [], problems: [], stale: [], stances: ['- Day 39 - Tuesday 24 June: Stance: "That Tuesday might still cost you me." (#812)'] });
    assert.ok(fu.includes("STANCES THE CARD DOESN'T HOLD YET") && fu.includes('1. - Day 39') && fu.includes('Fix the missing stances'));
    assert.deepEqual(U.parseOps('<change stance="1,2" type="add" after="9"><new>  - "x y z" (him, Day 39)</new></change>').ops[0].stance, [1, 2]);
    const log = ['- Day 39 - Tuesday 24 June: Stance: "That Tuesday might still cost you me." (#812)', '- Day 39 - Tuesday 24 June: she texts Ellis. (#813)', '- Day 39 - Tuesday 24 June: Stance: "Every time you say you love me I will think of you with him." (#815)'];
    const st = U.stanceLines(log);
    assert.equal(st.length, 2);
    const card = 'JULES\n\nRELATIONSHIPS\nSAM\n- Now: together.\n- Knows:\n  - "That Tuesday might still cost you me." (him, Day 39 - Tuesday 24 June)\n\nAPPEARANCE\n- Tall.';
    assert.deepEqual(U.missingStances(st, card, ['Sam']), [st[1]]);
    assert.deepEqual(U.missingStances(st, 'JULES\n\nRELATIONSHIPS\nSAM\n- Now: x.', []), st, 'no entry found: both missing');
    assert.ok(U.isStanceItem({ list: 'knows', result: ['  - "That Tuesday might still cost you me." (him, Day 39)'], sourceText: '' }, st));
    assert.ok(U.isStanceItem({ list: 'knows', result: ['  - x'], sourceText: '- Day 39: Stance: "a b c" (#1)' }, st));
    assert.ok(!U.isStanceItem({ list: 'shared history', result: ['  - "That Tuesday might still cost you me."'] }, st));
});

test('0.12.2: texts in framed phone inserts reach the story; the framed state block does not', () => {
    const mes = 'She looks at her phone.\n<!-- GFX_START --><div class="phone"><style>.x{color:red}</style><div><b>Jules</b> 9:41 PM</div><div>I told him it\'s over.</div></div><!-- GFX_END -->\n<!-- GFX_START --><internal_states><details><summary>🧠 INTERNAL THOUGHTS</summary>- Jules: maybe never.</details></internal_states><!-- GFX_END -->\n<!-- GFX_START --><details><summary>💞 BONDS</summary>- Jules | BOND 4</details><!-- GFX_END -->';
    const t = U.tagless(U.storyProse(mes));
    assert.ok(t.includes("I told him it's over.") && t.includes('She looks at her phone.'), t);
    assert.ok(!/maybe never|BOND 4|color:red/.test(t), t);
    const items = U.storyItems([{ name: 'Narrator', mes }], null, { userName: 'Sam' }).items;
    assert.ok(items[0].text.includes("I told him it's over."));
});

test('0.12.2: when something ended, the sweep answers each line that may rest on it', () => {
    const card = ['JULES — Lead character', '', 'CANON POINT', 'Written, updated with the story up to Day 34 - Thursday 19 June.', '', 'IDENTITY', '- Kept by Ellis in the penthouse.', '', 'GOALS', '- Paint for a show.', '', 'CONTRADICTIONS', '- Wants to be chosen out loud; lives as a secret.', '', 'RELATIONSHIPS', 'ELLIS', '- Now: pays for everything.', '- Shared history:', '  - Day 9 - Sunday 25 May: dinner.', '', 'RUE', '- Wants: her away from her and from the arrangement.', '- Knows:', '  - x (her, Day 3 - Monday 19 May).', '', 'APPEARANCE', '- Tall, and the arrangement shows in her clothes.'].join('\n');
    const t = U.linesToTest(card, { now: ['- She ended the arrangement with Ellis on Day 39.'] });
    const at = n => t.find(x => x.index === n - 1);
    assert.ok(at(7)?.named, 'names Ellis');
    // 0.15.0: only lines that name what ended are tested; the update rewrites the ended person's own entry.
    assert.ok(at(22)?.named, '"the arrangement"');
    assert.ok(at(27)?.named, 'a named line in any section');
    assert.ok(!at(19) && !at(24), 'lists are left out');
    assert.deepEqual(U.linesToTest(card, { now: ['- Lives with Sam.'] }), [], 'nothing ended: nothing to test');
    assert.ok(!U.linesToTest(card, { now: ['- She ended it with Ellis.'], skip: new Set([6]) }).some(x => x.index === 6), 'skipped lines stay out');
    assert.deepEqual([...U.parseHolds('<holds line="10">she still paints</holds>').entries()], [[10, 'she still paints']]);
    const up = U.sweepUserPrompt({ card: 'C', title: 'J', sections: [], now: [], log: [], ops: [], toTest: [{ index: 12, line: 13, label: 'CONTRADICTIONS', text: '- Wants to be chosen out loud; lives as a secret.' }] });
    assert.ok(up.includes('LINES TO TEST') && up.includes('line 13 (CONTRADICTIONS): - Wants to be chosen out loud; lives as a secret.') && up.includes('Answer every line under LINES TO TEST with one <change> or one <holds>.'));
    assert.ok(U.sweepSystemPrompt('Sam').includes('<holds line="N">L12</holds>') && U.sweepSystemPrompt('Sam').includes('<holds line="N">untouched</holds>'));
});

test('0.12.2: one event once per section', () => {
    const ops = [
        { id: 1, type: 'edit', label: 'IDENTITY', index: 5, oldLine: '- Kept by Ellis.', result: ['- Ended it with Ellis on Day 39.'] },
        { id: 2, type: 'add', label: 'IDENTITY', index: 5, oldLine: '- Kept by Ellis.', result: ['- On Day 39 she ended the arrangement.'] },
        { id: 3, type: 'add', label: 'RELATIONSHIPS / ELLIS', list: 'shared history', index: 20, result: ['  - Day 39 - Tuesday 24 June: she ended it.'] },
        { id: 4, type: 'edit', label: 'GOALS', index: 9, oldLine: '- Paint.', result: ['- Paint, since Day 39 without him.'] },
    ];
    const r = U.retellings(ops, ['Jules']);
    assert.match(r.get(2) || '', /Says the Day 39 event twice in IDENTITY/);
    assert.ok(!r.has(1) && !r.has(4) && !r.has(3), JSON.stringify([...r]));
});

test('0.12.2: new lines after the same line go in date order', () => {
    const content = 'X\n- Shared history:\n  - Day 33 - Wednesday 18 June: a.\nEND';
    const ops = [
        { id: 1, type: 'add', index: 2, result: ['  - Day 35 - Friday 20 June: c.'] },
        { id: 2, type: 'add', index: 2, result: ['  - Day 36 - Saturday 21 June: d.'] },
        { id: 3, type: 'add', index: 2, result: ['  - Day 34 - Thursday 19 June: b.'] },
    ];
    assert.equal(U.applyOps(content, ops), 'X\n- Shared history:\n  - Day 33 - Wednesday 18 June: a.\n  - Day 34 - Thursday 19 June: b.\n  - Day 35 - Friday 20 June: c.\n  - Day 36 - Saturday 21 June: d.\nEND');
    const after = U.cardAfter(content, ops);
    assert.equal(after.text, U.applyOps(content, ops));
    assert.equal(U.outOfOrder(after).size, 0);
    // A new line put after a later old line is still out of order: warned, not moved.
    const late = 'X\n- Shared history:\n  - Day 36 - Saturday 21 June: d.\n  - Day 37 - Sunday 22 June: e.\nEND';
    const bad = U.cardAfter(late, [{ id: 9, type: 'add', index: 3, result: ['  - Day 34 - Thursday 19 June: b.'] }]);
    assert.match(U.outOfOrder(bad).get(9) || '', /Out of date order: Day 34 comes after Day 37/);
    assert.deepEqual(U.orderAdds([{ result: ['- undated'] }, { result: ['- Day 5: x'] }, { result: ['- Day 2: y'] }]).map(o => o.result[0]), ['- undated', '- Day 2: y', '- Day 5: x']);
});

// ---------------------------------------------------------------- 0.12.3

const LINT_CARD = [
    'MAYA — Lead character', '',
    'CANON POINT', 'Written, updated with the story up to Day 39 - Tuesday 24 June.', '',
    'IDENTITY',
    '- Paid companion of Theo until she ended the arrangement on Day 39 - Tuesday 24 June.',
    '- Her terms with Theo, until she ended the arrangement: paid, and exclusive.',
    '- Being called a kept thing makes her cold; she keeps everything waxed.', '',
    'SPEECH AND VOICE', 'Cool and low.', 'Sample lines:', '1. (Cold) "I texted you seven times."', '',
    'LIMITS', '- Hidden from Theo; he was told a friend.', '- Hidden from Theo; he was told the boxes were storage.', '',
    'RELATIONSHIPS', '', 'SAM',
    '- Now: since Day 32 she has sent him seven texts in two sittings.',
    '- Knows:',
    '  - he swims every day (him, Days 3-5).',
    '  - he grew up by the sea (him, Day 8 - Saturday 24 May).',
    '  - "That Tuesday might still cost you me." (him, Day 39 - Tuesday 24 June)',
    '  - "J says hi." (him, Day 14 - Friday 30 May)',
    '- Shared history:',
    '  - Day 30 - Sunday 15 June: he ended it.',
    '  - Day 32 - Tuesday 17 June: she texted him.',
    '  - Day 31 - Monday 16 June: she knocked.', '',
    'APPEARANCE', '- Tall.',
].join('\n');

test('0.12.3: the code checks run on every line of the card', () => {
    const found = U.cardLint(LINT_CARD);
    const at = (n, kind) => found.find(f => f.index === n - 1 && f.kind === kind);
    assert.ok(at(23, 'count'), 'a carried-over line that counts texts');
    assert.ok(at(8, 'repeat') && at(8, 'repeat').other === 6, 'the same event twice in IDENTITY');
    assert.ok(at(28, 'order') && /Day 14 comes after Day 39/.test(at(28, 'order').problem), 'Knows by its one-day source tag');
    assert.ok(at(32, 'order') && /Day 31 comes after Day 32/.test(at(32, 'order').problem), 'Shared history by its lead date');
    assert.ok(!found.some(f => f.index === 8), '"kept thing" and "keeps everything" are not running verdicts');
    assert.ok(!found.some(f => f.index === 13), 'sample lines keep their own words');
    assert.ok(!found.some(f => f.index === 17), 'two lines about the same person are not the same line');
    assert.ok(!found.some(f => f.index === 25), 'a range in a source tag has no one day');
    assert.ok(at(23, 'nowdate'), '0.13.0: a Now line with a date');
    assert.equal(found.length, 5, JSON.stringify(found.map(f => [f.index + 1, f.kind])));
});

test('0.12.3: a quote is found with a stutter or an ellipsis left out, not with words added', () => {
    const said = 'Because a no starts questions, and I didn\'t... I didn\'t have a no in me that could survive them.';
    assert.ok(U.quoteInText('a no starts questions, and I didn\'t have a no in me that could survive them', said));
    assert.ok(!U.quoteInText('a no to Ellis starts questions that end at the door', said));
    assert.ok(U.quoteInText('a no', said) && !U.quoteInText('a yes', said));
});

test('0.12.3: what someone said is quoted, and a quote must be in the story', () => {
    const chat = [{ is_user: false, mes: 'Because a no starts questions, and I didn\'t... I didn\'t have a no in me that could survive them.' }];
    const base = { id: 1, type: 'add', kind: 'relationships', label: 'RELATIONSHIPS / SAM', list: 'shared history', oldLine: '', source: 'update', sourceText: '- Day 39: she gave him why. (#0)' };
    const src = { chat, log: ['- Day 39: she gave him why. (#0)'] };
    const unquoted = U.opWarnings({ ...base, result: ['  - Day 39 - Tuesday 24 June: she told him a no to Theo starts questions that end at his door.'] }, { src });
    assert.ok(unquoted.problems.some(p => p.startsWith('Records what was said without their words')), JSON.stringify(unquoted.problems));
    const invented = U.opWarnings({ ...base, result: ['  - Day 39 - Tuesday 24 June: she told him "a no starts questions that end at your door."'] }, { src });
    assert.ok(invented.problems.some(p => p.startsWith('Quote not in the chat')), JSON.stringify(invented.problems));
    const right = U.opWarnings({ ...base, result: ['  - Day 39 - Tuesday 24 June: she gave him why: "a no starts questions, and I didn\'t have a no in me that could survive them."'] }, { src });
    assert.ok(!right.problems.some(p => /without their words|Quote not in the chat/.test(p)), JSON.stringify(right.problems));
});

test('0.12.3: a change is checked against its own entry and the lines about that person elsewhere', () => {
    const card = ['MAYA', '', 'FEARS', '- Theo finding out about Sam.', '', 'RELATIONSHIPS', 'THEO', '- Wants: out, on her own clock.', '- Hides: Sam, and the move.', '- Shared history:', '  - Day 9: dinner.', '', 'SAM', '- Wants: Theo never to learn about him.', '', 'APPEARANCE', '- Tall.'].join('\n');
    const r = U.relatedLines(card, 7).map(x => x.index + 1);
    assert.deepEqual(r, [9, 4, 14], 'the same entry first (Hides), then FEARS and another entry\'s Wants that name Theo; not the history list');
    const up = U.opsCheckUserPrompt({ card: 'C', title: 'Maya', ops: [{ id: 2, type: 'edit', line: 8, label: 'RELATIONSHIPS / THEO', oldLine: '- Wants: out.', result: ['- Wants: she is done lying to him.'] }], log: [], related: new Map([[2, U.relatedLines(card, 7)]]) });
    assert.ok(up.includes('AGAINST (read the new line against each):\nline 9: - Hides: Sam, and the move.\nline 4: - Theo finding out about Sam.'));
    assert.ok(U.opsCheckSystemPrompt('Sam').includes('can\'t be true together with one of the lines listed under it as AGAINST'));
});

test('0.12.3: lines written before the change, and carried-over lines that break a rule, go to the fix step', () => {
    const fx = U.fixSystemPrompt('Sam');
    assert.ok(fx.includes('<change lint="19" type="edit" line="19">') && fx.includes('<change before="19" type="remove" line="19">') && fx.includes('<holds line="19">untouched</holds>'));
    const fu = U.fixUserPrompt({ card: 'C', title: 'J', sections: [], log: [], ops: [], problems: [], stale: [], lint: [{ line: 22, label: 'RELATIONSHIPS / SAM', text: '- Now: seven texts.', problem: 'Counts messages: "seven texts".' }], before: [{ index: 32, label: 'CONTRADICTIONS', text: '- Lives as a secret.' }], changeDay: 'Day 39' });
    assert.ok(fu.includes('LINES ALREADY ON THE CARD THAT BREAK A RULE:\nline 22 (RELATIONSHIPS / SAM): - Now: seven texts.\n  -> Counts messages') && fu.includes('LINES WRITTEN BEFORE THE CHANGE ON Day 39') && fu.includes('line 33 (CONTRADICTIONS): - Lives as a secret.'));
    const p = U.parseOps('<change lint="22" type="edit" line="22"><new>- Now: x.</new></change><change before="33" type="remove" line="33"></change>');
    assert.equal(p.ops[0].lint, 22);
    assert.equal(p.ops[1].before, 33);
    assert.equal(U.changeDayOf({ now: ['- She ended the arrangement with Theo on Day 39 - Tuesday 24 June.', '- Lives with Sam.'] }), 39);
    assert.equal(U.changeDayOf({ now: ['- Lives with Sam.'], log: ['- Day 37: a.', '- Day 38: b.'] }), 38);
    const log = ['- Day 36 - Sunday 21 June: she hides Sam from Theo. (#700)', '- Day 39 - Tuesday 24 June: she texts Theo she moved out. (#812)'];
    assert.ok(U.holdsVerified('she texts Theo she moved out', log, 39));
    assert.ok(!U.holdsVerified('she hides Sam from Theo', log, 39), 'a log line from before the change keeps nothing');
    assert.ok(!U.holdsVerified('nothing like this was said', log, 39));
});

test('0.12.3: a new Knows item goes in date order by its source tag', () => {
    const content = ['MAYA', '', 'RELATIONSHIPS', 'SAM', '- Knows:', '  - a (him, Day 8 - Saturday 24 May).', '  - b (him, Day 39 - Tuesday 24 June).', '', 'APPEARANCE', '- Tall.'].join('\n');
    const ops = U.resolveOps(content, [{ id: 1, type: 'add', line: 7, text: '  - "J says hi." (him, Day 14 - Friday 30 May)' }], U.updatableRanges(content));
    assert.equal(ops[0].index, 5, 'after the Day 8 item, before the Day 39 one');
    assert.equal(U.applyOps(content, ops).split('\n')[6], '  - "J says hi." (him, Day 14 - Friday 30 May)');
});

test('0.12.3: cuts for size: only beats nothing refers to and lines another line holds, checked in code', () => {
    const content = [
        'MAYA — Lead character', '',
        'IDENTITY', '- Paints large figures in oil on the floor of her flat.', '',
        'PAINTING', '- Large figures in oil, painted on the floor of her flat.', '',
        'RELATIONSHIPS', 'SAM',
        '- Now: apart since he ended it on Day 30.',
        '- Knows:', '  - he swims every day (him, Day 3 - Monday 19 May).',
        '- Shared history:',
        '  - Day 2 - Sunday 18 May: food knock at the door, a bowl of noodles.',
        '  - Day 4 - Tuesday 20 May: drinks at the hotel rooftop bar.',
        '  - Day 6 - Thursday 22 May: pool deck, the green umbrella.',
        '  - Day 30 - Sunday 15 June: he ended it.', '',
        'APPEARANCE', '- Tall.',
    ].join('\n');
    const after = U.cardAfter(content, []);
    const original = new Set(['- Paints large figures in oil on the floor of her flat.']);
    const logAll = ['- Day 35 - Friday 20 June: she remembers the green umbrella at the pool. (#900)'];
    const c = U.sizeCandidates(after, { original, logAll, ignoreNames: ['Maya', 'Sam'] });
    const at = n => c.find(x => x.index === n - 1);
    assert.equal(at(7)?.kind, 'repeat', 'PAINTING repeats an IDENTITY line');
    assert.equal(at(7)?.kept, 3);
    assert.ok(!at(4), 'a line from the original card is never cut');
    assert.equal(at(15)?.kind, 'history', 'Day 2: nothing refers to it');
    assert.equal(at(16)?.kind, 'history', 'Day 4: nothing refers to it');
    assert.ok(!at(17), 'Day 6: a later log line calls back to it');
    assert.ok(!at(13), 'Knows items are never cut');
    assert.ok(!at(18), 'Day 30: the Now line refers to it');
    assert.ok(U.cutSystemPrompt('Sam').includes('Never cut a line that holds something no other line has'));
    const cuts = U.parseCuts('<cut line="7"><kept>3| - Paints large figures in oil on the floor of her flat.</kept></cut><cut line="15"/><cut line="17"/><cut line="13"><kept>nothing</kept></cut>');
    assert.deepEqual(cuts.map(x => x.line), [7, 15, 17, 13]);
    const ok = U.verifyCuts(cuts, c, after.text, ['Maya', 'Sam']);
    assert.deepEqual(ok.map(x => x.index + 1), [7, 15], 'not a line that is no candidate');
    assert.equal(ok[0].kept, '- Paints large figures in oil on the floor of her flat.');
    assert.deepEqual(U.verifyCuts([{ line: 7, kept: 'a line the card does not have' }], c, after.text), [], 'a repeat needs the line that holds it');
    const built = U.cardAfter(content, [{ id: 5, type: 'add', index: 15, result: ['  - Day 3 - Monday 19 May: written in this run.'] }]);
    assert.ok(!U.sizeCandidates(built, { original, logAll }).some(x => x.text.includes('written in this run')), 'lines this run wrote are never cut');
});

// ---------------------------------------------------------------- 0.13.0: sources quoted from the chat, the gate

const QCHAT = [
    { is_user: false, name: 'Narrator', mes: '[ 🕰️ 2:00 PM | 🗓️ Day 39 - Tuesday 24 June | 📍 Flat ]\nThe knock lands on your door a little before two, three raps, spaced evenly.' },
    { is_user: true, mes: 'I say "You\'ll get your answer when I get mine."' },
    { is_user: false, name: 'Narrator', mes: 'She texts him: "Don\'t come. I moved out on Thursday."<!-- GFX_START --><div><span>11:47 PM</span></div><div>You read me and went quiet for two days.</div><!-- GFX_END -->' },
];

test('0.13.0: a log line quotes the message it names, checked against that message as it was kept', () => {
    const lines = U.checkLogLines([
        '- Day 39 - Tuesday 24 June: she knocked at his door. (#0: "three raps, spaced evenly")',
        '- Day 39 - Tuesday 24 June: she knocked at his door. (#0)',
        '- Day 39 - Tuesday 24 June: she said "I never knocked twice" (#0)',
        '- Day 39 - Tuesday 24 June: she texted that she moved out. (#1: "I moved out on Thursday")',
        '- Day 38: she texted "You read me and went quiet for two days." (#2)',
    ], [], QCHAT);
    assert.equal(lines[0], '- Day 39 - Tuesday 24 June: she knocked at his door. (#0: "three raps, spaced evenly")');
    assert.ok(lines[1].endsWith('[no quote]'), lines[1]);
    assert.ok(lines[2].endsWith('[quote not found]'), lines[2]);
    assert.ok(!/\[/.test(lines[3].slice(-20)), 'a message either side of the one named counts');
    assert.ok(!/\[/.test(lines[4].slice(-20)), 'a phone bubble is not glued to the time above it');
    assert.equal(U.tagless('<div><span>11:47 PM</span></div><div>You read me</div>').split('\n').filter(Boolean).join('|'), '11:47 PM|You read me');
});

test('0.13.0: a change that adds anything needs a source line whose quote is in the message it names', () => {
    const base = { id: 1, type: 'add', kind: 'relationships', label: 'RELATIONSHIPS / SAM', list: 'shared history', oldLine: '', source: 'update', result: ['  - Day 39 - Tuesday 24 June: she moved out and told Theo by text.'] };
    const src = { chat: QCHAT, log: ['- Day 39 - Tuesday 24 June: she texted that she moved out. (#2: "I moved out on Thursday")', '- Day 39 - Tuesday 24 June: she texted that she moved out. (#2)'] };
    const bare = U.opWarnings({ ...base, sourceText: src.log[1] }, { src });
    assert.ok(bare.problems.some(p => p.startsWith('No line of its source quotes a message')), JSON.stringify(bare.problems));
    const quoted = U.opWarnings({ ...base, sourceText: src.log[0] }, { src });
    assert.ok(!quoted.problems.some(p => /quotes a message|Source not in/.test(p)), JSON.stringify(quoted.problems));
    const cq = U.chatQuotes('- Day 35: she painted. (summary)', QCHAT);
    assert.ok(cq.summaryOnly && !cq.quoted.length, 'a summary line backs nothing');
    // A rewrite to the rules needs no new source while it keeps to the line's own words.
    const lint = { id: 2, type: 'edit', kind: 'relationships', label: 'RELATIONSHIPS / SAM', source: 'lint', oldLine: '  - Days 32-33: seven texts in two sittings; he read them.', sourceText: '' };
    assert.ok(!U.opWarnings({ ...lint, result: ['  - Days 32-33: texted him on Day 32 and Day 33; he read them.'] }, { src }).problems.length);
    assert.ok(U.opWarnings({ ...lint, result: ['  - Days 32-33: texted him on Day 32 and Day 33, begging; he blocked her.'] }, { src }).problems.some(p => p.startsWith('Adds words the line didn\'t have')));
    // Text typed in the review is the user's: no source rules, the other rules still.
    const mine = U.opWarnings({ ...base, sourceText: '', userEdited: true, result: ['  - Day 39 - Tuesday 24 June: she moved out, 3:00 PM.'] }, { src });
    assert.ok(!mine.problems.some(p => /source|quote/i.test(p)) && mine.problems.some(p => p.startsWith('Clock time')), JSON.stringify(mine.problems));
    assert.ok(!U.opWarnings({ id: 3, type: 'remove', source: 'gate', oldLine: 'x', index: 1 }, { src }).problems.length, 'the gate\'s own changes have nothing to check');
});

test('0.13.0: a removal written from the story quotes the message that ends the line, or names the line that holds it', () => {
    const lines = ['A', '- Lives in the penthouse with Theo paying the rent.', '- Lives in the penthouse; Theo pays the rent.'];
    const src = { chat: QCHAT, lines };
    const op = { id: 1, type: 'remove', source: 'update', index: 2, line: 3, oldLine: lines[2], reason: 'no longer true', sourceText: '' };
    assert.ok(U.opWarnings(op, { src }).problems.some(p => p.startsWith('Removes a line without a source')));
    assert.ok(!U.opWarnings({ ...op, sourceText: '- Day 39: she moved out. (#2: "I moved out on Thursday")' }, { src }).problems.length);
    assert.ok(!U.opWarnings({ ...op, sourceText: 'line 2' }, { src }).problems.length, 'line 2 already says it');
});

test('0.13.0: a quote in a new line must be in a kept message, not the log or another swipe', () => {
    const chat = [{ is_user: false, mes: 'She says "Not tonight."', swipes: ['She says "Not tonight."', 'She says "Maybe tomorrow, then."'] }];
    const op = { id: 1, type: 'add', kind: 'relationships', label: 'RELATIONSHIPS / SAM', list: 'shared history', oldLine: '', source: 'dates', result: [] };
    const w = q => U.opWarnings({ ...op, source: 'coherence', result: [`  - Day 2 - Sunday 18 May: she said "${q}"`] }, { src: { chat, log: [`- Day 2: she said "${q}" (#0)`] } });
    assert.ok(w('Maybe tomorrow, then').problems.some(p => p.startsWith('Quote not in the chat')), 'a swipe that was not kept');
    assert.ok(!w('Not tonight').problems.some(p => p.startsWith('Quote not in the chat')));
    const cache = {};
    assert.ok(U.quoteInChat('Not tonight', chat, cache) && cache.quotes.get('Not tonight') === true, 'answers are kept for the next look');
});

test('0.13.0: a numbered line keeps its number; one-scene traits, dated Now lines and Knows order are checked on the whole card', () => {
    const card = ['MAYA', '', 'PERSONALITY', '2. With her closest person: Sam.', '', 'INTIMACY', '- Since he pinned her hands once, she takes orders.', '- Level and exact, said once, no begging.', '', 'RELATIONSHIPS', '', 'SAM',
        '- Now: on Day 30 he ended it.', '- Knows:', '  - his terms: no Theo (him, Days 30-31).', '  - he grew up by the sea (Day 8 - Saturday 24 May).', '  - his words on Day 39 - Tuesday 24 June: "That Tuesday might still cost you me."', '  - he texted Rue "J says hi" (Day 14 - Friday 30 May).', '', 'APPEARANCE', '- Tall.'].join('\n');
    const [op] = U.resolveOps(card, [{ id: 1, type: 'edit', line: 4, find: null, text: 'With her closest person: nobody, since Sam ended it.' }], U.updatableRanges(card));
    assert.ok(op.result[0].startsWith('2. With her closest person: nobody') && op.numberFit, op.result[0]);
    const found = U.cardLint(card).map(e => [e.index + 1, e.kind]);
    assert.ok(found.some(([n, k]) => n === 7 && k === 'once'), JSON.stringify(found));
    assert.ok(!found.some(([n]) => n === 8), '"said once," is how she talks, not one occasion');
    assert.ok(found.some(([n, k]) => n === 13 && k === 'nowdate'));
    assert.ok(found.some(([n, k]) => n === 18 && k === 'order'), 'a Knows item without a tag goes by the one day it names');
    assert.ok(!found.some(([n]) => n === 15), 'an item learned over several days is not checked for order');
    assert.equal(U.knowsDay('  - his terms (him, Days 30-31).'), null);
    assert.equal(U.knowsDay('  - his terms (him, Days 30-31).', { ranges: true }), 30, 'for placing a new item, a range counts from its start');
});

test('0.13.0: a block of dated list items becomes one change per item, each where its date goes', () => {
    const card = ['MAYA', '', 'RELATIONSHIPS', '', 'SAM', '- Knows:', '  - he grew up by the sea (him, Day 8 - Saturday 24 May).', '  - he took Sofia home (him, Day 15 - Saturday 31 May).', '  - his terms: no Theo (him, Days 30-31).', '- Wants: him back.', '', 'APPEARANCE', '- Tall.'].join('\n');
    const ops = U.resolveOps(card, [{ id: 1, type: 'add', line: 9, find: null, text: '  - his words on Day 39 - Tuesday 24 June: "That Tuesday might still cost you me."\n  - he texted Rue "J says hi" (Day 14 - Friday 30 May).', source: 'update', sourceText: 's' }], U.updatableRanges(card));
    assert.equal(ops.length, 2);
    const day39 = ops.find(o => o.result[0].includes('Day 39'));
    const day14 = ops.find(o => o.result[0].includes('Day 14'));
    assert.equal(day39.line, 9, 'after the last item');
    assert.equal(day14.line, 7, 'after Day 8, before Day 15');
    assert.ok(day14.splitFrom === 1 && day14.sourceText === 's');
    assert.equal(U.cardLint(U.applyOps(card, ops)).filter(e => e.kind === 'order').length, 0);
});

test('0.13.0: per line in a block, a line that records speech needs quotes; quoted words count less toward length', () => {
    const op = { id: 1, type: 'add', kind: 'relationships', label: 'RELATIONSHIPS / SAM', list: 'shared history', oldLine: '', source: 'coherence', sourceText: '' };
    const w = U.opWarnings({ ...op, result: ['  - Day 36: he texted "Remember to eat."', '  - Day 39: she gave him why: a no starts questions that end at his door.'] });
    assert.ok(w.problems.some(p => p.startsWith('Records what was said without their words')));
    const long = `  - his words (him, Day 39): "${'word '.repeat(60).trim()}"`;
    assert.ok(!U.opWarnings({ ...op, list: 'knows', result: [long] }).problems.some(p => p.startsWith('The new line is')), 'a long quote of his words');
    assert.ok(U.opWarnings({ ...op, list: 'knows', result: [`  - ${'word '.repeat(55).trim()}`] }).problems.some(p => p.startsWith('The new line is 56 words long')));
});

test('0.13.0: the prompts ask for quoted sources, removals with a source, and say the second round is the last', () => {
    const up = U.systemPrompt('Leon');
    assert.ok(up.includes('A log line is a source as a whole: code checks its quote against the chat'));
    assert.ok(up.includes('<source> is the number of the log line that shows it is no longer true (L12), or "line N" for the line that already says it.'));
    const fx = U.fixUserPrompt({ card: 'C', title: 'T', sections: [], log: [], trackers: '', storyDate: '', ops: [], problems: [], stale: [], round: 2 });
    assert.ok(fx.startsWith('SECOND AND LAST ROUND.'));
    assert.ok(U.fixSystemPrompt('Leon').includes('A stale line with no change and no <holds> stays as it is and is listed for the player.'), '0.15.0: never removed unanswered');
    assert.ok(U.opsCheckSystemPrompt('Leon').includes('drawn from one scene, in any section, Now and Wants included'));
});

// ---------------------------------------------------------------- 0.14.0

test('0.14.0: reworded speech in Shared history, a Knows item with our reading, a rule fix that cuts other words', () => {
    assert.ok(U.reportedSpeech('  - Day 39: she admitted it and came over, saying "I hated that Tuesday" and that a no to Theo would have started questions.'));
    assert.equal(U.reportedSpeech('  - Day 30: she said that hurt worse than the pool.'), null, '"that" as a pronoun is not reported speech');
    assert.equal(U.reportedSpeech('  - Day 39: asked why, she said "a no starts questions."'), null);
    const hist = { id: 1, type: 'add', kind: 'relationships', label: 'RELATIONSHIPS / SAM', list: 'shared history', oldLine: '', source: 'coherence', sourceText: '', result: ['  - Day 39 - Tuesday 24 June: she told him that Theo had her once more.'] };
    assert.ok(U.opWarnings(hist).problems.some(p => p.startsWith('Gives what was said in other words')));
    const knows = { ...hist, list: 'knows', result: ['  - his Day 39 stances: the telling was hers, not his — "Answer the question first" (him, Day 39 - Tuesday 24 June)'] };
    assert.ok(U.opWarnings(knows).problems.some(p => p.startsWith('Mixes our reading into his words')));
    const two = { ...knows, result: ['  - "Answer the question first"; "Because you still might" (him, Day 39 - Tuesday 24 June)'] };
    assert.ok(U.opWarnings(two).problems.some(p => p.startsWith('Holds more than one of his lines')));
    assert.ok(!U.opWarnings({ ...knows, result: ['  - "Because you still might." (him, Day 39 - Tuesday 24 June)'] }).problems.some(p => /reading|more than one/.test(p)));
    const old = '  - Days 32-33 - Tuesday 17 and Wednesday 18 June: seven texts in two sittings, that her love stands and then the truck time; he read them and did not answer.';
    const lint = { id: 2, type: 'edit', kind: 'relationships', label: 'RELATIONSHIPS / SAM', list: 'shared history', source: 'lint', oldLine: old, sourceText: '', lintKinds: ['count'] };
    assert.ok(U.opWarnings({ ...lint, result: ['  - Days 32-33 - Tuesday 17 and Wednesday 18 June: she texted him on Day 32 and again on Day 33; he read the texts and did not answer.'] }).problems.some(p => p.startsWith('Changes words that don\'t break the rule')));
    assert.ok(!U.opWarnings({ ...lint, result: [old.replace('seven texts in two sittings', 'texted him on Day 32 and Day 33')] }).problems.some(p => p.startsWith('Changes words')));
});

test('0.14.0: the gate cuts the flagged words, not the line; a hold must be about the line it keeps; stances count in Knows only', () => {
    const intimacy = '- With Sam: condoms only. She started it as often as he did; since he pinned her hands once and she peaked from it, when he took a round she took his orders.';
    assert.equal(U.cutFlagged(intimacy, ['once']), '- With Sam: condoms only. She started it as often as he did; when he took a round she took his orders.');
    assert.equal(U.cutFlagged('- Now: he ended it on Day 30 - Sunday 15 June and set his terms; she walked out.', ['nowdate']), '- Now: he ended it and set his terms; she walked out.');
    const log = ['- Day 39 - Tuesday 24 June: she texted Theo she moved out of the penthouse. (#2: "I moved out")'];
    assert.ok(!U.holdsVerified(log[0], log, 39, '- Lives alone in a flat in Koreatown.'), 'a log line about something else');
    assert.ok(U.holdsVerified(log[0], log, 39, '- Moved out of the penthouse on Day 34.'), 'shares words with the line');
    const card = ['MAYA', '', 'RELATIONSHIPS', '', 'SAM', '- Knows:', '  - he swims (him, Day 3).', '- Shared history:', '  - Day 39: he said "You\'ll get your answer when I get mine."', '', 'APPEARANCE', '- Tall.'].join('\n');
    assert.equal(U.missingStances(['- Stance: Sam to Maya: "You\'ll get your answer when I get mine." (#1)'], card, ['Sam']).length, 1, 'only in Shared history: missing from Knows');
});

test('0.14.0: every step\'s thinking is leashed and capped', () => {
    for (const step of ['log', 'update', 'sweep', 'portrait', 'check', 'fix', 'coherence', 'cut']) {
        assert.ok(U.thinkingLeash(step).includes('HOW LONG TO THINK') && U.STEP_TOKENS[step] > 0, step);
    }
    assert.equal(U.thinkingLeash('other'), '');
});

// ---------------------------------------------------------------- 0.16.0: new cards through the update pipeline, created sections

test('0.16.0: the built-in template is v13, and the old new-card path and its settings box are gone', async () => {
    const fs = await import('node:fs');
    const { CARD_TEMPLATE } = await import('../template.js');
    assert.ok(CARD_TEMPLATE.startsWith('CHARACTER CARD TEMPLATE — v13') && CARD_TEMPLATE.includes('\nBODY — adults only (18+)') && CARD_TEMPLATE.includes('\nINTIMACY — adults only.'));
    for (const gone of ['cardOutline', 'newCardSystemPrompt', 'newCardUserPrompt', 'newCardCheckSystemPrompt', 'parseNewCard', 'parseCardCheck', 'newCardWarnings', 'newCardFixUserPrompt']) assert.equal(U[gone], undefined, gone);
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    for (const gone of ['runNewCard', 'renderNewCard', 'cardTemplate']) assert.ok(!index.includes(gone), gone);
    assert.ok(index.includes('newCardTarget(') && index.includes('saveNewCard('));
});

test('0.16.0: an IDENTITY age under 18 is read from the card', () => {
    const base = id => `X — Lead character\n\nIDENTITY\n${id}\n\nAPPEARANCE\n- Grey suit.`;
    for (const id of ['- Curator.', '- Maria Lopez, 34, has a 5-year-old daughter.', '- Lives with her 16-year-old little sister.']) {
        const age = U.identityAge(base(id));
        assert.ok(age === null || age >= 18, id);
    }
    for (const id of ['17. Lives with her mother.', '- Age: 16.', '- A 15-year-old sophomore.', '- Gia Bennett, 14, Rue\'s sister.']) assert.ok(U.identityAge(base(id)) < 18, id);
});

test('0.16.0: a new card starts from a skeleton built in code: every lead heading, the entry for the player', () => {
    const sk = U.skeletonCard('Maya Cole', 'Leon');
    const lines = sk.split('\n');
    assert.equal(lines[0], 'MAYA COLE — Lead character');
    assert.deepEqual(U.sectionRanges(sk).filter(r => r.kind !== 'preamble').map(r => r.kind), U.LEAD_LAYOUT.map(([k]) => k), 'every lead section, in the template\'s order');
    assert.deepEqual(U.missingKinds(sk, 'lead'), [], 'nothing missing');
    assert.equal(U.cardTier(sk, 7000).tier, 'lead');
    const at = lines.indexOf('LEON');
    assert.ok(at > 0, 'the entry is under the persona name');
    assert.deepEqual(lines.slice(at + 1, at + 7), ['- Now:', '- Wants:', '- Hides:', '- Speech:', '- Knows:', '- Shared history:']);
    assert.ok(!/[a-z]/.test(lines.slice(1).filter(l => l && !l.startsWith('-') && !l.startsWith('Written')).join('')), 'no content but the headings, the CANON line and the field labels');
    // The portrait writes the empty fields, and the stamp is the normal one.
    const pt = U.portraitTargets(sk, ['Leon']);
    assert.deepEqual(pt.fields.map(f => f.text), ['- Now:', '- Wants:', '- Hides:', '- Speech:'], 'the empty fields are the portrait\'s to write');
    const canon = U.canonOp(sk, 'Day 5 - Monday 3 June');
    assert.ok(canon.result.join(' ').includes('updated with the story up to Day 5 - Monday 3 June') && canon.result.join(' ').includes('Nothing after this has happened.'));
});

const OLD_CARD = `JULES — Lead character

CANON POINT
Portrayed at the start.

IDENTITY
- 23. Painter.

WHAT SHE LIKES AND WANTS
- Being looked at.

RELATIONSHIPS
LEON
- Now: neighbours.

APPEARANCE
- Tall.`;

test('0.16.0: sections the card lacks are found, put in the template\'s order, and dropped again when nothing went in', () => {
    const miss = U.missingKinds(OLD_CARD, 'lead');
    assert.ok(miss.includes('fears') && miss.includes('body') && miss.includes('intimacy') && !miss.includes('likes') && !miss.includes('identity') && !miss.includes('canon'));
    assert.ok(!U.missingKinds(OLD_CARD.replace('- 23. Painter.', '- 16. Student.'), 'lead').some(k => k === 'body' || k === 'intimacy'), 'under 18: no BODY or INTIMACY');
    const { text, created } = U.addSections(OLD_CARD, ['body', 'fears', 'limits']);
    assert.deepEqual(created, ['fears', 'limits', 'body']);
    const order = U.sectionRanges(text).filter(r => r.kind !== 'preamble').map(r => r.kind);
    assert.deepEqual(order, ['canon', 'identity', 'likes', 'fears', 'relationships', 'limits', 'appearance', 'body']);
    assert.ok(text.includes('\nWHAT SHE FEARS AND RESENTS\n'), 'the card\'s pronoun');
    for (const old of OLD_CARD.split('\n').filter(l => l.trim())) assert.ok(text.includes(old), `kept: ${old}`);
    // Nothing went into FEARS: it is left out; what went in stays.
    const filled = text.replace('\nBODY', '\nBODY\n- Slim, pale.');
    const saved = U.finishCard(filled, { created });
    assert.ok(!saved.includes('FEARS') && !saved.includes('LIMITS') && saved.includes('BODY\n- Slim, pale.'));
    assert.equal(U.finishCard(OLD_CARD, { created: [] }), OLD_CARD, 'an existing card with nothing created is saved as it is');
    assert.equal(U.sectionHeading('likes', 'THEY'), 'WHAT THEY LIKE AND WANT');
    assert.equal(U.sectionHeading('fears', 'HE'), 'WHAT HE FEARS AND RESENTS');
});

test('0.16.0: a new card is saved without empty sections or empty field lines', () => {
    const sk = U.skeletonCard('Maya', 'Leon').replace('- Now:', '- Now: neighbours since the move.').replace('\nIDENTITY\n', '\nIDENTITY\n- 30. Nurse.\n');
    const saved = U.finishCard(sk, { all: true });
    assert.ok(saved.includes('IDENTITY\n- 30. Nurse.') && saved.includes('LEON\n- Now: neighbours since the move.'));
    assert.ok(!saved.includes('- Wants:') && !saved.includes('- Shared history:') && !saved.includes('PERSONALITY'), 'empty fields and sections go');
    assert.ok(saved.includes('CANON POINT'), 'CANON POINT stays');
    assert.ok(!/\n\n\n/.test(saved));
    const withItems = U.finishCard(sk.replace('- Shared history:', '- Shared history:\n  - Day 2 - Sunday 18 May: met in the hall.'), { all: true });
    assert.ok(withItems.includes('- Shared history:\n  - Day 2'), 'a label with items under it stays');
});

test('0.16.0: the fill step gets the v13 template word for word, minus the listed parts and the other tiers', async () => {
    const { CARD_TEMPLATE } = await import('../template.js');
    const t = U.fillTemplate('lead');
    assert.ok(t.includes('Lead — carries plot') && !t.includes('Supporting — recurring') && !t.includes('Minor — appears occasionally'));
    assert.ok(!t.includes('MANNERISMS — now part of SMALL HABITS') && !t.includes('When trimming a card, cut lines') && !t.includes('Character-specific sections —') && !t.includes('Sections are chosen per character'));
    // Every line that is sent is the template's own, word for word.
    const own = new Set(CARD_TEMPLATE.split('\n'));
    for (const line of t.split('\n').filter(x => x.trim())) assert.ok(own.has(line), line.slice(0, 60));
    const sys = U.fillSystemPrompt('Maya', 'Leon');
    assert.ok(sys.includes(t), 'sent as it is');
    assert.ok(/made up/.test(sys) && sys.includes('Leon'));
});

test('0.16.0: the fill plan runs the facts first, then the rest side by side, only for the sections asked', () => {
    assert.deepEqual(U.fillPlan(U.LEAD_KINDS)[0], [['identity', 'history', 'knowledge', 'relationships']]);
    assert.equal(U.fillPlan(U.LEAD_KINDS)[1].length, 2, '0.18.0: who they are in one request, looks in their own');
    assert.deepEqual(U.fillPlan(['fears', 'body']), [[['fears'], ['body']]]);
    assert.deepEqual(U.fillPlan([]), []);
    const covered = U.fillPlan(U.LEAD_KINDS).flat(2).sort();
    assert.deepEqual(covered, U.LEAD_KINDS.slice().sort(), 'every lead section is in one part');
});

test('0.16.0: fill replies become add changes marked made up or from the chat; lines about the player are dropped', () => {
    const sk = U.skeletonCard('Maya', 'Leon');
    const reply = '<section name="PERSONALITY">\n<line source="L2">1. Alone: paints.</line>\n<line source="made up">2. With Leon she is soft.</line>\n<line source="made up">3. With strangers: polite.</line>\n</section>'
        + '<section name="SPEECH AND VOICE"><line source="#12">(Teased) "Oh... stop."</line></section>'
        + '<section name="RELATIONSHIPS"><line source="made up">DANA (her sister)</line><line source="made up">- Now: they talk on Sundays.</line><line source="made up">- Wants: her to come home.</line></section>'
        + '<section name="GOALS"><line source="made up">- Not asked for.</line></section>';
    const { ops, dropped } = U.parseFill(reply, sk, { kinds: ['personality', 'speech', 'relationships'], personaNames: ['Leon'] });
    const by = k => ops.filter(o => o.fillKind === k);
    assert.deepEqual(by('personality').map(o => [o.madeUp, o.text]), [[false, '1. Alone: paints.'], [true, '3. With strangers: polite.']]);
    assert.equal(by('personality')[0].sourceText, 'L2');
    assert.equal(dropped.length, 1, 'the line naming Leon');
    assert.deepEqual(by('speech').map(o => [o.madeUp, o.sourceText]), [[false, '#12 (Teased) "Oh... stop."']]);
    assert.equal(by('relationships').length, 1, 'a new entry is one change');
    assert.equal(by('relationships')[0].text, 'DANA (her sister)\n- Now: they talk on Sundays.\n- Wants: her to come home.');
    assert.ok(!ops.some(o => o.fillKind === 'goals'), 'sections not asked for are ignored');
    assert.ok(ops.every(o => o.source === 'fill' && o.type === 'add'));
    // Placed after the section's last line, its layout kept.
    const placed = U.resolveOps(sk, ops.map((o, i) => ({ ...o, id: i + 1 })), U.updatableRanges(sk));
    const after = U.applyOps(sk, placed);
    assert.ok(after.includes('- Shared history:\nDANA (her sister)\n- Now: they talk on Sundays.') || after.includes('- Shared history:\n\nDANA (her sister)\n- Now: they talk on Sundays.'), after.slice(after.indexOf('RELATIONSHIPS'), after.indexOf('RELATIONSHIPS') + 200));
});

test('0.16.0: a made-up line skips only the source and quote checks; the other code checks still run', () => {
    const base = { type: 'add', line: 4, text: '- Paints at night since Day 39 - Saturday 21 June, 3 PM.', source: 'fill', sourceText: '' };
    const made = srcOp({ ...base, madeUp: true });
    const w = U.opWarnings(made, { src: SRC });
    assert.ok(!w.problems.some(p => p.startsWith('No source quoted') || p.includes('quotes a message')), w.problems.join(' | '));
    assert.ok(w.problems.some(p => /clock time/i.test(p)) || w.warnings.some(p => /clock time/i.test(p)), 'clock times are still caught');
    const sourced = srcOp({ ...base, madeUp: false });
    assert.ok(U.opWarnings(sourced, { src: SRC }).problems.some(p => p.startsWith('No source quoted')), 'a fill line that claims the chat needs its source');
    const quote = srcOp({ type: 'add', line: 4, text: '- Says "nobody paints like me" when drunk.', source: 'fill', sourceText: '', madeUp: true });
    assert.ok(!U.opWarnings(quote, { src: SRC }).problems.some(p => /quote/i.test(p) && /not in|story|message/i.test(p)), 'a made-up quote is not looked for in the chat');
    assert.ok(U.opsCheckSystemPrompt('Leon').includes('A change marked MADE UP was written on purpose where the story is silent'));
    assert.ok(U.describeOp({ ...made, id: 1 }).includes('MADE UP'));
});

test('0.16.0: the v13 whole-card checks find quotes, "always", "clever" and dashes', () => {
    const card = 'X — Lead character\n\nLIMITS\n- Called a toy: she says "you don\'t get to call me that" and leaves.\n\nSMALL HABITS\n- Always hums when she paints.\n\nSPEECH AND VOICE\nShort lines.\n1. (Teased) "I—no, stop."\n\nPERSONALITY\n1. Alone: drops a cutting one-liner.\n';
    const kinds = U.cardLint(card).map(e => e.kind);
    for (const k of ['quoted', 'always', 'dash', 'clever']) assert.ok(kinds.includes(k), k);
    assert.ok(!U.cardLint('X — Lead character\n\nSMALL HABITS\n- Hums when she paints.\n').some(e => ['quoted', 'always', 'dash', 'clever'].includes(e.kind)));
});

test('0.16.0: condition B: whole-card findings on the author\'s own lines are only listed; lines the Updater wrote go to the fix step', async () => {
    const lines = ['X', '- Always hums.', '- Always sings (written by an update).'];
    const original = U.originalLineSet('X\n- Always hums.');
    const { listed, carried } = U.splitByAuthor([{ index: 1, kind: 'always' }, { index: 2, kind: 'always' }], lines, original);
    assert.deepEqual(listed.map(e => e.index), [1]);
    assert.deepEqual(carried.map(e => e.index), [2]);
    assert.deepEqual(U.splitByAuthor([{ index: 1 }], lines, null).carried.length, 1, 'no known original: the Updater may fix');
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes('splitByAuthor('), 'codeCheck routes through it');
});

// ---------------------------------------------------------------- 0.16.1: issue 49, the fill step's lines kept

test('0.16.1: a sample line the fill step copied from the chat is checked against its message, not the log', () => {
    const chat = [...SRC_CHAT, { is_user: false, name: 'Narrator', mes: '[ 🕰️ 09:00 PM | 🗓️ Day 39 - Saturday 21 June | 📍 Hall ]\nJules says, "You\'re the one they sent?"' }];
    const sk = U.skeletonCard('Jules', 'Leon');
    const { ops } = U.parseFill('<section name="SPEECH AND VOICE"><line source="#3">1. (Wary) "You\'re the one they sent?"</line><line source="#3">2. (Plain) "Never said that at all, not once."</line></section>', sk, { kinds: ['speech'], personaNames: ['Leon'] });
    const placed = U.resolveOps(sk, ops.map((o, i) => ({ ...o, id: i + 1 })), U.updatableRanges(sk, new Set(['speech'])));
    const src = { log: SRC_LOG, extra: [], chat };
    const real = U.opWarnings(placed[0], { src, personaNames: ['Leon'] });
    assert.ok(!real.problems.some(p => /source|quote|one day/i.test(p)), real.problems.join(' | '));
    const fake = U.opWarnings(placed[1], { src, personaNames: ['Leon'] });
    assert.ok(fake.problems.some(p => p.startsWith('Source not in')), 'a line that is not in that message still fails');
});

test('0.16.1: a fill reply cut off at the length limit keeps every complete line it wrote', () => {
    const sk = U.skeletonCard('Maren', 'Leon');
    const reply = '<section name="IDENTITY"><line source="made up">- 21, a lord\'s daughter.</line></section>\n<section name="HISTORY"><line source="made up">- Spring of her twelfth year: her mother died.</line><line source="made up">- At sixteen she took over the ledg';
    const { ops } = U.parseFill(reply, sk, { kinds: ['identity', 'history'], personaNames: ['Leon'] });
    assert.deepEqual(ops.map(o => [o.fillKind, o.text]), [['identity', '- 21, a lord\'s daughter.'], ['history', '- Spring of her twelfth year: her mother died.']]);
});

test('0.16.1: check findings on made-up lines go to the review unticked, not to the fix step or the gate; a cut-off fill part is split', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.equal((index.match(/\(op\.madeUpFound \|\|= \[\]\)\.push/g) || []).length, 2, 'the check and the recheck');
    assert.ok(index.includes("!madeUpFound.length) };") && index.includes("'madeUpFound']"));
    assert.ok(index.includes('noLengthRetry: split && part.length > 1') && index.includes('part.map(k => ask([k], false))'));
    assert.equal(U.STEP_TOKENS.fill, 24000);
    assert.ok(U.portraitSystemPrompt('Leon').includes('Now holds what lasts past this scene'));
});

test('0.16.2: the fill prompt builds (it crashed on the numbered log, so the fill step never sent a request)', () => {
    const up = U.fillUserPrompt({ name: 'Maren', card: 'C', kinds: ['identity'], others: ['body'], log: ['- Day 104: met him. (#270: "x")'], lines: ['#270 (Amused) "x"'], world: '# Coldfen\nA hold.', otherCards: ['Thorne: - Maren is his pick.'], days: 'STORY DAYS: d', storyDate: 'Day 104', size: 300 });
    assert.ok(up.includes('<log>\nL1| - Day 104: met him. (#270: "x")\n</log>') && up.includes('THE SECTIONS THIS REQUEST WRITES: IDENTITY.') && up.includes('<world>\n# Coldfen') && up.includes('SIZE: these sections together about 300 tokens.'));
    assert.ok(U.fillUserPrompt({ name: 'Maren', card: 'C', kinds: ['identity'] }).includes('<log>\n(nothing logged)\n</log>'));
});

// ---------------------------------------------------------------- 0.17.0: smaller requests

test('0.17.0: a request sees only the sections, or the relationship entry, around its lines; numbers stay the card\'s', () => {
    const lines = WITH_LEON.split('\n');
    const now = lines.findIndex(l => l.startsWith('- Now:'));
    const slice = U.cardSlice(WITH_LEON, [now]);
    assert.ok(slice.includes(`${now + 1}| ${lines[now]}`), 'the line itself, with its own number');
    assert.ok(!slice.includes('Paid mistress of Ellis'), 'IDENTITY is left out');
    const idLine = lines.findIndex(l => l.includes('Paid mistress of Ellis'));
    const both = U.cardSlice(WITH_LEON, [now, idLine]);
    assert.ok(both.includes('Paid mistress of Ellis') && both.includes(`${idLine}| IDENTITY`));
    assert.ok(U.cardSlice(WITH_LEON, []).length === 0);
});

test('0.17.0: the other changes are listed in one short line each; the check and fix prompts carry them', () => {
    const op = { id: 7, type: 'edit', line: 12, label: 'IDENTITY', result: ['- 23. Painter.'], oldLine: '- 22.' };
    assert.equal(U.briefOp(op), '#7 CHANGE line 12 (IDENTITY): - 23. Painter.');
    assert.equal(U.briefOp({ id: 8, type: 'remove', line: 3, oldLine: '- Old.' }), '#8 REMOVE line 3: - Old.');
    const chk = U.opsCheckUserPrompt({ card: 'C', title: 'J', ops: [], log: [], only: [], brief: [op] });
    assert.ok(chk.includes("THE CARD'S OTHER CHANGES, IN SHORT") && chk.includes('#7 CHANGE line 12'));
    const fx = U.fixUserPrompt({ card: 'C', title: 'J', sections: [], log: [], ops: [], problems: [], stale: [], brief: [op] });
    assert.ok(fx.includes('YOUR OTHER CHANGES, IN SHORT') && fx.includes('#7 CHANGE line 12'));
});

test('0.17.0: the portrait goes out in groups with a per-line fallback; check and fix parts get a cut card', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes('portraitGroups.push({ fields: targets.fields, general: [] })') && index.includes('targets.general.slice(k, k + 4)'));
    assert.ok(index.includes("noLengthRetry: split && mine.length > 1") && index.includes('one.map(x => askPortrait(x, false))'));
    assert.ok(!index.includes('portraitOne.map('), 'no request per line on the first pass');
    assert.ok(index.includes('const v = partView(job, part, liveAll)') && index.includes('const v = fixView(p)') && index.includes('partView(job, part, live)'));
    assert.ok(index.includes('worldText(worlds, 12000)'));
});

// ---------------------------------------------------------------- 0.17.1: the Maren run of 18 Dec

test('0.17.1: a numbered line\'s own number is not a figure', () => {
    assert.deepEqual(U.numbersIn('2. With her closest person: short and plain.'), []);
    assert.deepEqual(U.numbersIn('10. Starting to like someone: three dares.'), ['three']);
});

test('0.17.1: her real lines to him keep their words without "To Leon"; an entry for him in capitals is dropped', () => {
    const sk = U.skeletonCard('Maren', 'Leon');
    const reply = '<section name="SPEECH AND VOICE"><line source="#272">(To Leon, amused) "Teach you manners. ...That\'s a new one."</line><line source="#274">(To Leon) "Arm out. Fist closed."</line><line source="#276">(Dry) "Leon, sit."</line></section>'
        + '<section name="RELATIONSHIPS"><line source="L2">LEON (the man the crown sent north)</line><line source="L2">- Now: her pupil.</line><line source="made up">DANA (her cousin)</line><line source="made up">- Now: writes twice a year.</line></section>';
    const { ops, dropped } = U.parseFill(reply, sk, { kinds: ['speech', 'relationships'], personaNames: ['Leon Kennedy', 'Leon'] });
    assert.deepEqual(ops.filter(o => o.fillKind === 'speech').map(o => o.text), ['(Amused) "Teach you manners. ...That\'s a new one."', '"Arm out. Fist closed."']);
    assert.ok(dropped.some(d => d.text.includes('"Leon, sit."')), 'a quote that names him still goes');
    const rel = ops.filter(o => o.fillKind === 'relationships');
    assert.equal(rel.length, 1);
    assert.ok(rel[0].text.startsWith('DANA') && !rel.some(o => /pupil/.test(o.text)), 'the LEON entry and its lines are dropped');
    assert.ok(U.fillSystemPrompt('Maren', 'Leon').includes('whatever name or description stands in for him there') && U.fillSystemPrompt('Maren', 'Leon').includes('Never write an entry for him.'));
});

test('0.17.1: on a new card, and for the fill step, a behaviour line from one day is not a problem', () => {
    const op = srcOp({ type: 'edit', line: 13, text: '- Wants: she texts first when she wants something and waits for an answer.', sourceText: '- Day 38 - Friday 20 June: Jules said "I always text first when I want something." (#0)' });
    const oneDay = { ...op, sourceText: '- Day 39 - Saturday 21 June: Jules texted Ellis "It\'s over." (#2)' };
    assert.ok(U.opWarnings(oneDay, { src: SRC }).problems.some(p => p.startsWith('From one day only')), 'an update of an existing card keeps the rule');
    assert.ok(!U.opWarnings(oneDay, { src: { ...SRC, newCard: true } }).problems.some(p => p.startsWith('From one day')));
    assert.ok(!U.opWarnings({ ...oneDay, source: 'fill' }, { src: SRC }).problems.some(p => p.startsWith('From one day')));
});

test('0.17.1: a fix that finds words of its own change rewrites the change in place; check findings on fill lines go to the review', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes("if (rev.find && !cardLine.includes(rev.find) && own.includes(rev.find)) {") && index.includes('rev.type = target.type;'));
    assert.ok(index.includes("if (op && op.source === 'fill') {") && index.includes("if (op.source === 'fill') {\n                    (op.madeUpFound"));
    assert.ok(index.includes('job.src = { newCard: !!card.virtual,'));
});

// ---------------------------------------------------------------- 0.17.2: looks

test('0.17.2: looks get their own request, the story\'s scenes and the other leads\' looks, and what the template asks for is checked', () => {
    assert.deepEqual(U.fillPlan(['appearance', 'body', 'inner']), [[['inner'], ['appearance', 'body']]]);
    assert.ok(U.looksMissing('body', 'Strong for her size, small-breasted, callused hands. Pale skin. Between her legs her hair is dark.').includes('nipple colour'));
    assert.deepEqual(U.looksMissing('appearance', 'Dresses plainly; keeps her hair braided tight.'), ['face', 'eyes', 'height or build']);
    assert.deepEqual(U.looksMissing('appearance', 'Tall and slim, a sharp jaw, grey eyes, black hair to the waist.'), []);
    assert.deepEqual(U.looksMissing('identity', 'x'), []);
    const up = U.fillUserPrompt({ name: 'Maren', card: 'C', kinds: ['appearance', 'body'], scenes: '[#270] Narrator: Maren came down the stair.', looks: ['Nyxara: - Red hair, gold eyes.'], missing: ['BODY: nipples (colour and size)'] });
    assert.ok(up.includes('THE SCENES Maren IS IN') && up.includes('[#270] Narrator: Maren came down the stair.') && up.includes('HOW THE OTHER LEADS LOOK') && up.includes('Nyxara: - Red hair, gold eyes.'));
    assert.ok(up.includes('YOUR LAST ANSWER LEFT OUT WHAT THE TEMPLATE ASKS FOR: BODY: nipples (colour and size).'));
    const sys = U.fillSystemPrompt('Maren', 'Leon');
    assert.ok(sys.includes('their looks follow why the story brought them in: brought in as a match, a rival or a temptation, they are as striking as that role needs beside the others in it'));
    assert.ok(!/beautiful|always attractive/i.test(sys.split('THE TEMPLATE (how every card')[0]), 'no blanket beauty rule');
});

test('0.17.3: the review has Tick all and Untick all, which leave blocked and unplaceable changes alone', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes('cu-tick-all') && index.includes('cu-untick-all') && index.includes('if (!it.locked && !it.blocked && !it.op.invalid) it.accept = on;'));
});

test('0.17.3: a numbered IDENTITY line\'s own number is not an age; the fix keeps made-up lines; fill reads the game\'s rows', async () => {
    const card = (id) => `X — Lead character\n\nIDENTITY\n${id}\n\nAPPEARANCE\n- x`;
    assert.equal(U.identityAge(card('1. Nineteen years old, the only daughter.\n2. Unwed.')), 19);
    assert.equal(U.identityAge(card('1. Sixteen, a junior.')), 16);
    assert.ok(!U.missingKinds(card('1. Nineteen years old.'), 'lead').length || U.missingKinds(card('1. Nineteen years old.'), 'lead').includes('body'), 'an adult still gets BODY');
    assert.ok(U.fixSystemPrompt('Leon').includes('A change marked MADE UP was written on purpose where the story is silent, to fill the card: never drop it'));
    const up = U.fillUserPrompt({ name: 'Maren', card: 'C', kinds: ['appearance'], trackers: 'Maren | body: a dark green wool dress', notebook: ['[R] Godfrey read the letter.'] });
    assert.ok(up.includes("THE GAME'S TRACKER ROWS ABOUT Maren") && up.includes('a dark green wool dress') && up.includes("THE GAME'S NOTEBOOK LINES NAMING Maren"));
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes("if (op && op.source === 'fill' && p.kind === 'unsupported') continue;") && index.includes("if (!op || (op.source === 'fill' && p.kind === 'unsupported')) continue;"));
});

// ---------------------------------------------------------------- 0.17.4: the Maren run of 19 Dec, 00:29

test('0.17.4: a fill block written as <PERSONALITY> is read; a day label with a year has no stray number', () => {
    const sk = U.skeletonCard('Maren', 'Leon');
    const { ops } = U.parseFill('<PERSONALITY>\n<line source="made up">1. Alone: up in the tower.</line>\n<line source="made up">2. With Wat: easy.</line>\n</section>\n<section name="GOALS"><line source="made up">- Keep the mews.</line></section>', sk, { kinds: ['personality', 'goals'], personaNames: ['Leon'] });
    assert.deepEqual(ops.map(o => o.fillKind).sort(), ['goals', 'personality', 'personality']);
    assert.equal(ops.filter(o => o.fillKind === 'personality').length, 2);
    assert.deepEqual(U.numbersIn('- he can control blood (him, Day 104 - Thursday 25 March 1148)'), []);
});

test('0.17.4: a notebook source is the notebook line itself, and backs a Knows line without a message quote', () => {
    const nb = ['[R] Maren has heard from Leon: he has not had much time to learn manners (Day 104)', '[R] Godfrey read the letter (Day 104)'];
    const src = U.expandNotebook('Notebook 23', '  - he has not had much time to learn manners (him, Day 104 - Thursday 25 March 1148)', nb);
    assert.equal(src, nb[0]);
    assert.equal(U.expandNotebook('L2', 'x', nb), 'L2', 'no notebook named: unchanged');
    const card = 'JULES — Lead\n\nRELATIONSHIPS\nLEON\n- Now: x.\n- Knows:\n  - plays poker (him, Day 2 - Sunday 18 May).';
    const [op] = U.resolveOps(card, [{ id: 1, type: 'add', line: 7, find: null, source: 'update', text: '  - he has not had much time to learn manners (him, Day 39 - Saturday 21 June)', sourceText: '[R] Jules has heard from Leon: he has not had much time to learn manners (Day 39)' }], U.updatableRanges(card));
    const nbSrc = { log: [], extra: ['[R] Jules has heard from Leon: he has not had much time to learn manners (Day 39)'], notebook: ['[R] Jules has heard from Leon: he has not had much time to learn manners (Day 39)'], chat: SRC_CHAT };
    const p = U.opWarnings(op, { src: nbSrc, personaNames: ['Leon'] }).problems;
    assert.ok(!p.some(x => /quotes a message|needs his words quoted|Source not in/.test(x)), p.join(' | '));
});

test('0.17.4: the fix keeps a new line new, and a fill line it strips of its source becomes made up', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes("if (target.type === 'add' && rev.type === 'edit' && rev.line === target.line && !rev.find && (headingInfo(cardLine) || /:\\s*$/.test(cardLine))) rev.type = 'add';"));
    assert.ok(index.includes("if (target.source === 'fill' && !String(rev.sourceText || '').trim()) rev.madeUp = true;"));
    assert.ok(index.includes('expandNotebook(expandSource(o.sourceText, job.log), o.text, job.notebook)'));
});

test('0.17.4: BODY is checked against every item the template lists, between the legs as fully as the chest', () => {
    const maren = '- Strong and wiry rather than soft: small breasts with pale pink nipples, a flat stomach, hard thighs from riding, a firm ass.\n- Pale northern skin that flushes red easily. Brown pubic hair kept natural, full lips below a small hooded clit.\n- Arousal shows on her as a red flush; marks from a mouth show within moments and last a day.';
    const miss = U.looksMissing('body', maren);
    assert.ok(miss.some(m => m.startsWith('between the legs itself')), 'lips with no colour');
    assert.ok(miss.some(m => m.startsWith('how arousal shows')), 'no wetness or swelling');
    assert.ok(!miss.includes('nipple colour') && !miss.includes('ass') && !miss.includes('skin'));
    const full = `${maren} Her lips are small and pink, and she gets wet and swollen fast.`;
    assert.deepEqual(U.looksMissing('body', full), []);
    assert.ok(!U.looksMissing('body', 'Broad chest with dark nipples, an uncut cock, heavy balls, trimmed black pubic hair, a hard ass, olive skin; hardens and swells fast; bites bruise for days.').some(m => m.startsWith('between the legs itself')), 'a man');
    assert.ok(U.fillSystemPrompt('Maren', 'Leon').includes('between the legs as fully as the chest'));
});

test('0.17.5: a fill line whose source names nothing in the log is made up; notebook matches looser; looks for a match say what is good to look at', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes("if (!o.madeUp && !String(o.sourceText || '').trim()) o.madeUp = true;"));
    assert.equal(U.expandSource('L270', ['- a', '- b']), '', 'an L-number past the log expands to nothing');
    assert.ok(index.includes("reasoning: LOWER[s.updateThinking] || 'low', model: s.updateModel, step: 'coherence'"));
    const nb = ['[R] Maren heard from Leon (Day 104): he says he never had the time for manners, stands a whole night, and hears heartbeats'];
    assert.equal(U.expandNotebook('Notebook 23', '- Leon has not had much time to learn manners (him, Day 104 - Thursday 25 March 1148).', nb), nb[0]);
    assert.ok(U.fillSystemPrompt('Maren', 'Leon').includes('APPEARANCE says plainly what makes them good to look at, never only what is plain about them or hedged'));
});

// ---------------------------------------------------------------- 0.17.6: cheaper and keeps more

test('0.17.6: each fill request gets the general rules, its own sections and the final checks, word for word', async () => {
    const { CARD_TEMPLATE } = await import('../template.js');
    const t = U.fillTemplate('lead', ['appearance', 'body']);
    assert.ok(t.includes('\nAPPEARANCE —') && t.includes('\nBODY —') && t.includes('HOW TO WRITE THESE CARDS') && t.includes('\nFINAL CHECKS'));
    assert.ok(!t.includes('\nPERSONALITY —') && !t.includes('\nSPEECH AND VOICE —') && !t.includes('\nRELATIONSHIPS —'));
    assert.ok(t.length < U.fillTemplate('lead').length * 0.7);
    const own = new Set(CARD_TEMPLATE.split('\n'));
    for (const line of t.split('\n').filter(x => x.trim())) assert.ok(own.has(line), line.slice(0, 60));
    const sys = U.fillSystemPrompt('Maren', 'Leon', { kinds: ['personality'] });
    assert.ok(sys.includes('\nPERSONALITY —') && !sys.includes('\nBODY —') && sys.includes('the sections other requests write are left out'));
});

test('0.17.6: made-up lines skip the log check; their soft problems are shown, never sent to the fix step; the fix thinks one level lower', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes("op.source !== 'portrait' && !op.madeUp);") && index.includes("o.source !== 'portrait' && !o.madeUp);"));
    assert.ok(index.includes('op.softWarnings = all.filter(t => SOFT_RE.test(t));'));
    assert.ok(index.includes("reasoning: LOWER[s.updateThinking] || 'low', model: s.updateModel, step: 'fix'"));
    const SOFT_RE = /^(?:Retells the|The new line is \d+ words long|Says the same thing as line|Built from one occasion|Records what was said without their words|Gives what was said in other words|From one day only)/;
    for (const t of ['Retells the Day 104 event, also in LEON.', 'The new line is 78 words long.', 'Says the same thing as line 91 ("x").']) assert.ok(SOFT_RE.test(t), t);
    for (const t of ['Stand-in for a body part: the pink of her.', 'Quote not in the chat: "x".', 'Clock time: 3 PM.']) assert.ok(!SOFT_RE.test(t), t);
});

// ---------------------------------------------------------------- 0.18.0: prompt cache, one provider per run

test('0.18.0: a run\'s shared context holds the log, days, notebook, rows, scenes and template, in the words the requests use', () => {
    const job = { log: ['- Day 104: met. (#270: "x")'], days: 'STORY DAYS: Day 104 is Thursday 25 March.', notebook: ['[R] Maren heard from Leon: blood.'], trackers: 'Maren | body: green dress' };
    const sh = U.sharedContext('Maren', job, { scenes: '[#270] Narrator: she came down.', template: 'CHARACTER CARD TEMPLATE — v13' });
    assert.ok(sh.text.startsWith('SHARED CONTEXT FOR THIS CARD (Maren).') && sh.text.endsWith('=== END OF THE SHARED CONTEXT ==='));
    assert.deepEqual(sh.blocks.map(b => b[0]), ['THE CARD TEMPLATE', 'THE LOG OF Maren', 'STORY DAYS', 'THE NOTEBOOK LINES NAMING Maren', 'THE TRACKER ROWS ABOUT Maren', 'THE SCENES Maren IS IN']);
    // The log block is exactly what the prompts print inside <log>, so a request's copy can point to it.
    const up = U.fillUserPrompt({ name: 'Maren', card: 'C', kinds: ['identity'], log: job.log });
    assert.ok(up.includes(sh.blocks[1][1]));
    assert.equal(U.sharedContext('X', { log: [] }).blocks.length, 0);
});

test('0.18.0: the shared context goes first in the system message, and a pinned run asks for its provider first', async () => {
    const C = await import('../connection.js');
    assert.equal(C.providerSlug('BaseTen'), 'baseten');
    assert.equal(C.providerSlug('Google AI Studio'), 'google-ai-studio');
    const bodies = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        bodies.push(JSON.parse(init.body));
        const sse = 'data: {"provider":"Parasail","choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"prompt_tokens":10,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":8}}}\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200 });
    };
    try {
        const s = { source: 'openai', apiUrl: 'https://openrouter.ai/api/v1', apiModel: 'z-ai/glm', fastestProvider: true };
        let seen = '';
        let meta = null;
        const out = await C.send(s, 'STEP RULES', 'USER', { prefix: 'SHARED', onProvider: p => { seen = p; }, onMeta: m => { meta = m; } });
        assert.equal(out, 'ok');
        assert.equal(bodies[0].messages[0].content, 'SHARED\n\nSTEP RULES');
        assert.deepEqual(bodies[0].provider, { sort: 'throughput' });
        assert.equal(seen, 'Parasail');
        assert.equal(meta.usage.prompt_tokens_details.cached_tokens, 8);
        await C.send(s, 'STEP RULES', 'USER', { prefix: 'SHARED', pin: 'Parasail' });
        assert.deepEqual(bodies[1].provider, { order: ['parasail'], allow_fallbacks: true });
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('0.18.0: requests point to the shared context, the first warms the cache, the run is pinned; fill in 3 requests; a compact fix prompt', async () => {
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes('const mark = `(${label}: in the shared context at the top)`;') && index.includes('await Promise.race([run.warm,'));
    assert.ok(index.includes("onProvider: (p) => { if (run && !run.pin) run.pin = p; },") && index.includes("pin: run?.pin || '',"));
    assert.ok(index.includes('calls.run = { ...(calls.run || {}), shared: sharedContext('));
    assert.ok(index.includes('(${u.prompt_tokens_details.cached_tokens} cached)'));
    assert.equal(U.fillPlan(U.LEAD_KINDS).flat().length, 3, 'three fill requests for a lead card');
    const compact = U.fixSystemPrompt('Leon', { compact: true });
    assert.ok(compact.length < U.fixSystemPrompt('Leon').length / 4 && compact.includes('WHAT TO RETURN') && compact.includes('<drop op="3">') && compact.includes('Each problem below says which rule the change breaks'));
    assert.ok(index.includes('compact: !(p.stale || p.missing || p.stances || p.lint || p.before)'));
});


// ---------------------------------------------------------------- 0.18.1: sources that point at the shared context, story years, clause cuts, days the chat no longer has

const SB_CARD = `SABLE NEINVITE — Lead character

KNOWLEDGE
- Knows about the second cohort.
- Does not know: that Thorne already knows about the four; about Virel's vials (the one room she hasn't fully searched is the floor of his study); that Thorne asked Leon whether he could put down any of them.

SECRETS
- That she saw Nyxara kiss Leon in 1141, and has told no one.

RELATIONSHIPS

VIREL NOCTUS
- Wants: to beat him; to know what he hides.
- Shared history:
  - 1134: he was struck for arguing for her release.

LEON (the fifth member of Infernal)
- Now: Leon has seen the four of them in Virel's bed.
- Shared history:
  - 1134: he pushed his bread through the bars to her every night.`;
const SB_HEAD = (d, t) => `[ 🕰️ 09:00 PM | 🗓️ ${d} | 📍 Manor ]\n${t}`;
const SB_CHAT = Array.from({ length: 257 }, () => ({ is_user: false, name: 'GM', mes: 'Snow falls.' }));
SB_CHAT[227] = { is_user: false, name: 'GM', mes: SB_HEAD('Day 6 - Wednesday 17 December', 'The fire cracks.') };
SB_CHAT[229] = { is_user: true, name: 'Leon', mes: 'I say "Im going to leave the group, the manor and find my own way, my own.. someone. By myself."' };
SB_CHAT[232] = { is_user: false, name: 'GM', mes: 'Sable says, "You know where the manor is. ...You know where I am."' };
SB_CHAT[243] = { is_user: false, name: 'GM', mes: SB_HEAD('Day 96 - Wednesday 17 March 1148', 'Leon rides in.') };
SB_CHAT[244] = { is_user: false, name: 'GM', mes: 'Sable steps out of shadow. "Golden boy. Three months and not a note."' };
SB_CHAT[246] = { is_user: false, name: 'GM', mes: '"That\'s a long ride for a bath, golden boy." Later: "Keep the knife. ...It was always yours anyway."' };
SB_CHAT[254] = { is_user: false, name: 'GM', mes: 'She takes the key ring. "I\'ll be quick, big lad."' };
const SB_LOG = [
    '- Day 1 - Friday 12 December: Leon returned a week early and saw Sable in bed with the others. Present: Sable, Leon. (summary: "all four froze when Sable noticed him") [no source]',
    '- undated: Leon revealed he knew she watched from the dark when Nyxara kissed him. Present: Leon, Sable. (summary)',
    '- Day 2 - Saturday 13 December: Leon sat meditating on the hall hearth stones; Sable joined him. Present: Leon, Sable. (summary)',
    '- Stance: undated — Leon refused the four because he does not share. (summary)',
    '- Day 6 - Wednesday 17 December: At the fire Leon announced he is leaving the party. Present: all five. (summary)',
    '- Day 96 - Wednesday 17 March 1148: At the manor, Virel sent Sable for the medicine box, and her eyes went once to the floorboards under the desk. Present: Kaar, Virel, Sable (#254: "I\'ll be quick, big lad.")',
];
const SB_NOTEBOOK = ['[R] Over the winter (December 1147 to March 1148): In January, at the long table, he blamed Sable and Nyxara for the night Leon left, then took it back.'];
const SB_SRC = { log: SB_LOG, extra: [...SB_NOTEBOOK], notebook: SB_NOTEBOOK, chat: SB_CHAT, years: U.storyYears(SB_LOG, SB_NOTEBOOK, 'Day 104 - Thursday 25 March 1148') };
const sbLine = s => SB_CARD.split('\n').findIndex(l => l.includes(s)) + 1;
const sbOp = o => U.resolveOps(SB_CARD, [{ id: 1, find: null, source: 'update', ...o }], U.updatableRanges(SB_CARD))[0];
const sbWarn = op => U.opWarnings(op, { personaNames: ['Leon'], src: SB_SRC, original: U.originalLineSet(SB_CARD) });

test('0.18.1: a source quoting a notebook line or a scene message holds, whatever it calls it', () => {
    const virel = sbOp({ type: 'add', line: sbLine('1134: he was struck'), text: '  - January 1148: at the long table he blamed her and Nyxara for the night Leon left, then took it back.', sourceText: `GM'S NOTEBOOK 16 (shared context): "In January, at the long table, he blamed Sable and Nyxara for the night Leon left, then took it back" — the entry is headed "over the winter"; also tracker row "Virel Noctus and Nyxara Vell: Virel blamed Sable and Nyxara for Leon leaving, then took it back"` });
    assert.deepEqual(sbWarn(virel).problems, []);
    const scene = sbOp({ type: 'add', line: sbLine('bread through the bars'), text: '  - Day 6 - Wednesday 17 December: at the fire Leon told them "Im going to leave the group, the manor and find my own way, my own.. someone. By myself." and walked out into the snow alone; Sable said "You know where the manor is. ...You know where I am." and did not follow.', sourceText: `Scene #230 (shared context): Leon at the fire: "Im going to leave the group, the manor and find my own way, my own.. someone. By myself." — all present; Scene #232 (shared context): Sable: "You know where the manor is. ...You know where I am." — also\n${SB_LOG[4]}` });
    assert.deepEqual(sbWarn(scene).problems, []);
    const fake = sbOp({ type: 'add', line: sbLine('bread through the bars'), text: '  - Day 96 - Wednesday 17 March 1148: she told him "I will love you forever, golden boy."', sourceText: '#246 ("I will love you forever, golden boy.")' });
    const p = sbWarn(fake).problems;
    assert.ok(p.some(x => x.startsWith('Source not in the log')) && p.some(x => x.startsWith('Quote not in the chat')), 'a quote the chat doesn\'t have still fails');
    assert.ok(U.sharedContext('Sable', { log: SB_LOG }).text.includes('Never as "the shared context"'));
});

test('0.18.1: a quote in the message two away from the one named counts', () => {
    const op = sbOp({ type: 'add', line: sbLine('bread through the bars'), text: '  - Day 96 - Wednesday 17 March 1148: she met him with "Three months and not a note" and told him "Keep the knife. ...It was always yours anyway."', sourceText: '#246 ("Three months and not a note." / "Keep the knife. ...It was always yours anyway.")' });
    assert.deepEqual(sbWarn(op).problems, []);
    assert.ok(U.quoteNear('Golden boy. Three months and not a note.', SB_CHAT, 246) && !U.quoteNear('Golden boy. Three months and not a note.', SB_CHAT, 249));
    assert.equal(U.chatQuotes('#246 ("Golden boy. Three months and not a note.")', SB_CHAT).quoted.length, 1);
});

test('0.18.1: a year the story runs through is not a detail the source must have; another year is', () => {
    assert.deepEqual([...U.storyYears(SB_LOG, SB_NOTEBOOK)], ['1147', '1148']);
    assert.equal(U.storyYears('paid 2000 coins').size, 0, 'a bare number is not a year');
    const ok = sbOp({ type: 'add', line: sbLine('1134: he was struck'), text: '  - January 1148: at the long table he blamed her and Nyxara for the night Leon left, then took it back.', sourceText: 'notebook: "In January, at the long table, he blamed Sable and Nyxara for the night Leon left, then took it back"' });
    assert.deepEqual(sbWarn(ok).problems, []);
    const off = sbOp({ type: 'add', line: sbLine('1134: he was struck'), text: '  - January 1150: at the long table he blamed her and Nyxara for the night Leon left, then took it back.', sourceText: 'notebook: "In January, at the long table, he blamed Sable and Nyxara for the night Leon left, then took it back"' });
    assert.ok(sbWarn(off).problems.includes('"1150" isn\'t in its source.'));
});

test('0.18.1: a sourced cut of a clause from an original line goes to the review unticked; a rewrite still fails', () => {
    const cut = sbOp({ source: 'sweep', type: 'edit', line: sbLine('Does not know'), find: "about Virel's vials (the one room she hasn't fully searched is the floor of his study); ", text: '', sourceText: SB_LOG[5] });
    const w = sbWarn(cut);
    assert.deepEqual(w.problems, []);
    assert.ok(w.untick && w.warnings.some(x => x.startsWith("Cuts the author's words: \"about Virel's vials")));
    const bare = sbOp({ source: 'sweep', type: 'edit', line: sbLine('Does not know'), find: "about Virel's vials (the one room she hasn't fully searched is the floor of his study); ", text: '', sourceText: '' });
    assert.ok(sbWarn(bare).problems.some(x => x.startsWith('No source quoted')), 'no source: still a problem');
    const rewrite = sbOp({ source: 'coherence', type: 'edit', line: sbLine('Does not know'), text: "- Knows about Virel's vials: in February 1148 she lifted the floor of his study and found three vials.", sourceText: '' });
    assert.ok(sbWarn(rewrite).problems.some(x => x.startsWith('Cuts words from the original card')));
});

test('0.18.1: days the chat no longer has: changes resting only on them are dropped before the check; their stances aren\'t asked for', async () => {
    const days = U.chatDays(SB_CHAT);
    assert.deepEqual([...days], [6, 96]);
    assert.deepEqual(U.logLineDays(SB_LOG), [1, 1, 2, 2, 6, 96]);
    const op = src => ({ source: 'update', type: 'add', result: ['  - x'], sourceText: src });
    assert.deepEqual(U.unquotableOnly(op(SB_LOG[2]), SB_LOG, days), ['Day 2']);
    assert.deepEqual(U.unquotableOnly(op(`${SB_LOG[1]}\n${SB_LOG[0]}`), SB_LOG, days), ['Day 1'], 'an undated line takes the day before it');
    assert.equal(U.unquotableOnly(op(SB_LOG[4]), SB_LOG, days), null, 'Day 6 has messages: the fix step may still quote them');
    assert.equal(U.unquotableOnly(op(`${SB_LOG[2]}\n#244 ("Golden boy. Three months")`), SB_LOG, days), null);
    assert.equal(U.unquotableOnly(op(`${SB_LOG[2]}\nsomething else`), SB_LOG, days), null);
    assert.equal(U.unquotableOnly({ ...op(SB_LOG[2]), madeUp: true }, SB_LOG, days), null);
    assert.equal(U.unquotableOnly({ ...op(SB_LOG[2]), source: 'sweep' }, SB_LOG, days), null);
    assert.equal(U.unquotableOnly(op(SB_LOG[2]), SB_LOG, new Set()), null, 'a chat without dated headers: nothing to go by');
    assert.ok(!U.logLineQuotable(SB_LOG[3], 2, days) && U.logLineQuotable(SB_LOG[5], 96, days));
    assert.ok(U.unquotableDaysNote(SB_LOG, days).startsWith('THE DAYS THE CHAT NO LONGER HAS: Day 1 to Day 2.'));
    assert.equal(U.unquotableDaysNote(SB_LOG, new Set([1, 2, 6, 96])), '');
    const fs = await import('node:fs');
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(index.includes('const days = unquotableOnly(op, job.log, job.msgDays);') && index.includes('if (isStanceItem(op, job.stances)) continue;'));
    assert.ok(index.includes('missingStances(job.stancesDue || job.stances || [],'));
    assert.equal(U.STEP_TOKENS.log, 20000);
});
