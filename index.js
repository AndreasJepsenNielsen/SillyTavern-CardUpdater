// Card Updater for SillyTavern.
// Drafts updates to character cards from what has happened in the chat, as a list of changes to single lines.
// Each change is checked against the story and can be ticked on its own; the previous version is kept in the chat.

import { looksLikeCard, nameVariants, titleCase, mentionsAny, stringHash, headingInfo } from './cardparse.js';
import {
    UPDATABLE, updatableRanges, sectionRanges, rangeBody, applyReplacements, canonPointBody, storyItems, filterForCharacter,
    chunkItems, trackerLines, storyDateFrom, logSystemPrompt, logUserPrompt, parseLog, systemPrompt, userPrompt, parseReply,
    matchRange, lineDiff, checkUpdate, markNewLines, stripNewMarks, lostOriginalLines, tightenSystemPrompt, tightenUserPrompt,
    checkSystemPrompt, checkUserPrompt, parseCheck, findRepeats, lineLabels,
    numberCard, sectionSpans, parseOps, resolveOps, applyOps, normalizeLogLines, opsCheckSystemPrompt, opsCheckUserPrompt,
    parseOpsCheck, fixSystemPrompt, fixUserPrompt, opWarnings, opRepeats, wordDiff, nearRepeats, cardTier, sizeWarnings, originalLineSet, checkLogLines, retellings, unreferencedHistory,
    storyDates, storyDaysNote, editableRanges, sweepSystemPrompt, sweepUserPrompt, personaEntryLines, dayLabelOps, notebookLines,
    canonOp, uncardedPeople, spokenLines, identityAge, skeletonCard, addSections, missingKinds, finishCard, fillPlan,
    fillBudget, fillSystemPrompt, fillUserPrompt, parseFill, LEAD_KINDS, sectionHeading, splitByAuthor, cardSlice, looksMissing, expandNotebook, sharedContext, fillTemplate,
    chatDays, logLineDays, logLineQuotable, unquotableOnly, storyYears, unquotableDaysNote,
    portraitTargets, sceneText, portraitSystemPrompt, portraitUserPrompt, cardAfter, numberAfter, coherenceSystemPrompt,
    coherenceUserPrompt, applyCoherence, canonStamp, dayOf, firstMessageOfDay, keepLogBefore, readStart,
    stanceLines, missingStances, isStanceItem, linesToTest, parseHolds, outOfOrder,
    cardLint, relatedLines, sizeCandidates, cutSystemPrompt, cutUserPrompt, parseCuts, verifyCuts, changeDayOf, holdsVerified,
    describeOp, thinkingLeash, STEP_TOKENS, cutFlagged, expandSource, numberSome,
} from './updater.js';
import { send, testConnection, summaryceptionConnection, ModelError, THINKING_LEVELS, parseBodyParams } from './connection.js';

const MODULE = 'cardUpdater';
const VERSION = '0.18.1'; // keep in step with manifest.json
const LOG = '[Card Updater]';
const MAX_VERSIONS = 5;
const CHUNK_CHARS = 24000; // about 6k tokens of story per log request
const PARALLEL = 3; // log requests sent at the same time
const SCENE_CHARS = 60000; // about 16k tokens of chat for rewriting how a character is with the player

const DEFAULTS = Object.freeze({
    source: 'openai', // 'openai' (direct endpoint) | 'profile' | 'chat'
    apiUrl: '',
    apiKey: '',
    apiModel: '',
    maxTokens: 32000,
    temperature: 0.8,
    bodyParams: '', // extra fields for every direct request, YAML or JSON, like SillyTavern's Include Body Parameters
    logThinking: 'medium', // low thinking mixed up who did what
    updateThinking: 'high',
    checkThinking: 'medium',
    updateModel: '', // model for updating and tightening; empty = the same as for reading
    checkDrafts: true,
    fixDrafts: true, // send what the check finds back for fixing
    sweepDrafts: true, // one pass over every line for what is no longer true
    portraitDrafts: true, // rewrite how the character is with the player character, whole, from the scenes
    coherenceDrafts: true, // a last read of the whole card as it will be, for splices and clashes
    cardLimit: 7000, // tokens; a lead card over this gets a warning (the template's lead size, 5000, is a minimum, not a ceiling)
    entryShare: 30, // %; the entry for the persona over this share of the card's limit gets a warning
    profileId: '',
    firstRunMessages: 0, // without a Summaryception summary, the first run reads the last N messages (0 = all)
    sections: Object.fromEntries(UPDATABLE.map(([k]) => [k, true])),
    copiedFromSummaryception: false,
    cardsAtOnce: 3, // cards drafted side by side (0.14.0)
    fastestProvider: true, // OpenRouter: provider.sort "throughput" (0.14.0)
    testMode: false, // every step capped at 8,000 tokens; the first cap hit stops the run (0.15.0)
});

function ctx() {
    return SillyTavern.getContext();
}

function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE] || typeof all[MODULE] !== 'object') all[MODULE] = {};
    const s = all[MODULE];
    const firstLoad = !Object.keys(s).length;
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = typeof v === 'object' ? structuredClone(v) : v;
    }
    for (const [k] of UPDATABLE) if (s.sections[k] === undefined) s.sections[k] = true;
    if (firstLoad) s.settingsVersion = 6;
    if ((s.settingsVersion || 1) < 2) {
        // 0.5 was the first default; GLM's reasoning models loop more easily that low.
        if (s.temperature === 0.5) s.temperature = 0.8;
        s.settingsVersion = 2;
    }
    if (s.settingsVersion < 3) {
        // The model's default thinking ran long on the card update.
        if (s.updateThinking === 'default') s.updateThinking = 'medium';
        s.settingsVersion = 3;
    }
    if (s.settingsVersion < 4) {
        // Low thinking mixed up names in the log; every step gets at least Medium.
        if (['off', 'low', 'default'].includes(s.logThinking)) s.logThinking = 'medium';
        if (['off', 'low', 'default'].includes(s.updateThinking)) s.updateThinking = 'medium';
        s.settingsVersion = 4;
    }
    if (s.settingsVersion < 5) {
        // Updating a card is the hard step; it gets more room to think.
        if (s.updateThinking === 'medium') s.updateThinking = 'high';
        s.settingsVersion = 5;
    }
    if (s.settingsVersion < 6) {
        // Thinking is never turned off (full GLM refuses it), and the size check only flags real bloat.
        if (s.cardLimit === 5000) s.cardLimit = 7000;
        delete s.thinkingRequired;
        s.settingsVersion = 6;
    }
    for (const k of ['logThinking', 'updateThinking', 'checkThinking']) if (!THINKING_LEVELS.includes(s[k])) s[k] = 'medium';
    return s;
}

function save() {
    ctx().saveSettingsDebounced();
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[ch]));
}

// ---------------------------------------------------------------- lorebooks and cards

function activeLorebooks() {
    const c = ctx();
    const names = new Set();
    if (c.chatMetadata?.world_info) names.add(c.chatMetadata.world_info);
    $('#world_info option:selected').each(function () {
        const t = $(this).text().trim();
        if (t) names.add(t);
    });
    const charWorld = c.characters?.[c.characterId]?.data?.extensions?.world;
    if (charWorld) names.add(charWorld);
    const all = new Set(c.getWorldInfoNames ? c.getWorldInfoNames() : []);
    return [...names].filter(n => !all.size || all.has(n));
}

function cardNames(entry) {
    const names = new Set();
    const add = (raw) => nameVariants(raw).forEach(n => names.add(n));
    for (const k of Array.isArray(entry.key) ? entry.key : []) {
        const key = String(k ?? '').trim();
        if (key && !key.startsWith('/')) add(key);
    }
    add(entry.comment || '');
    const first = (String(entry.content ?? '').split(/\r?\n/).find(l => l.trim()) || '').trim();
    if (/^#{1,6}\s/.test(first)) add(first.replace(/^#+\s*/, ''));
    return [...names];
}

async function loadCards(worlds) {
    const c = ctx();
    const cards = [];
    for (const world of worlds) {
        let data;
        try {
            data = await c.loadWorldInfo(world);
        } catch (err) {
            console.warn(LOG, 'could not load lorebook', world, err);
            continue;
        }
        for (const [uid, e] of Object.entries(data?.entries || {})) {
            if (!e || typeof e.content !== 'string' || !looksLikeCard(e.content)) continue;
            const names = cardNames(e);
            const title = String(e.comment || (names[0] ? titleCase(names[0]) : `Entry ${uid}`));
            const tier = cardTier(getOriginal(`${world}|${uid}`) ?? e.content, settings().cardLimit);
            cards.push({ world, uid: String(uid), title, names, disabled: !!e.disable, tokens: approxTokens(e.content.length), tier, stamp: canonStamp(e.content) });
        }
    }
    return cards;
}

function countMentions(text, names) {
    let n = 0;
    for (const line of String(text).split('\n')) if (mentionsAny(line, names)) n++;
    return n;
}

// ---------------------------------------------------------------- data kept in the chat

function chatStore() {
    const md = ctx().chatMetadata;
    if (!md[MODULE] || typeof md[MODULE] !== 'object') md[MODULE] = {};
    if (!md[MODULE].versions) md[MODULE].versions = {};
    if (!md[MODULE].logs) md[MODULE].logs = {};
    if (!md[MODULE].originals) md[MODULE].originals = {};
    if (!md[MODULE].saved) md[MODULE].saved = {};
    if (!md[MODULE].savePoints) md[MODULE].savePoints = {};
    return md[MODULE];
}

/**
 * Where a card's last saved update left the story: the first message its log didn't cover, and the date stamped on
 * the card. Chats from before 0.12.1 have none, so the newest Versions entry with a story date stands in (entries
 * made by Restore have none).
 * @returns {{message: number, storyDate: string} | null}
 */
function savePoint(key) {
    const st = chatStore();
    if (st.savePoints[key]) return st.savePoints[key];
    const v = (st.versions[key] || []).find(x => x.storyDate && !x.restored);
    return v ? { message: v.message, storyDate: v.storyDate } : null;
}

/** Records the save point after an update or a new card is saved. */
function markSaved(key, content, storyDate) {
    const log = getLog(key);
    const date = canonStamp(content) || storyDate;
    if (!date) return;
    chatStore().savePoints[key] = { message: Number.isInteger(log?.coveredTo) ? log.coveredTo + 1 : (ctx().chat?.length ?? 0), storyDate: date };
}

/** A card's CANON POINT stamp, its story day and the first message of that day in this chat. */
function stampInfo(date) {
    const chat = ctx().chat || [];
    const day = dayOf(date, chat);
    return { date, day, from: firstMessageOfDay(chat, day) };
}

/**
 * If the card was changed outside Card Updater since it last saved it (by hand, or in another chat), that text
 * becomes the card's original: Tighten then leaves those edits alone. Cards updated before this was tracked
 * count as changed once.
 * @returns {Promise<boolean>} whether the card was found changed
 */
async function syncBaseline(key, current) {
    const st = chatStore();
    const h = String(stringHash(current));
    if (st.saved[key] === h) return false;
    const known = st.saved[key] !== undefined || getOriginal(key) !== null;
    // (0.13.0) A card put back by hand as one of its kept versions is a restore: the original stays the author's card.
    const norm = t => String(t ?? '').replace(/\r/g, '').trim();
    const restored = (st.versions[key] || []).some(v => norm(v.content) === norm(current));
    if (known && !restored) st.originals[key] = current;
    st.saved[key] = h;
    await ctx().saveMetadata();
    return known && !restored;
}

function editedNote(edited) {
    return edited ? '<div class="cu-muted">This card was changed outside Card Updater since its last update, so the current text now counts as its original: Tighten leaves those lines alone.</div>' : '';
}

/** The card as it was before its first update in this chat, for telling original lines from lines added in play. */
function getOriginal(key) {
    const st = chatStore();
    if (typeof st.originals[key] === 'string') return st.originals[key];
    const versions = st.versions[key];
    return versions?.length ? versions[versions.length - 1].content : null;
}

function versionStore() {
    return chatStore().versions;
}

/** A card's log: lines of what happened to the character, the message it covers up to, and how many lines the card holds. */
function getLog(key) {
    const l = chatStore().logs[key];
    return l && Array.isArray(l.lines) ? l : null;
}

async function keepVersion(card, content, storyDate, { restored = false } = {}) {
    const store = versionStore();
    const key = `${card.world}|${card.uid}`;
    const st = chatStore();
    if (typeof st.originals[key] !== 'string') st.originals[key] = getOriginal(key) ?? content;
    const list = store[key] || [];
    list.unshift({ title: card.title, world: card.world, uid: card.uid, at: new Date().toISOString(), message: ctx().chat?.length ?? 0, storyDate: storyDate || '', content, ...(restored ? { restored: true } : {}) });
    store[key] = list.slice(0, MAX_VERSIONS);
    await ctx().saveMetadata();
}

async function writeEntry(world, uid, content) {
    const c = ctx();
    const data = await c.loadWorldInfo(world);
    if (!data?.entries?.[uid]) throw new Error(`Entry ${uid} is no longer in ${world}.`);
    data.entries[uid].content = content;
    await c.saveWorldInfo(world, data, true);
    try {
        c.reloadWorldInfoEditor?.(world, false);
    } catch { /* editor not open */ }
}

async function readEntry(world, uid) {
    const data = await ctx().loadWorldInfo(world);
    return data?.entries?.[uid]?.content ?? null;
}

// ---------------------------------------------------------------- planning

function approxTokens(chars) {
    return Math.round(chars / 3.8);
}

/**
 * What a card's run will read: the story pieces involving them from where it starts, in chunks.
 * @param {{choice?: string, pick?: number|null, stamp?: string}} read the window's "Read the story from", and the
 *   card's CANON POINT stamp (read fresh at run time)
 */
function planCard(card, read = {}) {
    const c = ctx();
    const s = settings();
    const key = `${card.world}|${card.uid}`;
    let log = getLog(key);
    const saved = savePoint(key);
    const stamp = stampInfo(read.stamp ?? card.stamp ?? '');
    const start = readStart({
        choice: read.choice || 'continue', pick: read.pick ?? null, stamp,
        saved: saved ? { day: dayOf(saved.storyDate, c.chat), storyDate: saved.storyDate } : null,
        hasLog: !!log, chatLength: c.chat?.length || 0,
    });
    if (start.rebuild) log = null;
    else if (start.from !== null) {
        // Read again from there: the log keeps what came before, and only what is read now goes to the update.
        const kept = log ? keepLogBefore(log.lines, start.from, c.chat) : [];
        log = { coveredTo: start.from - 1, lines: kept, applied: kept.length };
    }
    const since = log && Number.isInteger(log.coveredTo) ? log.coveredTo : null;
    const { items, end } = storyItems(c.chat, c.chatMetadata?.summaryception, { userName: c.name1, since, firstRunMessages: read.all ? 0 : Number(s.firstRunMessages) || 0 });
    const kept = filterForCharacter(items, card.names);
    const chunks = chunkItems(kept, CHUNK_CHARS);
    const pending = log ? log.lines.length - (log.applied || 0) : 0;
    const notebook = notebookLines(c.chat, card.names).length;
    // The rewrite of how they are with the player character reads the scenes from the same place.
    const scenesFrom = start.from ?? (start.rebuild ? 0 : (saved?.message ?? 0));
    return { key, log, since, end, chunks, pending, notebook, start, scenesFrom, readChars: chunks.reduce((a, ch) => a + ch.text.length, 0) };
}

function planText(card, plan, relog = false) {
    const parts = [];
    if (plan.start?.note) parts.push(plan.start.note);
    if (plan.chunks.length) {
        const from = plan.since === null ? 'the whole story' : `the story after message #${plan.since}`;
        parts.push(`reads ${from}: ${plan.chunks.length} part${plan.chunks.length === 1 ? '' : 's'}, about ${approxTokens(plan.readChars).toLocaleString()} tokens`);
    } else {
        parts.push(plan.since === null ? 'nothing in the story names them' : `nothing new since message #${plan.since}`);
    }
    if (relog && plan.log) parts.push(`updates from all ${plan.log.lines.length} logged lines`);
    else if (plan.pending) parts.push(`${plan.pending} logged line${plan.pending === 1 ? '' : 's'} not in the card yet`);
    if (plan.log) parts.push(`log has ${plan.log.lines.length} line${plan.log.lines.length === 1 ? '' : 's'}`);
    if (plan.notebook) parts.push(`${plan.notebook} notebook line${plan.notebook === 1 ? '' : 's'} about them`);
    return `${card.title}: ${parts.join(' · ')}`;
}

/** Sends once, and once more if the model got stuck or ran out of tokens. */
const LOWER = { high: 'medium', medium: 'low', low: 'low' };
const TEST_TOKENS = 8000; // test mode: every step's cap, thinking included (0.15.0)

/**
 * Sends once, and once more if the model got stuck or ran out of tokens (0.14.0): a step's thinking is leashed and
 * capped; a reply cut off at the length limit, or stopped for repeating itself, is never sent again unchanged: the
 * retry thinks one level lower and is told it ran out of room. With `noLengthRetry` that error goes to the caller,
 * which splits the input instead. Every request goes into `calls` for the run report.
 */
async function sendWithRetry(s, system0, user, opts) {
    const step = opts.step || '';
    const system = `${system0}${thinkingLeash(step)}`;
    const cap = s.testMode ? TEST_TOKENS : STEP_TOKENS[step];
    const base = { ...opts };
    if (cap && (!base.maxTokens || s.testMode)) base.maxTokens = Math.min(Number(base.maxTokens || s.maxTokens) || cap, cap);
    // (0.18.0) The run's shared context (the log, the story days, the notebook, the tracker rows, the scenes, the
    // template) goes first in every request, the same each time, and the copy inside this request's own text
    // becomes a pointer to it. The first request after it is set goes alone; the others wait for its first token,
    // so the provider's cache already holds it. Every request of the run stays on the run's provider.
    const run = Array.isArray(opts.calls) ? (opts.calls.run ||= {}) : null;
    // Only the direct endpoint sends the shared context; a connection profile or the chat's own connection gets
    // each request whole, as before.
    const shared = s.source === 'profile' || s.source === 'chat' ? null : (run?.shared || null);
    let userText = user;
    let systemText = system;
    if (shared) {
        for (const [label, text] of shared.blocks) {
            if (!text || text.length < 200) continue;
            const mark = `(${label}: in the shared context at the top)`;
            userText = userText.split(text).join(mark);
            systemText = systemText.split(text).join(mark);
        }
        if (!run.warm) {
            let done;
            run.warm = new Promise((r) => { done = r; });
            run.warmDone = () => { done(); run.warmDone = null; };
        } else if (run.warmDone) {
            await Promise.race([run.warm, new Promise(r => setTimeout(r, 60000))]);
        }
    }
    const once = async (sys0, o, retry) => {
        const sys = sys0 === system ? systemText : (shared ? sys0.split(system).join(systemText) : sys0);
        const rec = { step: opts.stepLabel || step || 'request', at: Date.now(), inChars: sys.length + userText.length + (shared ? shared.text.length : 0), retry: retry || '' };
        if (Array.isArray(opts.calls)) opts.calls.push(rec);
        const onProgress0 = o.onProgress;
        try {
            return await send(s, sys, userText, {
                ...o,
                prefix: shared ? shared.text : '',
                pin: run?.pin || '',
                onProvider: (p) => { if (run && !run.pin) run.pin = p; },
                onProgress: (x) => { if (run?.warmDone && shared) run.warmDone(); if (onProgress0) onProgress0(x); },
                onMeta: (m) => { rec.meta = m; if (run?.warmDone && shared) run.warmDone(); },
            });
        } catch (err) {
            rec.error = err?.message || String(err);
            if (run?.warmDone && shared) run.warmDone();
            throw err;
        } finally {
            rec.ms = Date.now() - rec.at;
            if (run?.warmDone && shared) run.warmDone();
        }
    };
    try {
        return await once(system, base, '');
    } catch (err) {
        if (opts.signal?.aborted) throw err;
        // (0.15.15) A dropped connection is tried once more.
        if (!(err instanceof ModelError)) {
            if (!/network|fetch|socket|terminated|ECONN|timed? ?out/i.test(String(err?.message || err))) throw err;
            console.warn(LOG, 'retrying after a dropped connection:', err?.message);
            return await once(system, base, 'again');
        }
        if (!err.retryable) throw err;
        // (0.15.0) Test mode: the first step that hits the cap stops the whole run, with what it was thinking.
        if (s.testMode && (err.kind === 'length' || err.kind === 'loop')) {
            const rec = (opts.calls || []).slice(-1)[0];
            const info = { step: opts.stepLabel || step || 'request', message: err.message, tail: err.reasoningTail || '', seconds: rec ? Math.round((Date.now() - rec.at) / 1000) : 0, calls: opts.calls || [] };
            const onStop = opts.onTestStop || opts.signal?.onTestStop;
            if (onStop) onStop(info);
            const stop = new ModelError(`Test mode: the ${info.step} request hit the ${TEST_TOKENS.toLocaleString()}-token cap, so the run stopped.`, { reasoningTail: info.tail, kind: 'testStop' });
            stop.testStop = info;
            throw stop;
        }
        if (err.kind === 'length' || err.kind === 'loop') {
            if (opts.noLengthRetry) throw err;
            console.warn(LOG, 'retrying with less thinking after:', err.message);
            if (opts.onRetry) opts.onRetry(err);
            const note = '\n\nYOUR LAST ANSWER TO THIS RAN OUT OF ROOM while thinking. Decide each item once, briefly, and write the reply.';
            return await once(`${system}${note}`, { ...base, reasoning: LOWER[base.reasoning] || 'low' }, 'less thinking');
        }
        console.warn(LOG, 'retrying after:', err.message);
        if (opts.onRetry) opts.onRetry(err);
        return await once(system, base, 'again');
    }
}

function errorHtml(prefix, err, signal) {
    const stop = err?.testStop || signal?.testStop;
    if (stop) {
        const rows = (stop.calls || []).map(r => `${r.step}${r.retry ? ` [${r.retry}]` : ''}: ${Math.round((r.ms || 0) / 1000)} s${r.meta?.usage?.completion_tokens !== undefined ? `, ${r.meta.usage.completion_tokens} out` : ''}${r.error ? ' (stopped)' : ''}`);
        return `<div class="cu-warn"><b>Test mode:</b> the ${esc(stop.step)} request hit the ${TEST_TOKENS.toLocaleString()}-token cap${stop.seconds ? ` after ${stop.seconds} s` : ''}, so the run stopped. Nothing was saved.</div>${rows.length ? `<div class="cu-muted">Requests so far: ${esc(rows.join(' · '))}</div>` : ''}${stop.tail ? `<details open><summary>End of its thinking</summary><pre class="cu-pre">${esc(stop.tail)}</pre></details>` : ''}`;
    }
    if (signal?.aborted) return '<div class="cu-warn">Cancelled.</div>';
    const tail = err?.reasoningTail ? `<details><summary>End of the model's thinking</summary><pre class="cu-pre">${esc(err.reasoningTail)}</pre></details>` : '';
    return `<div class="cu-warn">${esc(prefix)}: ${esc(err?.message || err)}${err instanceof ModelError && err.retryable ? ' (tried twice)' : ''}</div>${tail}`;
}

/** Runs async tasks a few at a time; results come back in order. */
async function runPool(tasks, limit) {
    const results = new Array(tasks.length);
    let next = 0;
    let failed = null;
    const worker = async () => {
        while (next < tasks.length && !failed) {
            const i = next++;
            try {
                results[i] = await tasks[i]();
            } catch (err) {
                failed = failed || err;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    if (failed) throw failed;
    return results;
}

// ---------------------------------------------------------------- the update window

function sectionChips(s) {
    return UPDATABLE.map(([k, label]) => `<label class="checkbox_label cu-chip"><input type="checkbox" data-section="${k}"${s.sections[k] ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('');
}

async function openUpdater() {
    const c = ctx();
    const s = settings();
    if (!c.chat?.length) {
        toastr.info('Open a chat first.', 'Card Updater');
        return;
    }
    const allWorlds = c.getWorldInfoNames ? c.getWorldInfoNames() : [];
    const active = activeLorebooks();
    const hasSummary = (c.chatMetadata?.summaryception?.layers || []).some(l => Array.isArray(l) && l.length);
    const storyDate = storyDateFrom(c.chat);
    const storyText = storyItems(c.chat, c.chatMetadata?.summaryception, { userName: c.name1 }).items.map(x => x.text).join('\n');

    const root = $(`<div class="card-updater-window">
        <h3>Update character cards <span class="cu-muted">v${VERSION}</span></h3>
        <div class="cu-muted">First the story is read in parts and turned into a short log of what happened to each character; then the card is updated from that log. Logs are kept in this chat, so next time only the new part of the story is read.${hasSummary ? ' Uses the Summaryception summary where the chat has been summarised.' : ''}${storyDate ? ` Story date: <b>${esc(storyDate)}</b>.` : ''}</div>
        <div class="cu-row"><label>Lorebook</label><select class="text_pole cu-world"></select></div>
        <div class="cu-row cu-buttons"><div class="menu_button cu-select-story">Select everyone in the story</div><div class="menu_button cu-select-none">Clear</div></div>
        <div class="cu-cards"></div>
        <details class="cu-newcards"><summary><b>New cards</b>: people in the story without a card</summary>
            <div class="cu-muted">People who speak on screen or have an NPC agenda row, with no card in the lorebook above. A new card is a full lead card, 4,000 to 5,000 tokens: what the story shows goes in with its quote, and where the story is silent the rest is made up to fit (marked "made up" in the review). It goes through the same checks and review as an update, and is saved as a new entry with the same lorebook settings as your other cards.</div>
            <div class="cu-people"></div>
            <div class="cu-row"><input class="text_pole cu-newname" type="text" placeholder="Someone else: their name as the story writes it"><div class="menu_button cu-addname">Add</div></div>
            <div class="cu-row cu-buttons"><div class="menu_button cu-newdraft">Draft new cards</div></div>
        </details>
        <div class="cu-label">Sections to update</div>
        <div class="cu-chips">${sectionChips(s)}</div>
        <div class="cu-row cu-readfrom"><label title="Where the ticked cards' runs start reading. A card whose stamp is older than its last saved update (restored, or put back by hand) reads again from its stamped day by itself; the plan below says so.">Read the story from</label>
            <select class="text_pole cu-readfrom-sel">
                <option value="continue">Where each card's log left off</option>
                <option value="stamp">Each card's stamped day (CANON POINT)</option>
                <option value="start">The start of the story</option>
                <option value="message">Message #…</option>
            </select>
            <input class="text_pole cu-readfrom-msg" type="number" min="0" step="1" placeholder="message #" style="display:none; max-width: 8em"></div>
        <label class="checkbox_label cu-relog" title="For a card you restored or edited by hand: the update uses every line of its log, also the ones already marked as done. The story isn't read again."><input type="checkbox" class="cu-relog-box"><span>Update from the ticked cards' whole log again (the story isn't read again)</span></label>
        <label class="checkbox_label cu-original" title="Tighten may also condense lines from the card as it was before its first update: repeats, and old backstory down to one line per period. Those changes come flagged and unticked."><input type="checkbox" class="cu-original-box"><span>Tighten: also condense the original card (repeats and old backstory)</span></label>
        <div class="cu-plan cu-muted"></div>
        <div class="cu-row cu-buttons"><div class="menu_button cu-draft">Draft updates</div><div class="menu_button cu-tighten" title="Cut repeats and shorten lines that updates added. Lines from the original card are left alone.">Tighten ticked cards</div><div class="menu_button cu-reset" title="Forget where the ticked cards' logs and saves are, so they can be read again from any point. Versions and the original card are kept.">Reset saved progress</div><div class="menu_button cu-stop" style="display:none">Stop after this card</div></div>
        <div class="cu-reset-confirm" style="display:none"></div>
        <div class="cu-status cu-muted"></div>
        <div class="cu-results"></div>
    </div>`);

    const worldSel = root.find('.cu-world');
    worldSel.append(`<option value="__active__">Active lorebooks for this chat (${active.length})</option>`);
    for (const w of allWorlds) worldSel.append(`<option value="${esc(w)}">${esc(w)}</option>`);

    let cards = [];
    const chosenCards = () => root.find('[data-card]:checked').toArray().map(el => cards[Number(el.dataset.card)]).filter(Boolean);
    const readFrom = () => {
        const choice = String(root.find('.cu-readfrom-sel').val() || 'continue');
        const raw = root.find('.cu-readfrom-msg').val();
        const pick = raw === '' || raw === undefined ? null : parseInt(raw, 10);
        return { choice, pick: Number.isInteger(pick) ? pick : null };
    };
    const relog = () => root.find('.cu-relog-box').prop('checked');
    const renderPlan = () => {
        const chosen = chosenCards();
        if (!chosen.length) {
            root.find('.cu-plan').html('');
            return;
        }
        root.find('.cu-plan').html(chosen.map(card => `<div>${esc(planText(card, planCard(card, readFrom()), relog()))}</div>`).join(''));
    };
    const renderCards = async () => {
        const v = String(worldSel.val());
        const worlds = v === '__active__' ? active : [v];
        root.find('.cu-cards').html('<div class="cu-muted">Loading…</div>');
        cards = await loadCards(worlds);
        if (!cards.length) {
            root.find('.cu-cards').html('<div class="cu-muted">No character cards found. Cards are entries with all-caps sections like SPEECH AND VOICE and PERSONALITY.</div>');
            renderPlan();
            return;
        }
        const groups = new Map();
        for (const card of cards) {
            card.mentions = countMentions(storyText, card.names);
            if (!groups.has(card.world)) groups.set(card.world, []);
            groups.get(card.world).push(card);
        }
        let html = '';
        for (const [world, list] of groups) {
            html += `<div class="cu-group">${esc(world)}</div>`;
            list.sort((a, b) => b.mentions - a.mentions || a.title.localeCompare(b.title));
            for (const card of list) {
                const i = cards.indexOf(card);
                const log = getLog(`${card.world}|${card.uid}`);
                const seen = card.mentions ? `in ${card.mentions} line${card.mentions === 1 ? '' : 's'} of the story` : 'not in the story';
                const logged = log && Number.isInteger(log.coveredTo) ? ` · logged up to message #${log.coveredTo}` : '';
                html += `<label class="checkbox_label cu-card"><input type="checkbox" data-card="${i}"><span>${esc(card.title)}</span><span class="cu-muted">≈${card.tokens.toLocaleString()} tokens${card.tier?.limit && card.tokens > card.tier.limit ? ` (${card.tier.tier} card, over ${card.tier.limit.toLocaleString()})` : ''} · ${seen}${logged}${card.disabled ? ' · disabled entry' : ''}</span></label>`;
            }
        }
        root.find('.cu-cards').html(html);
        root.find('[data-card]').on('change', renderPlan);
        renderPlan();
        renderPeople();
    };
    let people = [];
    const renderPeople = () => {
        const known = cards.flatMap(card => [card.title, ...card.names]);
        const manual = people.filter(p => p.manual);
        people = [...uncardedPeople(c.chat, { known, persona: nameVariants(c.name1 || '') }), ...manual.filter(m => !known.includes(m.name))];
        if (!people.length) {
            root.find('.cu-people').html('<div class="cu-muted">Everyone who speaks on screen has a card.</div>');
            return;
        }
        root.find('.cu-people').html(people.map((p, i) => `<label class="checkbox_label cu-card"><input type="checkbox" data-person="${i}"><span>${esc(p.name)}</span><span class="cu-muted">${p.manual ? 'added by you' : `speaks or has an agenda in ${p.count} repl${p.count === 1 ? 'y' : 'ies'}${p.forms.length > 1 ? ` · also ${esc(p.forms.filter(f => f !== p.name).join(', '))}` : ''}`}</span></label>`).join(''));
    };
    root.find('.cu-addname').on('click', () => {
        const name = String(root.find('.cu-newname').val() || '').trim();
        if (!name) return;
        people.push({ name, forms: [name], count: 0, manual: true });
        root.find('.cu-newname').val('');
        const keep = new Set(root.find('[data-person]:checked').toArray().map(el => people[Number(el.dataset.person)]?.name));
        keep.add(name);
        renderPeople();
        root.find('[data-person]').each(function () { this.checked = keep.has(people[Number(this.dataset.person)]?.name); });
    });
    worldSel.on('change', renderCards);
    await renderCards();

    root.find('.cu-select-story').on('click', () => {
        root.find('[data-card]').each(function () {
            const card = cards[Number(this.dataset.card)];
            this.checked = !!card && card.mentions > 0;
        });
        renderPlan();
    });
    root.find('.cu-select-none').on('click', () => {
        root.find('[data-card]').prop('checked', false);
        renderPlan();
    });
    root.find('.cu-relog-box').on('change', renderPlan);
    root.find('.cu-readfrom-sel').on('change', function () {
        root.find('.cu-readfrom-msg').toggle(this.value === 'message');
        renderPlan();
    });
    root.find('.cu-readfrom-msg').on('input', renderPlan);
    // Reset saved progress: asks first, in the window, naming the cards.
    root.find('.cu-reset').on('click', () => {
        if (running) return;
        const chosen = chosenCards();
        if (!chosen.length) return toastr.info('Tick at least one card.', 'Card Updater');
        const box = root.find('.cu-reset-confirm');
        box.html(`<div class="cu-warn">Reset saved progress for ${esc(chosen.map(x => x.title).join(', '))}? Their logs and save points are deleted; Versions and the original cards are kept. The next run reads the whole story, or pick another start under "Read the story from".</div><div class="cu-row cu-buttons"><div class="menu_button cu-reset-yes">Yes, reset</div><div class="menu_button cu-reset-no">Cancel</div></div>`).show();
        box.find('.cu-reset-no').on('click', () => box.hide().empty());
        box.find('.cu-reset-yes').on('click', async () => {
            const st = chatStore();
            for (const card of chosen) {
                const key = `${card.world}|${card.uid}`;
                delete st.logs[key];
                delete st.savePoints[key];
            }
            await ctx().saveMetadata();
            box.hide().empty();
            toastr.success(`Saved progress reset for ${chosen.length} card${chosen.length === 1 ? '' : 's'}.`, 'Card Updater');
            await renderCards();
            const keys = new Set(chosen.map(x => `${x.world}|${x.uid}`));
            root.find('[data-card]').each(function () {
                const card = cards[Number(this.dataset.card)];
                this.checked = !!card && keys.has(`${card.world}|${card.uid}`);
            });
            renderPlan();
        });
    });
    root.find('[data-section]').on('change', function () {
        s.sections[this.dataset.section] = this.checked;
        save();
    });

    let running = false;
    let stopAfter = false;
    const abort = new AbortController();
    root.find('.cu-stop').on('click', () => {
        stopAfter = true;
        root.find('.cu-status').text('Stopping after this card…');
    });
    const runNew = async () => {
        if (running) return;
        const chosen = root.find('[data-person]:checked').toArray().map(el => people[Number(el.dataset.person)]).filter(Boolean);
        if (!chosen.length) return toastr.info('Tick at least one person under New cards.', 'Card Updater');
        running = true;
        stopAfter = false;
        root.find('.cu-draft, .cu-tighten, .cu-newdraft').addClass('disabled');
        root.find('.cu-stop').show();
        const v = String(worldSel.val());
        const worlds = v === '__active__' ? active : [v];
        // (0.16.0) A new card goes through the same pipeline as an update, from a skeleton built in code.
        const target = cards.find(cd => worlds.includes(cd.world))?.world || worlds[0];
        for (let i = 0; i < chosen.length; i++) {
            if (stopAfter || abort.signal.aborted) break;
            const block = $('<div class="cu-result"></div>').appendTo(root.find('.cu-results'));
            await runCard(newCardTarget(chosen[i], target, worlds), LEAD_KINDS, { choice: 'continue', all: true }, s, block, root.find('.cu-status'), abort.signal, `${i + 1}/${chosen.length}`);
        }
        running = false;
        root.find('.cu-draft, .cu-tighten, .cu-newdraft').removeClass('disabled');
        root.find('.cu-stop').hide();
        root.find('.cu-status').text(stopAfter ? 'Stopped.' : 'Done. Review each new card below and save the ones you want.');
    };
    root.find('.cu-newdraft').on('click', runNew);
    const runAll = async (tighten) => {
        if (running) return;
        const chosen = chosenCards();
        const kinds = UPDATABLE.filter(([k]) => s.sections[k]).map(([k]) => k);
        if (!chosen.length) return toastr.info('Tick at least one card.', 'Card Updater');
        if (!kinds.length) return toastr.info('Tick at least one section.', 'Card Updater');
        running = true;
        stopAfter = false;
        root.find('.cu-draft, .cu-tighten, .cu-newdraft').addClass('disabled');
        root.find('.cu-stop').show();
        const doRead = readFrom();
        const doRelog = relog();
        // (0.14.0) Cards side by side, up to "Cards at the same time"; each card's box shows its own progress.
        const tasks = chosen.map((card, i) => async () => {
            if (stopAfter || abort.signal.aborted) return;
            const block = $('<div class="cu-result"></div>').appendTo(root.find('.cu-results'));
            const line = $('<div class="cu-muted cu-card-status"></div>').appendTo(block);
            const cardStatus = { text: (t) => { line.text(t); } };
            const counter = `${i + 1}/${chosen.length}`;
            if (tighten) await runTighten(card, kinds, s, block, cardStatus, abort.signal, counter, root.find('.cu-original-box').prop('checked'));
            else await runCard(card, kinds, doRead, s, block, cardStatus, abort.signal, counter, doRelog);
        });
        root.find('.cu-status').text(`Drafting ${chosen.length} card${chosen.length === 1 ? '' : 's'}${chosen.length > 1 ? `, ${Math.min(chosen.length, Math.max(1, Number(s.cardsAtOnce) || 1))} at a time` : ''}… progress shows in each card's box.`);
        try {
            await runPool(tasks, Math.max(1, Number(s.cardsAtOnce) || 1));
        } catch (err) {
            console.error(LOG, err);
        }
        running = false;
        root.find('.cu-draft, .cu-tighten, .cu-newdraft').removeClass('disabled');
        root.find('.cu-stop').hide();
        root.find('.cu-relog-box').prop('checked', false);
        root.find('.cu-readfrom-sel').val('continue');
        root.find('.cu-readfrom-msg').val('').hide();
        renderPlan();
        root.find('.cu-status').text(stopAfter ? 'Stopped.' : 'Done. Review each card below and save what you want to keep.');
    };
    root.find('.cu-draft').on('click', () => runAll(false));
    root.find('.cu-tighten').on('click', () => runAll(true));

    const popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true, leftAlign: true });
    await popup.show();
    abort.abort();
}

function cardHead(card, extra = '') {
    return `<div class="cu-card-title">${esc(card.title)} <span class="cu-muted">${esc(card.world)}${extra ? ` · ${esc(extra)}` : ''}</span></div>`;
}

/** (0.16.0) The lorebooks' entries that aren't character cards (places, groups, the setting), for the fill step. */
async function worldText(worlds, maxChars = 24000) {
    const c = ctx();
    const out = [];
    let size = 0;
    for (const world of worlds) {
        let data;
        try {
            data = await c.loadWorldInfo(world);
        } catch {
            continue;
        }
        for (const e of Object.values(data?.entries || {})) {
            if (!e || e.disable || typeof e.content !== 'string' || !e.content.trim() || looksLikeCard(e.content)) continue;
            const t = `# ${String(e.comment || (e.key || [])[0] || 'Entry')}\n${e.content.trim()}`;
            if (size + t.length > maxChars) continue;
            out.push(t);
            size += t.length;
        }
    }
    return out.join('\n\n');
}

/** (0.17.2) One section (by kind) of each other character card, "Name: line" per line, for the fill step's looks. */
async function otherCardSections(worlds, card, kind, maxChars = 6000) {
    const c = ctx();
    const out = [];
    let size = 0;
    for (const world of worlds) {
        let data;
        try {
            data = await c.loadWorldInfo(world);
        } catch {
            continue;
        }
        for (const [uid, e] of Object.entries(data?.entries || {})) {
            if (!e || e.disable || typeof e.content !== 'string' || !looksLikeCard(e.content) || (world === card.world && String(uid) === String(card.uid))) continue;
            const r = sectionRanges(e.content).find(x => x.kind === kind && !x.inline);
            if (!r) continue;
            const who = String(e.comment || (e.key || [])[0] || `Entry ${uid}`);
            const text = e.content.split(/\r?\n/).slice(r.start + 1, r.end).filter(l => l.trim()).map(l => `${who}: ${l.trim()}`).join('\n');
            if (!text || size + text.length > maxChars) continue;
            out.push(text);
            size += text.length;
        }
    }
    return out;
}

/** (0.16.0) Lines of the other character cards that name this character, for the fill step. */
async function otherCardLines(worlds, card, max = 80) {
    const c = ctx();
    const out = [];
    for (const world of worlds) {
        let data;
        try {
            data = await c.loadWorldInfo(world);
        } catch {
            continue;
        }
        for (const [uid, e] of Object.entries(data?.entries || {})) {
            if (!e || typeof e.content !== 'string' || !looksLikeCard(e.content) || (world === card.world && String(uid) === String(card.uid))) continue;
            const who = String(e.comment || (e.key || [])[0] || `Entry ${uid}`);
            for (const l of e.content.split(/\r?\n/)) if (l.trim() && mentionsAny(l, card.names)) out.push(`${who}: ${l.trim()}`);
        }
    }
    return out.slice(0, max);
}

/**
 * (0.16.0) The fill step: the sections in kinds, written in waves (the facts first, then the rest side by side,
 * each reading what came before), as changes marked made up where the story is silent.
 * @returns {Promise<{ops: object[], dropped: object[], raws: [string, string][], failedParts: number}>}
 */
async function runFill(job, base, { card, kinds, s, signal, calls, progress, personaNames }) {
    const c = ctx();
    const worlds = card.worlds || [card.world];
    const [world, otherCards] = await Promise.all([worldText(worlds, 12000), otherCardLines(worlds, card)]); // (0.17.0) about 3k tokens of world
    const lines = spokenLines(c.chat, card.names, 60, { numbers: true });
    // (0.17.2) The request for their looks reads the story's own narration of them, and how the other leads look.
    const wantsLooks = kinds.includes('appearance') || kinds.includes('body');
    const scenes = wantsLooks ? (calls.run?.shared?.scenes || sceneText(c.chat, card.names, { from: 0, userName: c.name1, maxChars: 24000 }).text) : '';
    const looks = wantsLooks ? await otherCardSections(worlds, card, 'appearance', 6000) : [];
    let placed = base.filter(o => !o.invalid);
    const ops = [];
    const dropped = [];
    const raws = [];
    let failedParts = 0;
    let nextId = 100000;
    for (const wave of fillPlan(kinds)) {
        const after = cardAfter(job.content, placed);
        const age = identityAge(after.text);
        const adult = !(age !== null && age < 18);
        const parts = wave.map(p => (adult ? p : p.filter(k => k !== 'body' && k !== 'intimacy'))).filter(p => p.length);
        const isLooks = part => part.includes('appearance') || part.includes('body');
        const fromShared = !!calls.run?.shared?.template;
        const ask = (part, split = true, missing = []) => sendWithRetry(s, fillSystemPrompt(card.title, c.name1, { newCard: !!card.virtual, tier: job.tier.tier, adult, kinds: fromShared ? null : part }), fillUserPrompt({
            name: card.title, card: after.text, kinds: part, others: kinds.filter(k => !part.includes(k)), log: job.log,
            lines: part.includes('speech') || part.includes('personality') ? lines : [], world, otherCards,
            scenes: isLooks(part) ? scenes : '', looks: isLooks(part) ? looks : [], missing, trackers: job.trackers || '', notebook: job.notebook || [],
            days: job.days, storyDate: job.storyDate,
            size: fillBudget(part, kinds, { cardTokens: approxTokens(after.text.length), target: card.virtual ? 4500 : 0, tier: job.tier.tier }),
        }), {
            signal, reasoning: s.updateThinking, model: s.updateModel, step: 'fill', noLengthRetry: split && part.length > 1,
            stepLabel: `fill (${part.map(k => sectionHeading(k).toLowerCase()).join(', ')})`, calls, onProgress: progress('writing the sections the story is silent on'),
        }).then(text => [[part, text]], async (err) => {
            // (0.16.1) A part cut off at the length limit goes out again as one request per section, never whole.
            if (!split || part.length < 2 || !(err instanceof ModelError) || !['length', 'loop'].includes(err.kind) || signal?.aborted) throw err;
            const each = await Promise.allSettled(part.map(k => ask([k], false)));
            const ok = each.filter(g => g.status === 'fulfilled').flatMap(g => g.value);
            if (!ok.length) throw err; // counted once, as the part
            failedParts += each.length - ok.length;
            return ok;
        });
        const got = await Promise.allSettled(parts.map(part => ask(part)));
        if (signal?.aborted) throw got.find(g => g.status === 'rejected')?.reason || new Error('Cancelled.');
        const found = [];
        for (const g of got) {
            if (g.status !== 'fulfilled') {
                failedParts++;
                console.warn(LOG, 'a fill request failed; the other parts are kept', g.reason);
                continue;
            }
            for (const [part, text] of g.value) {
                raws.push([`Fill reply (${part.map(x => sectionHeading(x).toLowerCase()).join(', ')})`, text]);
                let parsedFill = parseFill(text, job.content, { kinds: part, personaNames });
                // (0.17.2) Looks that leave out what the template asks for go back once, with what is missing.
                const missing = isLooks(part) ? part.flatMap(k => looksMissing(k, parsedFill.ops.filter(o => o.fillKind === k).map(o => o.text).join('\n')).map(m => `${sectionHeading(k)}: ${m}`)) : [];
                if (missing.length && !signal?.aborted) {
                    try {
                        const again = (await ask(part, false, missing))[0][1];
                        raws.push([`Fill reply, again for what was missing (${missing.join('; ')})`, again]);
                        const re = parseFill(again, job.content, { kinds: part, personaNames });
                        if (re.ops.length) parsedFill = re;
                    } catch (err) {
                        if (signal?.aborted) throw err;
                        console.warn(LOG, 'asking again for the missing looks failed; keeping the first answer', err);
                    }
                }
                dropped.push(...parsedFill.dropped);
                found.push(...parsedFill.ops);
            }
        }
        for (const o of found) {
            o.id = nextId++;
            if (!o.madeUp && !/^#\d+/.test(o.sourceText)) o.sourceText = expandNotebook(expandSource(o.sourceText, job.log), o.text, job.notebook || []);
            // (0.17.5) A source that names nothing the log has ("L270" for message #270, "trackers") leaves the line made up.
            if (!o.madeUp && !String(o.sourceText || '').trim()) o.madeUp = true;
        }
        ops.push(...found);
        placed = resolveOps(job.content, [...placed, ...found], job.ranges, { dates: job.dates }).filter(o => !o.invalid);
    }
    return { ops, dropped, raws, failedParts };
}

async function runCard(card, kinds, read, s, block, status, signal, counter, relog = false) {
    const c = ctx();
    // (0.15.0) This card's own stop: the window's Stop, or in test mode the first request that hits the cap.
    const ctl = new AbortController();
    if (signal) {
        if (signal.aborted) ctl.abort();
        else signal.addEventListener('abort', () => ctl.abort(), { once: true });
    }
    ctl.signal.onTestStop = (info) => {
        ctl.signal.testStop = info;
        ctl.abort();
    };
    signal = ctl.signal;
    const started = Date.now();
    const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
    // (0.16.0) A new character's card starts from a skeleton built in code (card.virtual); it is saved as a new entry.
    const readText = card.virtual ? card.skeleton : await readEntry(card.world, card.uid);
    if (readText === null) {
        block.html(`${cardHead(card)}<div class="cu-warn">Entry not found.</div>`);
        return;
    }
    // (0.16.0) The sections the card's tier has and the card lacks get an empty heading here; the fill step writes
    // them, and one that gets nothing is left out when the card is saved.
    const tier0 = cardTier(getOriginal(`${card.world}|${card.uid}`) ?? readText, s.cardLimit);
    const created = card.virtual ? [] : missingKinds(readText, tier0.tier);
    const content = created.length ? addSections(readText, created).text : readText;
    card.readText = readText;
    card.created = created;
    const fillKinds = card.virtual ? LEAD_KINDS.slice() : created.slice();
    const ranges = updatableRanges(content, new Set([...kinds, ...fillKinds]));
    if (!ranges.length) {
        block.html(`${cardHead(card)}<div class="cu-muted">This card has none of the ticked sections.</div>`);
        return;
    }
    const edited = card.virtual ? null : await syncBaseline(`${card.world}|${card.uid}`, readText);
    const calls = []; // every request of this run, for the run report (0.14.0)
    const started0 = Date.now();

    // Step 1: read the new part of the story into the character's log.
    const plan = planCard(card, { ...read, stamp: canonStamp(content) });
    const log = plan.log ? structuredClone(plan.log) : { coveredTo: null, lines: [], applied: 0 };
    if (plan.chunks.length) {
        let done = 0;
        const show = () => status.text(`${card.title} (${counter}): reading the story, ${done} of ${plan.chunks.length} part${plan.chunks.length === 1 ? '' : 's'} done… ${elapsed()}`);
        show();
        const tick = setInterval(show, 1000);
        const sys = logSystemPrompt(card.title, c.name1);
        const readPart = async (items, label) => {
            const firstMsg = items.find(x => x.kind === 'message' || x.from >= 0);
            const lastDate = firstMsg && firstMsg.from > 0 ? storyDateFrom(c.chat, firstMsg.from - 1) : '';
            const text = items.map(x => x.text).join('\n\n');
            try {
                const reply = await sendWithRetry(s, sys, logUserPrompt({ name: card.title, names: card.names, text, lastDate }), { signal, reasoning: s.logThinking, step: 'log', stepLabel: label, calls, noLengthRetry: items.length > 1 });
                return checkLogLines(parseLog(reply), items, c.chat);
            } catch (err) {
                // (0.14.0) A part cut off at the length limit is read again in two halves, never sent unchanged.
                if (!(err instanceof ModelError) || !['length', 'loop'].includes(err.kind) || items.length < 2) throw err;
                const half = Math.ceil(items.length / 2);
                const [a, b] = await Promise.all([readPart(items.slice(0, half), `${label}a`), readPart(items.slice(half), `${label}b`)]);
                return [...a, ...b];
            }
        };
        const tasks = plan.chunks.map((chunk, k) => async () => {
            const lines = await readPart(chunk.items, `log ${k + 1}`);
            done++;
            return lines;
        });
        let parts;
        try {
            parts = await runPool(tasks, PARALLEL);
        } catch (err) {
            clearInterval(tick);
            console.error(LOG, err);
            block.html(`${cardHead(card, elapsed())}${errorHtml('Reading the story failed', err, signal)}<div class="cu-muted">Nothing was saved to the log, so the next run starts from the same place.</div>`);
            return;
        }
        clearInterval(tick);
        if (plan.start.rebuild) {
            log.lines = [];
            log.applied = 0;
        }
        for (const lines of parts) log.lines.push(...lines);
    }
    log.coveredTo = plan.end;
    chatStore().logs[plan.key] = log;
    await c.saveMetadata();

    const newLines = relog ? log.lines.slice() : log.lines.slice(log.applied || 0);
    if (!newLines.length) {
        block.html(`${cardHead(card, elapsed())}<div class="cu-muted">Nothing new involving ${esc(card.title)} since the last update.</div>`);
        return;
    }

    // Step 2: the model lists changes to single lines of the numbered card.
    const dates = storyDates(c.chat);
    const personaNames = nameVariants(c.name1 || '');
    const targets = portraitTargets(content, personaNames);
    const targetIdx = new Set([...targets.fields, ...targets.general].map(x => x.index));
    const portraitOn = !!s.portraitDrafts && targetIdx.size > 0;
    // The card before its first update in this chat: an edit that cuts the author's words is a problem. The entry
    // for the player character is written in play, so it doesn't count.
    const originalText = getOriginal(plan.key) ?? content;
    // (0.13.0) A stored original that already carries an update stamp is not the author's card (a card put back by
    // hand used to become the original), so which lines are the author's isn't known: every line counts as carried over.
    const authorKnown = !card.virtual && !canonStamp(originalText);
    const original = authorKnown ? originalLineSet(getOriginal(plan.key) ?? readText) : new Set();
    const contentLines = content.split(/\r?\n/);
    for (const i of personaEntryLines(content, personaNames)) original.delete(contentLines[i].trim());
    const tier = cardTier(originalText, s.cardLimit);
    const job = {
        card, content, ranges, dates,
        days: storyDaysNote(dates),
        numbered: numberCard(content),
        sections: sectionSpans(content, ranges),
        log: normalizeLogLines(newLines, dates),
        trackers: trackerLines(c.chat, card.names),
        notebook: notebookLines(c.chat, card.names),
        storyDate: storyDateFrom(c.chat),
        tokens: approxTokens(content.length),
        limit: tier.limit,
        tier, original, authorKnown, calls, started: started0, created, fillKinds, isNew: !!card.virtual,
    };
    // (0.18.0) The run's shared context, first in every request from here on (see sendWithRetry).
    const scenesEarly = portraitOn || fillKinds.includes('appearance') || fillKinds.includes('body')
        ? sceneText(c.chat, card.names, { from: Number.isInteger(plan.scenesFrom) && !fillKinds.length ? plan.scenesFrom : 0, userName: c.name1, maxChars: SCENE_CHARS }) : null;
    calls.run = { ...(calls.run || {}), shared: sharedContext(card.title, job, { scenes: scenesEarly?.text || '', template: fillKinds.length ? fillTemplate(job.tier.tier) : '' }) };
    // Where he stands, or a term he set, in his words: every one must end up in the Knows list of his entry.
    job.stances = stanceLines(job.log);
    // (0.18.1) The story days the chat still has messages for. On an update, a stance (or a change) that rests only
    // on a summary line from a day the chat no longer holds can't be sourced: it isn't asked for, and such a change
    // is dropped before the check instead of going through the fix rounds.
    job.msgDays = chatDays(c.chat);
    {
        const logDay = logLineDays(job.log);
        const at = new Map(job.log.map((l, k) => [l, k]));
        job.stancesDue = card.virtual ? job.stances : job.stances.filter(st => logLineQuotable(st, logDay[at.get(st)], job.msgDays));
    }
    // The whole log kept for this card, for telling whether a later scene calls back to a history beat.
    job.logAll = log.lines.slice();
    const progress = what => ({ contentChars, reasoningChars }) => status.text(`${card.title} (${counter}): ${what}… ${elapsed()} · thinking ${reasoningChars.toLocaleString()} chars · writing ${contentChars.toLocaleString()} chars`);
    // (0.15.0) The update goes out as up to three smaller calls side by side, each with only the lines it may
    // change: the entry for the player character, the other relationship entries, and the rest of the card. Lines
    // another step writes (how they are with the player character) are left out of the card it sees.
    const relRange = sectionRanges(content).find(r => r.kind === 'relationships');
    const personaIdx = personaEntryLines(content, personaNames);
    const owned = portraitOn ? targetIdx : new Set();
    const groupOf = (i) => {
        // An entry's heading goes with its entry's lines (0.15.2): the persona's heading is not the other call's.
        let j = i;
        if (headingInfo(contentLines[i])) for (j = i + 1; j < contentLines.length && !contentLines[j].trim(); j++);
        if (personaIdx.has(i) || personaIdx.has(j)) return 'persona';
        if (relRange && i > relRange.start && i < relRange.end) return 'others';
        return 'rest';
    };
    const groups = { persona: new Set(), others: new Set(), rest: new Set() };
    const u = c.name1 || 'the player character';
    const entryNames = [];
    if (relRange) for (let i = relRange.start + 1; i < relRange.end; i++) { const h = headingInfo(contentLines[i]); if (h && String(h.core).trim()) entryNames.push(String(h.core).trim()); }
    // (0.15.5) Outside RELATIONSHIPS, a line that names someone with an entry is left out of the update: new events
    // with them go in their entry, and whether the line still holds is the stale-line step's test. HISTORY stays.
    const nameRes = [...new Set(entryNames.map(n => n.split(/[\s(,]+/)[0]).filter(f => f && f.length >= 2))]
        .map(f => new RegExp(`(^|[^\\p{L}])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu'));
    const historyAt = new Set();
    for (const r of ranges) if (r.kind === 'history') for (let i = r.start; i < r.end; i++) historyAt.add(i);
    const namesEntry = (i) => !historyAt.has(i) && !headingInfo(contentLines[i]) && nameRes.some(re => re.test(contentLines[i]));
    for (const r of ranges) for (let i = r.start + 1; i < r.end; i++) {
        if (!contentLines[i].trim() || owned.has(i)) continue;
        const g = groupOf(i);
        if (g === 'rest' && namesEntry(i)) continue;
        groups[g].add(i);
    }
    // (0.15.12) The Shared history list of the entry for the player character goes to a call of its own: the
    // heading and the lines indented under it.
    groups.history = new Set();
    const indentOf = (l) => (String(l).match(/^\s*/) || [''])[0].length;
    const shAt = [...groups.persona].sort((a, b) => a - b).find(i => /^\s*(?:[-*•]\s*)?Shared history\b/i.test(contentLines[i]));
    if (shAt !== undefined) {
        const base = indentOf(contentLines[shAt]);
        for (let i = shAt; i < contentLines.length; i++) {
            if (i > shAt && contentLines[i].trim() && indentOf(contentLines[i]) <= base) break;
            if (groups.persona.has(i)) { groups.persona.delete(i); groups.history.add(i); }
        }
    }
    const scopeText = {
        persona: `THIS CALL COVERS the entry for ${u}, except its Shared history list. Other calls update the rest of the card at the same time: put a fact here only if it belongs in this entry.${groups.history.size ? ` Its Shared history list (one line per scene between them) is updated by another call at the same time: here, only what this character learned about ${u}, and his stances and terms in his words.` : ''}${portraitOn ? ` The card shows only the lines this call changes. The entry's Now, Wants, Hides and Speech lines are rewritten by another step, so they are not shown; the gaps in the line numbers are those lines.` : ''}`,
        history: `THIS CALL COVERS the Shared history list of the entry for ${u} only: one line per scene between them. The rest of that entry, its Knows list included (what this character learned about ${u}, and his stances in his words), is updated by another call at the same time: a stance or a fact about him goes there, not here.`,
        others: `THIS CALL COVERS the RELATIONSHIPS entries shown, by name, and nothing else. The entry for ${u} is updated by another call at the same time: scenes with ${u} and what she learned about him go there, not here. Here, put only what concerns the people of these entries.`,
        rest: `THIS CALL COVERS the sections shown (everything outside RELATIONSHIPS). Other calls update the relationship entries at the same time. These people have an entry there: ${[...new Set([...entryNames])].join(', ')}. An event with one of them goes in their entry, not in HISTORY, so leave it to the other calls; put a fact here only if it belongs in one of these sections. Lines that name these people are not shown (the gaps in the line numbers): another step tests them against the new facts.`,
    };
    // Only one call lists what ended (WHAT IS TRUE NOW): the one for the sections where a home or an arrangement lives.
    const nowFrom = ['rest', 'others', 'persona', 'history'].find(n => groups[n].size);
    const asks = Object.entries(groups).filter(([, set]) => set.size).map(([name, set]) => ({ name, set }));
    // (0.15.2) Each call is told only its own sections: the persona's entry, the other entries by name, or the
    // sections outside RELATIONSHIPS.
    const span = (set) => {
        const ix = [...set].sort((a, b) => a - b);
        return ix.length ? `lines ${ix[0] + 1}-${ix[ix.length - 1] + 1}` : '';
    };
    const otherNames = [...groups.others].filter(i => headingInfo(contentLines[i])).map(i => String(headingInfo(contentLines[i]).core).trim()).filter(Boolean);
    const sectionsFor = {
        persona: [`the entry for ${c.name1 || 'the player character'}${groups.history.size ? ', without its Shared history' : ''} (${span(groups.persona)})`],
        history: [`the Shared history list of the entry for ${c.name1 || 'the player character'} (${span(groups.history)})`],
        others: [`the RELATIONSHIPS entries ${otherNames.join(', ') || 'shown'} (${span(groups.others)})`],
        rest: job.sections.filter(t => !/^RELATIONSHIPS\b/i.test(t)),
    };
    status.text(`${card.title} (${counter}): updating the card from ${job.log.length} log lines, ${asks.length} part${asks.length === 1 ? '' : 's'} at once…`);
    // (0.18.1) Log days the chat has no messages for: their lines are summaries with nothing to quote, so on an update
    // no change can rest on them. The calls are told which days, so they don't write changes that are dropped.
    const unquotableNote = card.virtual ? '' : unquotableDaysNote(job.log, job.msgDays);
    let replies;
    try {
        replies = await Promise.all(asks.map(a => sendWithRetry(s, systemPrompt(c.name1, { portrait: portraitOn, now: a.name === nowFrom }), userPrompt({
            card: numberSome(content, a.set), title: card.title, sections: asks.length > 1 ? sectionsFor[a.name] : job.sections, log: job.log,
            trackers: job.trackers, storyDate: job.storyDate, days: job.days, notebook: a.name === 'persona' || asks.length === 1 ? job.notebook : [],
            scope: [asks.length > 1 ? scopeText[a.name] : '', unquotableNote].filter(Boolean).join('\n\n'), now: a.name === nowFrom,
        }), {
            signal,
            reasoning: s.updateThinking,
            model: s.updateModel,
            step: 'update', stepLabel: `update (${a.name === 'persona' ? `entry for ${u}` : a.name === 'history' ? `${u}'s Shared history` : a.name === 'others' ? 'other entries' : 'rest of the card'})`, calls,
            onProgress: progress('updating the card'),
        })));
    } catch (err) {
        console.error(LOG, err);
        block.html(`${cardHead(card, elapsed())}${errorHtml('Updating the card failed', err, signal)}<div class="cu-muted">The log is saved, so the next run goes straight to this step.</div>${logDetails(newLines)}`);
        return;
    }
    const reply = replies.join('\n\n');
    const parsed = parseOps(reply);
    parsed.storyDate = parsed.storyDate || '';
    parsed.now = [...new Set(parsed.now)].slice(0, 15);
    parsed.none = parsed.none || replies.every(r => /<none\s*\/?>/i.test(r) && !/<change\b/i.test(r));
    for (const o of parsed.ops) o.sourceText = expandNotebook(expandSource(o.sourceText, job.log), o.text, job.notebook);
    // What a change's <source> may quote: the log, the notebook, the tracker rows and the update's own "true now" lines.
    // (0.13.0) The card's lines, for a removal that names the line that already says it; where the run started
    // reading, for finding quotes in the newest messages first.
    job.src = { newCard: !!card.virtual, notebook: job.notebook, log: job.log, extra: [...job.notebook, ...String(job.trackers || '').split('\n').filter(Boolean), ...parsed.now], chat: c.chat, lines: contentLines, from: Number.isInteger(plan.scenesFrom) ? plan.scenesFrom : 0, years: storyYears(job.log, job.days || '', job.storyDate || '', parsed.storyDate || '', job.notebook, String(job.trackers || '')) };
    let ops = resolveOps(content, parsed.ops.map((o, k) => ({ ...o, id: k + 1, source: 'update' })), ranges, { dates });
    const raws = asks.map((a, k) => [`Update reply (${a.name === 'persona' ? `entry for ${u}` : a.name === 'history' ? `${u}'s Shared history` : a.name === 'others' ? 'other entries' : 'rest of the card'})`, replies[k]]);

    // (0.16.0) Step 2d, side by side with 2b and 2c: the fill step writes what a new card, or a section the card
    // lacked, still needs, from the story first and made up where it is silent. It reads the update's lines.
    const fillAsk = fillKinds.length ? runFill(job, ops, { card, kinds: fillKinds, s, signal, calls, progress, personaNames }).then(r => ({ r }), e => ({ e })) : null;
    if (fillAsk) status.text(`${card.title} (${counter}): writing the sections the story is silent on…`);

    // Steps 2b and 2c go out side by side (0.14.0): both work from the update's changes.
    const settle = p => p.then(r => ({ r }), e => ({ e }));
    // When something ended or changed, the lines that name it are answered one by one; with none, no request.
    const toTest = s.sweepDrafts ? linesToTest(content, { now: parsed.now, ops: ops.filter(o => !o.invalid), skip: portraitOn ? targetIdx : null }) : [];
    const doSweep = toTest.length > 0;
    // (0.15.10) In parts of at most eight lines, side by side: one request per part stays short.
    const SWEEP_PART = 8;
    const sweepParts = [];
    for (let k = 0; k < toTest.length; k += SWEEP_PART) sweepParts.push(toTest.slice(k, k + SWEEP_PART));
    const sweepAsk = doSweep ? settle(allParts(sweepParts.map((part, k) => sendWithRetry(s, sweepSystemPrompt(c.name1, { portrait: portraitOn }), sweepUserPrompt({
        card: job.numbered, title: card.title, sections: job.sections, now: parsed.now, log: job.log,
        trackers: job.trackers, storyDate: job.storyDate, ops: ops.filter(o => !o.invalid),
        tokens: job.tokens, limit: job.limit, days: job.days, notebook: job.notebook, toTest: part,
    }), { signal, reasoning: s.updateThinking, model: s.updateModel, step: 'sweep', stepLabel: sweepParts.length > 1 ? `sweep (part ${k + 1} of ${sweepParts.length})` : 'sweep', calls, onProgress: progress('looking for lines that are no longer true') })), signal)) : null;
    const scenes = portraitOn ? scenesEarly : null;
    // (0.17.0) The entry's field lines in one request, the other lines naming him in groups of four, side by side:
    // the scenes go out once per group, not once per line. A group cut off at the length limit goes out again as
    // one request per line (the 0.15.13 way).
    const lineOf = t => [...t.fields, ...t.general].map(x => x.index + 1);
    const portraitGroups = [];
    if (portraitOn) {
        if (targets.fields.length) portraitGroups.push({ fields: targets.fields, general: [] });
        for (let k = 0; k < targets.general.length; k += 4) portraitGroups.push({ fields: [], general: targets.general.slice(k, k + 4) });
    }
    const allLines = portraitGroups.flatMap(lineOf);
    const askPortrait = (t, split = true) => {
        const mine = lineOf(t);
        return sendWithRetry(s, portraitSystemPrompt(c.name1), portraitUserPrompt({
            card: job.numbered, title: card.title, entry: targets.entry, targets: { ...targets, ...t }, scenes: scenes.text, cut: scenes.cut, log: job.log,
            ops: ops.filter(o => !o.invalid && (o.type === 'add' || !targetIdx.has(o.index))), storyDate: job.storyDate, days: job.days, notebook: job.notebook,
            others: allLines.filter(n => !mine.includes(n)),
        }), { signal, reasoning: s.updateThinking, model: s.updateModel, step: 'portrait', noLengthRetry: split && mine.length > 1, stepLabel: `portrait (line${mine.length > 1 ? 's' : ''} ${mine.join(', ')})`, calls, onProgress: progress(`rewriting how ${card.title} is with ${c.name1 || 'the player'}`) })
            .catch(async (err) => {
                if (!split || mine.length < 2 || !(err instanceof ModelError) || !['length', 'loop'].includes(err.kind) || signal?.aborted) throw err;
                const one = [...t.fields.map(f => ({ fields: [f], general: [] })), ...t.general.map(g => ({ fields: [], general: [g] }))];
                return (await allParts(one.map(x => askPortrait(x, false)), signal));
            });
    };
    const portraitAsk = portraitOn ? settle(allParts(portraitGroups.map(t => askPortrait(t)), signal)) : null;
    if (doSweep || portraitOn) status.text(`${card.title} (${counter}): looking for lines no longer true${portraitOn ? ` and rewriting how ${card.title} is with ${c.name1 || 'the player'}` : ''}…`);

    // Step 2b: every line of the card against what is true now; a change for each line that no longer is.
    let sweep = { ran: false };
    if (doSweep) {
        try {
            const got = await sweepAsk;
            if (got.e) throw got.e;
            const sweepReply = got.r;
            raws.push(['Reply for lines no longer true', sweepReply]);
            const found = parseOps(sweepReply);
            for (const o of found.ops) o.sourceText = expandSource(o.sourceText, job.log);
            const first = ops.length;
            ops = resolveOps(content, [...ops, ...found.ops.map((o, k) => ({ ...o, id: first + k + 1, source: 'sweep' }))], ranges, { dates });
            // (0.15.0) Holds name log lines by number; "unsure" leaves the line as it is, listed for the player.
            const holds = parseHolds(sweepReply);
            job.unsure = new Set();
            job.untouched = new Set();
            for (const [n, q] of holds) {
                if (/^\s*unsure\s*$/i.test(q)) job.unsure.add(n - 1);
                else if (/^\s*untouched\s*$/i.test(q)) job.untouched.add(n - 1);
                else holds.set(n, expandSource(q, job.log));
            }
            sweep = { ran: true, changes: found.ops.length, toTest, holds };
            job.toTest = toTest;
            job.sweepHolds = sweep.holds;
            job.changeDay = changeDayOf({ now: parsed.now, ops: ops.filter(o => !o.invalid), log: job.log });
        } catch (err) {
            if (signal?.aborted) {
                block.html(`${cardHead(card, elapsed())}${errorHtml('', null, signal)}`);
                return;
            }
            console.error(LOG, err);
            sweep = { ran: true, failed: err?.message || String(err) };
        }
    }

    // Step 2c: the lines that say how they are with the player character, rewritten whole from the scenes themselves.
    let portrait = { ran: false };
    let yielded = [];
    if (portraitOn) {
        try {
            const got = await portraitAsk;
            if (got.e) throw got.e;
            const portraitReply = got.r;
            raws.push(['Reply for how they are with the player character', portraitReply]);
            let found = parseOps(portraitReply).ops.filter(o => targetIdx.has(o.line - 1) && o.type !== 'add');
            // Rewrites that break a code check (no source, one day only, a date in Now…) go back to this step once,
            // since the fix step works from the log and the rewrite works from the scenes.
            const placedP = resolveOps(content, found.map((o, k) => ({ ...o, id: 10000 + k, source: 'portrait' })), ranges, { dates });
            const retoldP = retellings([...ops, ...placedP], [...(card.names || []), ...personaNames]);
            const flaggedP = placedP.map(o => ({ o, w: opWarnings(o, { personaNames, dates, original, src: job.src, retold: retoldP }) })).filter(x => !x.o.invalid && x.w.problems.length);
            if (flaggedP.length) {
                status.text(`${card.title} (${counter}): fixing ${flaggedP.length} rewritten line${flaggedP.length === 1 ? '' : 's'}…`);
                let again = '';
                try {
                    // (0.17.0) The flagged lines in groups like the first pass (the fields together, the rest by four),
                    // not one request each: the scenes go out once per group.
                    const keptLines = placedP.filter(o => !o.invalid && !flaggedP.some(x => x.o === o)).map(o => o.line);
                    const fieldIdx = new Set(targets.fields.map(f => f.index));
                    const fixGroups = [flaggedP.filter(x => fieldIdx.has(x.o.line - 1))];
                    const rest = flaggedP.filter(x => !fieldIdx.has(x.o.line - 1));
                    for (let k = 0; k < rest.length; k += 4) fixGroups.push(rest.slice(k, k + 4));
                    again = await allParts(fixGroups.filter(g => g.length).map(g => {
                        const at = new Set(g.map(x => x.o.line - 1));
                        return sendWithRetry(s, portraitSystemPrompt(c.name1), portraitUserPrompt({
                            card: job.numbered, title: card.title, entry: targets.entry, targets: { ...targets, fields: targets.fields.filter(f => at.has(f.index)), general: targets.general.filter(x => at.has(x.index)) }, scenes: scenes.text, cut: scenes.cut, log: job.log,
                            ops: ops.filter(o => !o.invalid && (o.type === 'add' || !targetIdx.has(o.index))), storyDate: job.storyDate, days: job.days, notebook: job.notebook,
                            problems: g.map(x => ({ line: x.o.line, text: x.o.result.join(' '), problems: x.w.problems })),
                            kept: [...keptLines, ...flaggedP.filter(y => !g.includes(y)).map(y => y.o.line)].sort((a, b) => a - b),
                        }), { signal, reasoning: s.updateThinking, model: s.updateModel, step: 'portrait', stepLabel: `portrait fix (line${g.length > 1 ? 's' : ''} ${g.map(x => x.o.line).join(', ')})`, calls, onProgress: progress('fixing the rewritten lines') });
                    }), signal);
                } catch (err) {
                    if (signal?.aborted) throw err;
                    console.warn(LOG, 'fixing the rewritten lines failed; keeping the first rewrite', err);
                }
                raws.push(['Reply fixing the rewritten lines', again || '(failed; the first rewrite is kept, flagged)']);
                const redo = new Map(parseOps(again).ops.filter(o => targetIdx.has(o.line - 1) && o.type !== 'add').map(o => [o.line, o]));
                const flaggedLines = new Set(flaggedP.map(x => x.o.line));
                found = [...found.filter(o => !flaggedLines.has(o.line) || !redo.has(o.line)), ...[...redo.values()].filter(o => flaggedLines.has(o.line))];
            }
            // The other steps' changes to these lines give way to the rewrite.
            yielded = ops.filter(o => !o.invalid && o.type !== 'add' && targetIdx.has(o.index))
                .map(o => ({ ...o, dropped: 'Gave way to the rewrite of how they are with the player character.' }));
            const first = Math.max(0, ...ops.map(o => o.id));
            ops = resolveOps(content, [
                ...ops.filter(o => o.invalid || o.type === 'add' || !targetIdx.has(o.index)),
                ...found.map((o, k) => ({ ...o, id: first + k + 1, source: 'portrait' })),
            ], ranges, { dates });
            portrait = { ran: true, changes: found.length, scenes: scenes.count, cut: scenes.cut };
            job.portraitLines = targetIdx;
        } catch (err) {
            if (signal?.aborted) {
                block.html(`${cardHead(card, elapsed())}${errorHtml('', null, signal)}`);
                return;
            }
            console.error(LOG, err);
            portrait = { ran: true, failed: err?.message || String(err) };
        }
    }

    // Step 2d, merged: the fill step's lines go after the update's, in the order it wrote them.
    let fill = { ran: false };
    const fillDropped = [];
    if (fillAsk) {
        const got = await fillAsk;
        if (got.e) {
            if (signal?.aborted) {
                block.html(`${cardHead(card, elapsed())}${errorHtml('', null, signal)}`);
                return;
            }
            console.error(LOG, got.e);
            fill = { ran: true, failed: got.e?.message || String(got.e) };
        } else {
            raws.push(...got.r.raws);
            const first = Math.max(0, ...ops.map(o => o.id)) + 1;
            ops = resolveOps(content, [...ops, ...got.r.ops.map((o, k) => ({ ...o, id: first + k }))], ranges, { dates });
            fillDropped.push(...got.r.dropped);
            fill = { ran: true, lines: got.r.ops.length, madeUp: got.r.ops.filter(o => o.madeUp).length, failedParts: got.r.failedParts };
        }
    }

    // Day labels already on the card that are broken or disagree with the chat headers.
    const changed = new Set(ops.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
    const labelFixes = dayLabelOps(content, dates, editableRanges(content)).filter(o => !changed.has(o.line - 1));
    if (labelFixes.length) {
        const first = Math.max(0, ...ops.map(o => o.id));
        ops = resolveOps(content, [...ops, ...labelFixes.map((o, k) => ({ ...o, id: first + k + 1 }))], ranges, { dates });
    }

    // Step 3: check the changes against the log and the card, fix what the check finds, check the fixes.
    let result;
    try {
        result = await checkAndFix(job, ops, { s, status, counter, signal, elapsed, progress });
    } catch (err) {
        block.html(`${cardHead(card, elapsed())}${errorHtml('Checking failed', err, signal)}`);
        return;
    }
    result.raws.unshift(...raws);
    result.sweep = sweep;
    result.portrait = portrait;
    result.fill = fill;
    result.dropped.push(...yielded, ...fillDropped);

    // Steps 4 and 5 go out side by side (0.14.0): the final read, and when a size warning fires, the cuts. Both read
    // the card with the changes that come ticked; a cut of a line the final read changes is left out.
    const ignoreC = [...(card.names || []), ...personaNames];
    const retoldNow = retellings(result.ops, ignoreC);
    // Only the changes that come ticked: a change the check flagged shouldn't bend other lines to agree with it.
    const likely = result.ops.filter(o => !o.invalid && !o.found?.length && !opWarnings(o, { personaNames, dates, original: job.original, src: job.src, retold: retoldNow }).untick);
    const aft = cardAfter(content, likely);
    const share = Number(s.entryShare) || 0;
    const size = sizeWarnings(aft.text, { tier: tier.tier, limit: tier.limit, personaNames, share });
    let sizeNow = size.tokens;
    let entryNow = size.entryTokens;
    const overCard = () => tier.limit && sizeNow > tier.limit;
    const overEntry = () => size.entryCap && entryNow > size.entryCap;
    const cands = overCard() || overEntry() ? sizeCandidates(aft, { original: job.original, logAll: job.logAll, ignoreNames: ignoreC, dates }) : [];
    const doCoherence = s.coherenceDrafts && result.ops.some(o => !o.invalid && o.kind !== 'canon');
    const settle2 = p => p.then(r => ({ r }), e => ({ e }));
    const coherenceAsk = doCoherence ? settle2(sendWithRetry(s, coherenceSystemPrompt(c.name1), coherenceUserPrompt({
        card: numberAfter(aft, likely), title: card.title, storyDate: job.storyDate, days: job.days,
    }), { signal, reasoning: LOWER[s.updateThinking] || 'low', model: s.updateModel, step: 'coherence', calls, onProgress: progress('reading the whole card as it will be') })) : null; // (0.17.6) the final read thinks one level lower on every card: at the setting it ran out of room and was sent again
    const cutAsk = cands.length ? settle2(sendWithRetry(s, cutSystemPrompt(c.name1), cutUserPrompt({
        card: numberAfter(aft, likely), title: card.title, candidates: cands, tokens: size.tokens, limit: tier.limit, entryTokens: size.entryTokens, entryCap: size.entryCap,
    }), { signal, reasoning: s.updateThinking, model: s.updateModel, step: 'cut', calls, onProgress: progress('choosing what to cut for size') })) : null;
    if (doCoherence || cutAsk) status.text(`${card.title} (${counter}): reading the whole card as it will be${cutAsk ? ', and choosing what to cut for size' : ''}…`);

    result.coherence = { ran: false };
    if (doCoherence) {
        const got = await coherenceAsk;
        if (got.e) {
            if (signal?.aborted) {
                block.html(`${cardHead(card, elapsed())}${errorHtml('', null, signal)}`);
                return;
            }
            console.error(LOG, got.e);
            result.coherence = { ran: true, failed: got.e?.message || String(got.e) };
        } else {
            result.raws.push(['Reply for the final read of the card', got.r]);
            const fx = applyCoherence(content, result.ops, aft.origin, parseOps(got.r).ops, ranges, { dates });
            result.ops = fx.ops;
            result.dropped.push(...fx.dropped);
            result.coherence = { ran: true, revised: fx.revised, added: fx.added };
        }
    }
    // Step 5 (0.12.3): cut lines nothing needs: history beats no line of the card and no later scene refers to, and
    // lines another line already holds. Code picks the candidates, the model chooses and quotes what keeps each fact,
    // and code checks each cut. Cuts that hold up come ticked, until it is under.
    result.cuts = { ran: false };
    if (overCard() || overEntry()) {
        if (!cutAsk) result.cuts = { ran: true, candidates: 0, cut: 0, before: size.tokens, after: sizeNow };
        else {
            const got = await cutAsk;
            if (got.e) {
                if (signal?.aborted) {
                    block.html(`${cardHead(card, elapsed())}${errorHtml('', null, signal)}`);
                    return;
                }
                console.error(LOG, got.e);
                result.cuts = { ran: true, failed: got.e?.message || String(got.e) };
            } else {
                result.raws.push(['Reply for cuts for size', got.r]);
                const ok = verifyCuts(parseCuts(got.r), cands, aft.text, ignoreC);
                const entryIdx = personaEntryLines(aft.text, personaNames);
                const busy = new Set(result.ops.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
                const take = [];
                for (const cut of ok) {
                    if (!overCard() && !overEntry()) break;
                    if (busy.has(cut.orig)) continue;
                    // Only cut for the entry while the entry is what is over, unless the whole card is.
                    if (!overCard() && !entryIdx.has(cut.index)) continue;
                    const t = approxTokens(String(aft.text.split('\n')[cut.index] || '').length + 1);
                    sizeNow -= t;
                    if (entryIdx.has(cut.index)) entryNow -= t;
                    take.push(cut);
                }
                if (take.length) {
                    let next = Math.max(0, ...result.ops.map(o => (Number.isInteger(o.id) ? o.id : 0))) + 1;
                    const cutOps = resolveOps(content, take.map(cut => ({
                        id: next++, type: 'remove', line: cut.orig + 1, find: null, text: '', source: 'size', keptLine: cut.kept,
                        reason: cut.kind === 'repeat' ? 'Over the size warning: another line already holds this.' : 'Over the size warning: nothing on the card or later in the story refers to this beat.',
                    })), ranges, { dates });
                    result.ops.push(...cutOps.filter(o => !o.invalid));
                }
                result.cuts = { ran: true, candidates: cands.length, cut: take.length, before: size.tokens, after: sizeNow };
            }
        }
    }
    // Step 6 (0.13.0): nothing that fails a check is saved, whichever step wrote it.
    finalGate(job, result);
    renderOpsReview(job, result, parsed, block, { took: elapsed, logInfo: { key: plan.key, appliedTo: log.lines.length, newLines }, edited });
}

/**
 * Every code check on a set of changes (0.13.0): each change's own problems, and the whole-card checks on the card
 * the changes make. A whole-card problem on a line a change wrote is that change's problem (unless the change only
 * carried it over from a line of the original card); a problem on a line already on the card is returned, with the
 * lines of the original card apart: those are listed, never rewritten.
 * @returns {{carried: object[], listed: object[]}}
 */
function codeCheck(job, ops) {
    const personaNames = nameVariants(ctx().name1 || '');
    const ignore = [...(job.card.names || []), ...personaNames];
    const live = ops.filter(o => !o.invalid && !o.dropped);
    const aft = cardAfter(job.content, live);
    const contentLines = job.content.split(/\r?\n/);
    const labels = lineLabels(job.content);
    if (!job.lintBefore) {
        job.lintBefore = new Map();
        for (const e of cardLint(job.content, { dates: job.dates })) {
            if (!job.lintBefore.has(e.index)) job.lintBefore.set(e.index, new Set());
            job.lintBefore.get(e.index).add(e.kind);
        }
    }
    const byId = new Map(live.map(o => [o.id, o]));
    const onOps = new Map();
    const carried = [];
    const listed = [];
    for (const e of cardLint(aft.text, { dates: job.dates })) {
        const o = aft.origin[e.index];
        const oo = e.other !== undefined ? aft.origin[e.other] : null;
        const opId = o && 'op' in o && o.op != null ? o.op : (oo && 'op' in oo && oo.op != null && (e.kind === 'repeat' || e.kind === 'order') ? oo.op : null);
        if (opId != null) {
            const op = byId.get(opId);
            // An edit of a line from the original card keeps the author's words: what that line already broke isn't the change's.
            const inherited = op && op.type === 'edit' && job.original && job.original.has(String(op.oldLine ?? '').trim()) && job.lintBefore.get(op.index)?.has(e.kind);
            if (inherited) continue;
            if (!onOps.has(opId)) onOps.set(opId, []);
            if (!onOps.get(opId).includes(e.problem)) onOps.get(opId).push(e.problem);
            continue;
        }
        if (!o || !('orig' in o)) continue;
        const line = contentLines[o.orig];
        const list = splitByAuthor([{ index: 0 }], [line], job.original).listed.length ? listed : carried;
        const same = list.find(x => x.index === o.orig);
        if (same) {
            same.problem += ` ${e.problem}`;
            same.kinds.push(e.kind);
        } else list.push({ line: o.orig + 1, index: o.orig, label: labels[o.orig], text: line.trim(), problem: e.problem, kind: e.kind, kinds: [e.kind] });
    }
    const retold = retellings(live, ignore);
    for (const op of live) {
        if (op.source === 'dates' || op.kind === 'canon') {
            delete op.codeProblems;
            continue;
        }
        // (0.14.0) A change to a Shared history line that broke a rule keeps every part the rule didn't flag.
        if (op.type === 'edit' && op.source !== 'lint' && op.list === 'shared history' && job.lintBefore.has(op.index)) {
            const k = [...job.lintBefore.get(op.index)].filter(x => ['count', 'verdict', 'once', 'standin', 'clock', 'relative'].includes(x));
            if (k.length) op.lintKinds = k;
        }
        const w = opWarnings(op, { personaNames, dates: job.dates, original: job.original, src: job.src, retold });
        let all = [...w.problems, ...(onOps.get(op.id) || []).filter(t => !w.problems.includes(t))];
        // (0.17.6) On a made-up line, a soft problem (long, retells an event, says the same as a line, one occasion,
        // speech not quoted) is shown in the review and goes nowhere: the fix step drops made-up lines more than it
        // mends them. Hard ones (stand-in words, quotes, clock times, the template's rules) still go to the fix step.
        if (op.madeUp) {
            op.softWarnings = all.filter(t => SOFT_RE.test(t));
            all = all.filter(t => !SOFT_RE.test(t));
        }
        if (all.length) op.codeProblems = all;
        else delete op.codeProblems;
    }
    return { carried, listed };
}

const SOFT_RE = /^(?:Retells the|The new line is \d+ words long|Says the same thing as line|Built from one occasion|Records what was said without their words|Gives what was said in other words|From one day only)/;

/** Whether a change still fails a check: one the code finds, or one the check step found and no fix answered. */
function failing(op) {
    return !op.invalid && !op.dropped && op.source !== 'dates' && op.kind !== 'canon' && ((op.found || []).length > 0 || (op.codeProblems || []).length > 0);
}

/**
 * The gate (0.13.0): what still fails after the fix rounds is not saved. A change that fails is dropped, so its line
 * stays as it was (a stance he stated stays in the review, blocked); a line already on the card that still breaks a
 * rule, or still rests on what ended, gets a removal that can't be unticked (a line out of date order is moved instead).
 * @returns {{ops: object[], dropped: object[], removed: object[], blocked: object[]}}
 */
function gate(job, ops, { before = [], stale = [], why = 'two fix rounds' } = {}) {
    let list = ops;
    codeCheck(job, list);
    const dropped = [];
    const blocked = [];
    // Problems that come from other changes (one event told in too many places, two lines alike, date order) can
    // go away when those changes go: drop what fails on its own first, then look again.
    const relational = t => /^(?:Retells the|Says the Day|Says the same thing as line|Out of date order)/.test(t);
    const ownFail = op => failing(op) && ((op.found || []).length > 0 || (op.codeProblems || []).some(t => !relational(t)));
    for (const pass of [1, 2]) {
        if (pass === 2) codeCheck(job, list.filter(o => !o.dropped));
        for (const op of list) {
            if (op.dropped || blocked.includes(op) || !failing(op) || (pass === 1 && !ownFail(op))) continue;
            dropOrBlock(op);
        }
    }
    function dropOrBlock(op) {
        const reasons = [...(op.codeProblems || []), ...(op.found || []).map(f => `${FOUND_TEXT[f.kind] || f.kind}: ${f.text}`)];
        if (isStanceItem(op, job.stances)) {
            op.blocked = reasons;
            blocked.push(op);
            return;
        }
        op.dropped = `Still fails after ${why}: ${reasons.join(' ')}`.slice(0, 600);
        op.gateDropped = true;
        dropped.push(op);
    }
    list = resolveOps(job.content, list.filter(o => !o.dropped), job.ranges, { dates: job.dates });
    for (const op of list) {
        const b = blocked.find(x => x.id === op.id);
        if (b) op.blocked = b.blocked;
    }
    const lint = codeCheck(job, list);
    const busy = new Set(list.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
    // Only in the sections the run updates: a line elsewhere stays as it is, and is listed.
    const allowed = new Set();
    for (const r of job.ranges) for (let i = r.start + 1; i < r.end; i++) allowed.add(i);
    const outside = [];
    const kept = [];
    const inside = (i, what) => {
        if (allowed.has(i)) return true;
        outside.push(what);
        return false;
    };
    let nextId = Math.max(0, ...list.map(o => (Number.isInteger(o.id) ? o.id : 0))) + 1;
    const fresh = [];
    const lines = job.content.split(/\r?\n/);
    for (const x of lint.carried) {
        if (busy.has(x.index) || !inside(x.index, `line ${x.line} (${x.label}): ${x.text} — ${x.problem}`)) continue;
        busy.add(x.index);
        if (x.kinds.every(k => k === 'order')) {
            // Out of date order: the line moves, word for word, to where its date goes.
            fresh.push({ id: nextId++, type: 'remove', line: x.line, find: null, text: '', source: 'gate', gateKind: 'move', reason: `Moved into date order. ${x.problem}` });
            fresh.push({ id: nextId++, type: 'add', line: Math.max(1, x.line - 1), find: null, text: lines[x.index], source: 'gate', gateKind: 'moved', reason: 'Moved into date order: the same line, word for word.' });
            continue;
        }
        // (0.14.0) Never a whole old line: the gate cuts what breaks the rule, and when what is left still fails,
        // the line stays as it was and is listed.
        const key = (x.problem.match(/\("([^"]+)"\)/) || [])[1] || '';
        const cut = x.kinds.every(k => k !== 'order') ? cutFlagged(lines[x.index], x.kinds, key) : null;
        const cutOk = cut && cut !== lines[x.index] && !cardLint(job.content.split(/\r?\n/).map((l, i) => (i === x.index ? cut : l)).join('\n'), { dates: job.dates }).some(e => e.index === x.index && e.kind !== 'order');
        if (cutOk) fresh.push({ id: nextId++, type: 'edit', line: x.line, find: null, text: cut, source: 'gate', gateKind: 'cut', reason: `Cut by the gate after ${why}: ${x.problem}` });
        else kept.push({ ...x, why: cut ? 'what is left after the cut still breaks a rule' : 'nothing is left once the flagged words are cut' });
    }
    void before;
    void stale; // (0.14.0) stale lines no round fixed stay as they are, listed in the review
    if (fresh.length) list = resolveOps(job.content, [...list, ...fresh], job.ranges, { dates: job.dates });
    for (const op of list) {
        const b = blocked.find(x => x.id === op.id);
        if (b) op.blocked = b.blocked;
    }
    return { ops: list, dropped, removed: list.filter(o => o.source === 'gate' && !o.invalid), blocked, outside, kept };
}

/**
 * The gate once more over the card as it will be saved (0.13.0), after the final read and the cuts: a change the
 * final read revised that now fails goes back to how it was before; whatever still fails is dropped or removed.
 */
/**
 * (0.15.15) Requests side by side: the replies that came back, joined; one that failed doesn't lose the others.
 * Throws only when every one failed (or the run was stopped).
 */
async function allParts(promises, signal) {
    const got = await Promise.allSettled(promises);
    if (signal?.aborted) throw got.find(g => g.status === 'rejected')?.reason || new Error('Cancelled.');
    const ok = got.filter(g => g.status === 'fulfilled').map(g => g.value);
    if (!ok.length && got.length) throw got[0].reason;
    for (const g of got) if (g.status === 'rejected') console.warn(LOG, 'one part failed; keeping the others', g.reason);
    return ok.join('\n');
}

/** (0.15.10) A list in parts of at most n, for requests that go out side by side. */
function inParts(list, n) {
    const out = [];
    for (let k = 0; k < list.length; k += n) out.push(list.slice(k, k + n));
    return out;
}
const CHECK_PART = 8;

/**
 * (0.17.0) What one part of the check or the fix sees: its own changes in full, the card cut to the sections (or
 * relationship entries) they touch and the lines they are read against, and every other change in one short line.
 */
function partView(job, part, all, extra = []) {
    const idx = new Set(extra);
    const ids = new Set(part.map(o => o.id));
    for (const o of part) {
        if (Number.isInteger(o.index)) idx.add(o.index);
        if (Number.isInteger(o.line)) idx.add(o.line - 1);
        for (const r of relatedLines(job.content, o.index)) idx.add(r.index);
    }
    return { card: cardSlice(job.content, idx), ops: all.filter(o => ids.has(o.id)), brief: all.filter(o => !ids.has(o.id)) };
}
const FIX_PART = 6;

function finalGate(job, result) {
    codeCheck(job, result.ops);
    let reverted = 0;
    for (const op of result.ops) {
        if (!failing(op) || op.blocked || !op.coherence?.prev) continue;
        const why = op.coherence.reason;
        Object.assign(op, op.coherence.prev);
        delete op.coherence;
        op.coherenceReverted = why || 'it failed a check';
        reverted++;
    }
    const g = gate(job, result.ops, { why: 'the final read' });
    result.ops = g.ops;
    result.dropped.push(...g.dropped);
    const gs = result.gate || { dropped: 0, cut: 0, moved: 0, blocked: 0 };
    result.gate = {
        dropped: gs.dropped + g.dropped.length,
        cut: g.removed.filter(o => o.gateKind === 'cut').length,
        moved: g.removed.filter(o => o.gateKind === 'moved').length,
        blocked: g.blocked.length,
        reverted,
        outside: g.outside,
        kept: [...(gs.kept || []), ...g.kept.filter(x => !(gs.kept || []).some(y => y.index === x.index))],
    };
}

/**
 * The check pass over a list of changes, then up to two fix rounds for what fails, each followed by a check of the
 * fixes, then the gate: whatever still fails is not saved (0.13.0).
 * @returns {Promise<object>}
 */
async function checkAndFix(job, firstOps, { s, status, counter, signal, elapsed, progress }) {
    const c = ctx();
    const title = job.card.title;
    const out = { ops: firstOps, dropped: [], stale: [], missing: [], missingLeft: [], stances: [], lint: [], lintListed: [], before: [], beforeHeld: new Set(), staleHeld: new Set(), general: [], check: { ran: false }, fix: { ran: false }, recheck: { ran: false }, rounds: [], gate: null, conflicts: [], raws: [] };
    const personaNames = nameVariants(c.name1 || '');
    const say = what => status?.text(`${title} (${counter}): ${what}… ${elapsed()}`);
    // The rewrite of how they are with the player character comes from the scenes, not the log, so the log check skips it.
    // (0.17.6) Nor made-up lines: "is it in the log" can't apply to them. Code checks still run on them.
    // (0.18.1) On an update, a change that rests only on summary lines from days the chat no longer has messages for
    // can't be sourced by any fix: it is dropped here, before the check, instead of failing two fix rounds. A stance
    // item still goes through, so it ends up in the review, blocked.
    if (!job.isNew) {
        for (const op of firstOps) {
            if (isStanceItem(op, job.stances)) continue;
            const days = unquotableOnly(op, job.log, job.msgDays);
            if (!days) continue;
            op.dropped = `Rests only on summary lines from ${days.join(', ')}, which the chat no longer has messages for: there is nothing to quote, so it went to neither the check nor the fix step.`;
            op.earlyDropped = true;
            out.dropped.push(op);
        }
    }
    const live = firstOps.filter(op => !op.invalid && !op.dropped && op.source !== 'dates' && op.source !== 'portrait' && !op.madeUp);
    let ops = firstOps;
    // Stances from the log that no change puts on the card (checked in code, so it holds even when the check misses it).
    out.stances = missingStances(job.stancesDue || job.stances || [], cardAfter(job.content, firstOps.filter(o => !o.invalid && !o.dropped)).text, personaNames);
    // Every code check on every line of the card (0.12.3): a line already on the card that fails goes to the fix step;
    // a line from the original card is listed, never rewritten; a line a change wrote gets the problem itself.
    const lint0 = codeCheck(job, ops);
    out.lint = lint0.carried;
    out.lintListed = lint0.listed;
    // Lines that may rest on something that ended, the pass for lines no longer true didn't change, and didn't keep
    // with a log line from that day or later: the fix step rewrites, removes, or keeps them with such a line.
    const touchedIn = list => new Set(list.filter(o => !o.invalid && !o.dropped && o.type !== 'add').map(o => o.index));
    const touched0 = touchedIn(firstOps);
    const holdNames = [...(job.card.names || []), ...personaNames];
    out.unsureLeft = (job.toTest || []).filter(x => job.unsure && job.unsure.has(x.index) && !touched0.has(x.index));
    out.before = (job.toTest || []).filter(x => !touched0.has(x.index) && !(job.unsure && job.unsure.has(x.index)) && !(job.untouched && job.untouched.has(x.index)) && !(job.sweepHolds && holdsVerified(job.sweepHolds.get(x.index + 1), [...job.log, ...(job.logAll || [])], job.changeDay, x.text, holdNames)));
    // (0.14.0) A change to a line that rests on what ended: the check reads every clause of it against what is true now.
    const restIdx = new Set((job.toTest || []).map(x => x.index));
    for (const op of firstOps) if (!op.invalid && op.type !== 'add' && restIdx.has(op.index)) op.restsOnEnded = true;

    // The check, once, over every change and the whole card.
    let checked = null;
    if (s.checkDrafts && (live.length || job.notebook.length || out.stances.length || out.lint.length || out.before.length)) {
        say('checking the changes');
        try {
            const related = new Map(live.map(o => [o.id, relatedLines(job.content, o.index)]));
            // (0.15.10) In parts of at most eight changes, side by side; the first part also checks the notebook.
            const partSize = job.isNew ? CHECK_PART * 2 : CHECK_PART; // (0.16.0) a new card has many short lines
            const checkParts = live.length > partSize ? inParts(live, partSize) : [null];
            // (0.17.0) With more than one part, each sees only its sections and its own changes in full; the first
            // part, which also checks the notebook, keeps the whole card.
            const viewOf = (part, k) => (!part || (k === 0 && job.notebook.length) ? { card: job.numbered, ops: live, brief: [] } : partView(job, part, live));
            const reply = await allParts(checkParts.map((part, k) => { const v = viewOf(part, k); return sendWithRetry(s, opsCheckSystemPrompt(c.name1, { stale: false, notebook: k === 0 && job.notebook.length > 0 }), opsCheckUserPrompt({ card: v.card, title, ops: v.ops, brief: v.brief, log: job.log, trackers: job.trackers, notebook: k === 0 ? job.notebook : [], related, only: part }), {
                signal, reasoning: s.checkThinking, step: 'check', stepLabel: checkParts.length > 1 ? `check (part ${k + 1} of ${checkParts.length})` : 'check', calls: job.calls, onProgress: progress('checking the changes'),
            }); }), signal);
            out.raws.push(['Check reply', reply]);
            checked = parseOpsCheck(reply);
            out.check = checked ? { ran: true, problems: checked.problems.length, staleFound: checked.stale.length } : { ran: true, failed: 'The check reply could not be read.' };
        } catch (err) {
            if (signal?.aborted) throw err;
            console.error(LOG, err);
            out.check = { ran: true, failed: err?.message || String(err) };
        }
    }
    const lines = job.content.split(/\r?\n/);
    const labels = lineLabels(job.content);
    if (checked) {
        out.missing = [...new Set(checked.missing)];
        for (const p of checked.problems) {
            const op = live.find(o => o.id === p.id);
            // (0.16.0) A made-up line has no source by design: "unsupported" isn't a problem for it. (0.17.3) Nor for
            // any fill line: the fill step may go beyond its sources where the story is silent.
            if (op && op.source === 'fill' && p.kind === 'unsupported') continue;
            // (0.16.1) Any other finding on a made-up line goes to the review, where the line comes unticked: never
            // to the fix step or the gate, which can only give it a source or drop it. (0.17.1) The same for every
            // line of the fill step: it writes where the story is silent, so the check's findings are the player's call.
            if (op && op.source === 'fill') {
                (op.madeUpFound ||= []).push({ kind: p.kind, text: p.text });
                continue;
            }
            if (op) (op.found ||= []).push({ kind: p.kind, text: p.text });
            else out.general.push(p);
        }
        const allowed = new Set();
        for (const r of job.ranges) for (let i = r.start + 1; i < r.end; i++) allowed.add(i);
        const editable = new Set();
        for (const r of editableRanges(job.content)) for (let i = r.start + 1; i < r.end; i++) editable.add(i);
        const touched = touchedIn(firstOps);
        for (const i of job.portraitLines || []) touched.add(i);
        const staleSeen = new Set();
        out.stale = checked.stale
            .filter(x => x.line >= 1 && x.line <= lines.length && lines[x.line - 1].trim() && !touched.has(x.line - 1) && !staleSeen.has(x.line) && staleSeen.add(x.line))
            .map(x => ({ line: x.line, text: x.text, label: labels[x.line - 1], quote: lines[x.line - 1].trim(), allowed: allowed.has(x.line - 1), editable: editable.has(x.line - 1) }));
        out.check.staleFound = out.stale.length;
    }
    // Changes that couldn't be placed (quoted words not in the line, no such line) can be fixed too.
    for (const op of firstOps.filter(o => o.invalid && /not in line|has no line|is blank/.test(o.invalid))) op.found = [{ kind: 'placement', text: op.invalid }];
    const fixable = out.stale.filter(x => x.editable);
    out.missingLeft = out.missing.slice();
    const staleLeft = () => fixable.filter(x => !x.fixedBy && !out.staleHeld.has(x.line - 1) && !touchedIn(ops).has(x.line - 1));
    const beforeLeft = () => {
        const t = touchedIn(ops);
        return out.before.filter(x => !t.has(x.index) && !out.beforeHeld.has(x.index) && !(job.unsure && job.unsure.has(x.index)));
    };

    // Up to two fix rounds for what fails, each followed by a check of what it wrote (0.13.0).
    for (let round = 1; round <= 2; round++) {
        const lint = codeCheck(job, ops);
        const flagged = ops.filter(o => failing(o) || (o.invalid && (o.found || []).some(f => f.kind === 'placement') && !o.fixTried));
        const lintLeft = lint.carried;
        const bLeft = beforeLeft();
        const sLeft = staleLeft();
        const mLeft = out.missingLeft;
        const stLeft = missingStances(job.stancesDue || job.stances || [], cardAfter(job.content, ops.filter(o => !o.invalid && !o.dropped)).text, personaNames);
        if (!flagged.length && !lintLeft.length && !bLeft.length && !sLeft.length && !mLeft.length && !stLeft.length) break;
        if (!s.fixDrafts) break;
        if (round === 1) out.lint = lintLeft;
        const what = [
            flagged.length ? `${flagged.length} change${flagged.length === 1 ? '' : 's'}` : '',
            sLeft.length ? `${sLeft.length} stale line${sLeft.length === 1 ? '' : 's'}` : '',
            mLeft.length ? `${mLeft.length} missing notebook line${mLeft.length === 1 ? '' : 's'}` : '',
            stLeft.length ? `${stLeft.length} missing stance${stLeft.length === 1 ? '' : 's'}` : '',
            lintLeft.length ? `${lintLeft.length} line${lintLeft.length === 1 ? '' : 's'} breaking a rule` : '',
            bLeft.length ? `${bLeft.length} line${bLeft.length === 1 ? '' : 's'} written before the change` : '',
        ].filter(Boolean).join(', ');
        say(`${round === 1 ? 'fixing' : 'fixing again (last round)'} ${what}`);
        const liveNow = ops.filter(o => !o.dropped && (!o.invalid || flagged.includes(o)) && o.source !== 'dates');
        let fixReply;
        try {
            // (0.15.10) In parts, side by side: the flagged changes six at a time, the stale, notebook and stance
            // lines together, the lines that break a rule and the lines written before the change together.
            const allProblems = flagged.flatMap(op => [...(op.found || []).map(f => ({ id: op.id, ...f })), ...(op.codeProblems || []).map(t => ({ id: op.id, kind: 'rule', text: t }))]);
            const fixParts = inParts([...new Set(allProblems.map(p => p.id))], FIX_PART).map(ids => ({ problems: allProblems.filter(p => ids.includes(p.id)) }));
            if (sLeft.length || mLeft.length || stLeft.length) fixParts.push({ stale: sLeft, missing: mLeft, stances: stLeft });
            if (lintLeft.length || bLeft.length) fixParts.push({ lint: lintLeft, before: bLeft });
            if (!fixParts.length) fixParts.push({ problems: allProblems });
            const base = round === 1 ? 'fix' : 'fix, round 2';
            const sortedNow = liveNow.slice().sort((a, b) => a.id - b.id);
            // (0.17.0) A part for flagged changes, or for lines that break a rule, sees only the sections they touch,
            // its own changes in full and the rest in one line each; stale lines, notebook lines and stances keep the whole card.
            const fixView = (p) => {
                if (p.stale || p.missing || p.stances) return { card: job.numbered, ops: sortedNow, brief: [] };
                const mine = p.problems ? sortedNow.filter(o => p.problems.some(x => x.id === o.id)) : [];
                const extra = [...(p.lint || []).map(x => x.index), ...(p.before || []).map(x => x.index)];
                if (fixParts.length === 1 && !mine.length && !extra.length) return { card: job.numbered, ops: sortedNow, brief: [] };
                return partView(job, mine, sortedNow, extra);
            };
            fixReply = await allParts(fixParts.map((p, k) => { const v = fixView(p); return sendWithRetry(s, fixSystemPrompt(c.name1, { portrait: !!job.portraitLines, compact: !(p.stale || p.missing || p.stances || p.lint || p.before) }), fixUserPrompt({
                card: v.card, title, sections: job.sections, log: job.log, trackers: job.trackers, storyDate: job.storyDate,
                ops: v.ops, brief: v.brief,
                problems: p.problems || [],
                stale: p.stale || [], missing: p.missing || [], notebook: job.notebook, stances: p.stances || [],
                lint: p.lint || [], before: p.before || [], changeDay: Number.isInteger(job.changeDay) ? `Day ${job.changeDay}` : '',
                tokens: job.tokens, limit: job.limit, days: job.days, round,
            }), { signal, reasoning: LOWER[s.updateThinking] || 'low', model: s.updateModel, step: 'fix', stepLabel: fixParts.length > 1 ? `${base} (part ${k + 1} of ${fixParts.length})` : base, calls: job.calls, onProgress: progress(round === 1 ? 'fixing what the check found' : 'fixing what still fails') }); }), signal);
            out.raws.push([round === 1 ? 'Fix reply' : 'Fix reply, second round', fixReply]);
        } catch (err) {
            if (signal?.aborted) throw err;
            console.error(LOG, err);
            out.rounds.push({ round, failed: err?.message || String(err) });
            if (round === 1) out.fix = { ran: true, failed: err?.message || String(err) };
            break;
        }
        for (const op of flagged) if (op.invalid) op.fixTried = true;
        const fx = parseOps(fixReply);
        for (const o of fx.ops) o.sourceText = expandNotebook(expandSource(o.sourceText, job.log), o.text, job.notebook);
        out.conflicts.push(...fx.conflicts);
        const summary = { ran: true, round, fixed: 0, dropped: 0, kept: 0, staleFixed: 0, missingAdded: 0, stancesAdded: 0, refused: 0, lintFixed: 0, beforeFixed: 0, beforeHeld: 0, staleHeld: 0 };
        // Lines written before the change (and stale lines) that the fix step kept, with a log line from that day or later.
        const fixHolds = parseHolds(fixReply);
        const fixUntouched = new Set();
        for (const [n, q] of fixHolds) {
            if (/^\s*unsure\s*$/i.test(q)) {
                (job.unsure ||= new Set()).add(n - 1);
                fixHolds.delete(n);
            } else if (/^\s*untouched\s*$/i.test(q)) {
                fixUntouched.add(n);
                fixHolds.delete(n);
            } else fixHolds.set(n, expandSource(q, job.log));
        }
        for (const x of bLeft) {
            if (fixUntouched.has(x.index + 1) || holdsVerified(fixHolds.get(x.index + 1), [...job.log, ...(job.logAll || [])], job.changeDay, x.text, holdNames)) {
                out.beforeHeld.add(x.index);
                summary.beforeHeld++;
            }
        }
        for (const x of sLeft) {
            if (holdsVerified(fixHolds.get(x.line), [...job.log, ...(job.logAll || [])], null, x.quote, holdNames)) {
                out.staleHeld.add(x.line - 1);
                summary.staleHeld++;
            }
        }
        for (const d of fx.drops) {
            const op = ops.find(o => o.id === d.ref && !o.dropped);
            if (!op) continue;
            // A stance he stated is never dropped: it stays in the review, with the reason.
            if (isStanceItem(op, job.stances)) {
                op.dropRefused = d.reason || 'no reason given';
                summary.refused++;
                continue;
            }
            op.dropped = d.reason || 'Dropped after the check.';
            summary.dropped++;
        }
        for (const k of fx.keeps) {
            const op = ops.find(o => o.id === k.ref && !o.dropped);
            if (!op || !failing(op)) continue;
            op.disputed = k.reason || 'The updater says the change is right as it is.';
            summary.kept++;
        }
        let nextId = Math.max(0, ...ops.map(o => (Number.isInteger(o.id) ? o.id : 0))) + 1;
        const revisedIds = new Set();
        const next = [...ops];
        for (const raw of fx.ops) {
            const target = raw.ref !== null ? next.find(o => o.id === raw.ref) : null;
            if (target) {
                if (target.dropped || revisedIds.has(target.id)) continue;
                const firstFound = [...(target.firstFound || []), ...(target.found || []), ...(target.codeProblems || []).map(t => ({ kind: 'rule', text: t }))];
                const rev = { ...raw, id: target.id, source: target.source, fixed: round, firstFound, firstText: target.firstText ?? (target.type === 'remove' ? '' : (target.result || []).join('\n')), firstType: target.firstType ?? target.type };
                for (const k of ['staleFor', 'missingFor', 'lintFor', 'beforeFor', 'keptLine', 'lintKinds', 'lintKey', 'restsOnEnded', 'madeUp', 'fillKind', 'madeUpFound']) if (target[k] !== undefined) rev[k] = target[k];
                // (0.17.1) A fix that finds words of the change's own new text (not of the card line) rewrites that
                // text: the change keeps its own place and kind. Without this it couldn't be placed, and the line
                // stayed empty (the Now, Knows and Shared history lines of a new card).
                const own = String(target.text ?? (target.result || []).join('\n'));
                const cardLine = job.content.split(/\r?\n/)[(rev.line || 0) - 1] ?? '';
                if (rev.find && !cardLine.includes(rev.find) && own.includes(rev.find)) {
                    rev.text = own.replace(rev.find, rev.text ?? '');
                    rev.find = null;
                    rev.type = target.type;
                    rev.line = target.line;
                }
                // (0.17.4) A new line the fix rewrote as "change line N", where N is the line it was to go after, stays a
                // new line: otherwise it overwrote that line (the IDENTITY heading of a new card).
                if (target.type === 'add' && rev.type === 'edit' && rev.line === target.line && !rev.find && (headingInfo(cardLine) || /:\s*$/.test(cardLine))) rev.type = 'add';
                // A fill line whose fix withdrew its source is made up, and is checked as one.
                if (target.source === 'fill' && !String(rev.sourceText || '').trim()) rev.madeUp = true;
                delete rev.ref;
                next[next.indexOf(target)] = rev;
                revisedIds.add(target.id);
                summary.fixed++;
            } else if (raw.ref === null && raw.lint !== null && raw.lint !== undefined) {
                const id = nextId++;
                const item = lintLeft.find(x => x.line === raw.lint);
                const key = item ? (item.problem.match(/\("([^"]+)"\)/) || [])[1] || '' : '';
                next.push({ ...raw, id, source: 'lint', lintFor: raw.lint, lintKinds: item ? item.kinds : null, lintKey: key });
                revisedIds.add(id);
                summary.lintFixed++;
            } else if (raw.ref === null && raw.before !== null && raw.before !== undefined) {
                const id = nextId++;
                next.push({ ...raw, id, source: 'before', beforeFor: raw.before });
                revisedIds.add(id);
                summary.beforeFixed++;
            } else if (raw.ref === null && raw.stance?.length) {
                const id = nextId++;
                next.push({ ...raw, id, source: 'stance' });
                revisedIds.add(id);
                summary.stancesAdded++;
            } else if (raw.ref === null && raw.missing?.length) {
                const id = nextId++;
                next.push({ ...raw, id, source: 'missing', missingFor: raw.missing.filter(n => n >= 1 && n <= mLeft.length).map(n => out.missing.indexOf(mLeft[n - 1]) + 1).filter(n => n > 0) });
                revisedIds.add(id);
                summary.missingAdded++;
            } else if (raw.ref === null) {
                const id = nextId++;
                next.push({ ...raw, id, source: 'stale', staleFor: raw.stale ?? (raw.type === 'add' ? null : raw.line) });
                revisedIds.add(id);
                summary.staleFixed++;
            }
        }
        out.rounds.push(summary);
        if (round === 1) out.fix = { ...summary };
        else {
            for (const k of Object.keys(summary)) if (typeof summary[k] === 'number' && k !== 'round') out.fix[k] = (out.fix[k] || 0) + summary[k];
            out.fix.rounds = 2;
        }
        out.dropped.push(...next.filter(o => o.dropped && !out.dropped.includes(o)));
        // Place every change again together, so two changes to one line are caught.
        ops = resolveOps(job.content, next.filter(o => !o.dropped), job.ranges, { dates: job.dates });
        for (const x of out.stale) {
            const by = ops.find(o => !o.invalid && o.source === 'stale' && (o.staleFor === x.line || (o.type !== 'add' && o.index === x.line - 1)));
            if (by) x.fixedBy = by.id;
        }
        out.missingLeft = out.missing.filter((m, k) => !ops.some(o => !o.invalid && o.source === 'missing' && (o.missingFor || []).includes(k + 1)));

        // The check of what this round wrote.
        const recheck = ops.filter(o => revisedIds.has(o.id) && !o.invalid && o.source !== 'portrait' && !o.madeUp);
        for (const op of recheck) if (op.type !== 'add' && restIdx.has(op.index)) op.restsOnEnded = true;
        if (!recheck.length || !s.checkDrafts) continue;
        say(round === 1 ? 'checking the fixes' : 'checking the last fixes');
        try {
            const recheckParts = inParts(recheck, CHECK_PART);
            const liveAll = ops.filter(o => !o.invalid);
            const reply = await allParts(recheckParts.map((part, k) => { const v = partView(job, part, liveAll); return sendWithRetry(s, opsCheckSystemPrompt(c.name1, { stale: false }), opsCheckUserPrompt({
                card: v.card, title, ops: v.ops, brief: v.brief, log: job.log, trackers: job.trackers, notebook: job.notebook, only: part,
                related: new Map(part.map(o => [o.id, relatedLines(job.content, o.index)])),
            }), { signal, reasoning: s.checkThinking, step: 'check', stepLabel: `${round === 1 ? 'check of the fixes' : 'check of round 2'}${recheckParts.length > 1 ? ` (part ${k + 1} of ${recheckParts.length})` : ''}`, calls: job.calls, onProgress: progress('checking the fixes') }); }), signal);
            out.raws.push([round === 1 ? 'Check reply for the fixes' : 'Check reply for the second fixes', reply]);
            const again = parseOpsCheck(reply);
            if (!again) {
                out.recheck = { ran: true, failed: 'The check reply could not be read.' };
                continue;
            }
            let n = 0;
            for (const p of again.problems) {
                const op = recheck.find(o => o.id === p.id);
                if (!op || (op.source === 'fill' && p.kind === 'unsupported')) continue;
                if (op.source === 'fill') {
                    (op.madeUpFound ||= []).push({ kind: p.kind, text: p.text });
                    continue;
                }
                (op.found ||= []).push({ kind: p.kind, text: p.text });
                n++;
            }
            out.recheck = { ran: true, problems: n, checked: recheck.length, round };
        } catch (err) {
            if (signal?.aborted) throw err;
            console.error(LOG, err);
            out.recheck = { ran: true, failed: err?.message || String(err) };
        }
    }

    // The gate: what still fails is not saved.
    // Lines written before the change that no round answered stay as they are, listed: they were never shown to
    // fail, only to rest on something that ended. Removing them unanswered would cut the author's lines wholesale.
    out.beforeLeft = beforeLeft();
    out.unsureLeft = (job.toTest || []).filter(x => job.unsure && job.unsure.has(x.index));
    const g = gate(job, ops, { stale: staleLeft(), why: out.rounds.length >= 2 ? 'two fix rounds' : out.rounds.length === 1 ? 'the fix round' : 'the checks' });
    out.ops = g.ops;
    out.dropped.push(...g.dropped);
    out.gate = { dropped: g.dropped.length, cut: g.removed.filter(o => o.gateKind === 'cut').length, moved: g.removed.filter(o => o.gateKind === 'moved').length, blocked: g.blocked.length, outside: g.outside, kept: g.kept };
    return out;
}

const TYPE_TEXT = { edit: 'Change', add: 'Add', remove: 'Remove' };

/** The changed words of an edit, with long unchanged stretches shortened. */
function wordDiffHtml(oldLine, newLine) {
    const parts = wordDiff(oldLine, newLine);
    const shorten = (t) => {
        const w = t.split(/(\s+)/);
        const count = w.filter(x => x.trim()).length;
        if (count <= 24) return esc(t);
        const keep = (arr, n, fromEnd) => {
            const out = [];
            let seen = 0;
            const seq = fromEnd ? [...arr].reverse() : arr;
            for (const x of seq) {
                out.push(x);
                if (x.trim() && ++seen >= n) break;
            }
            return (fromEnd ? out.reverse() : out).join('');
        };
        return `${esc(keep(w, 9, false))}<span class="cu-skip"> … </span>${esc(keep(w, 9, true))}`;
    };
    const oldHtml = parts.filter(p => p.type !== 'add').map(p => (p.type === 'del' ? `<span class="cu-wdel">${esc(p.text)}</span>` : shorten(p.text))).join('');
    const newHtml = parts.filter(p => p.type !== 'del').map(p => (p.type === 'add' ? `<span class="cu-wadd">${esc(p.text)}</span>` : shorten(p.text))).join('');
    return `<div class="cu-line-old">− ${oldHtml}</div><div class="cu-line-new">+ ${newHtml}</div>`;
}

function opDiffHtml(op) {
    if (op.type === 'remove') return `<div class="cu-del">− ${esc(String(op.oldLine ?? '').trim())}</div>`;
    if (op.type === 'add') {
        const anchor = String(op.oldLine ?? '').trim();
        return `<div class="cu-muted">after: ${esc(anchor.length > 90 ? `${anchor.slice(0, 90)}…` : anchor)}</div>${op.result.map(l => `<div class="cu-add">+ ${esc(l)}</div>`).join('')}`;
    }
    return wordDiffHtml(op.oldLine, op.result.join('\n'));
}

function opHead(op) {
    if (op.kind === 'canon') return 'Canon point';
    const where = op.type === 'add' ? `after line ${op.line}` : `line ${op.line}`;
    return `${TYPE_TEXT[op.type]} ${where}`;
}

const FOUND_TEXT = { lost: 'Lost', unsupported: 'Not in the log', wrong: 'Wrong', twice: 'Said twice', passing: 'Passing state', placement: 'Could not be placed', rule: 'Breaks a rule' };

function renderOpsReview(job, result, parsed, block, { took, logInfo, edited }) {
    const { card, content } = job;
    const tookText = () => (typeof took === 'function' ? took() : took);
    const personaNames = nameVariants(ctx().name1 || '');
    const ignoreNames = [...(card.names || []), ...personaNames];
    // Every code check on the changes and the card they make (0.13.0): a change that fails is blocked, never ticked.
    codeCheck(job, result.ops);
    const retold = retellings(result.ops, ignoreNames);
    const items = result.ops.filter(op => op.invalid !== 'It leaves the line as it is.' && !(op.source === 'dates' && op.invalid)).map((op) => {
        const w = opWarnings(op, { personaNames, dates: job.dates, original: job.original, src: job.src, retold });
        const blocked = !op.invalid && op.source !== 'gate' && failing(op);
        const locked = false; // (0.14.0) the gate's cuts and moves come ticked; unticking one keeps the line as it was
        // (0.16.1) A made-up line the check found a problem with comes unticked, with the finding.
        const madeUpFound = op.source === 'fill' && (op.madeUpFound || []).length ? op.madeUpFound.map(f => `Check: ${FOUND_TEXT[f.kind] || f.kind}: ${f.text}`) : [];
        return { op, baseWarnings: [...madeUpFound, ...w.warnings], blocked, locked, accept: locked || (!op.invalid && !w.untick && !blocked && !madeUpFound.length) };
    });
    items.sort((a, b) => (a.op.index ?? 1e9) - (b.op.index ?? 1e9) || (a.op.type === 'add') - (b.op.type === 'add') || a.op.id - b.op.id);

    // The canon point says how far the card has been updated; a card without one gets one.
    const stamp = canonOp(content, job.storyDate);
    if (stamp && !(stamp.type === 'edit' && result.ops.some(o => !o.invalid && o.type !== 'add' && o.index === stamp.index))) {
        // The chat preset deletes its notebook lines once the card is stamped: only stamp when they are all on the card.
        const unsureNotebook = job.notebook.length && (!result.check.ran || result.check.failed || result.missingLeft.length);
        // A stance he stated that the card doesn't hold: stamping lets the preset drop its notebook entry too.
        const stancesLeft = missingStances(job.stances || [], cardAfter(content, result.ops.filter(o => !o.invalid && !failing(o))).text, personaNames);
        const unsure = unsureNotebook || stancesLeft.length > 0;
        const canonWarn = [];
        if (unsureNotebook) {
            canonWarn.push(result.missingLeft.length
                ? 'Some notebook lines aren\'t on the card yet (listed at the top). Stamping now lets the chat preset delete them.'
                : 'The check didn\'t run, so it isn\'t known whether every notebook line is on the card. Stamping lets the chat preset delete them.');
        }
        if (stancesLeft.length) canonWarn.push('Some of his stances aren\'t on the card yet (listed at the top). Stamping now lets the chat preset drop them from its notebook.');
        items.push({ op: stamp, baseWarnings: canonWarn, accept: !unsure, blocked: false, locked: false });
    }

    const stale = result.stale.filter(x => !x.fixedBy && !(result.staleHeld && result.staleHeld.has(x.line - 1)) && !result.ops.some(o => o.source === 'gate' && !o.invalid && o.index === x.line - 1));
    const changeDay = Number.isInteger(job.changeDay) ? `Day ${job.changeDay}` : 'the change';
    const outdated = [
        ...stale.map(x => `line ${x.line} (${x.label}): ${x.text}${x.allowed ? '' : ' — not in the sections you ticked'}`),
        ...(result.beforeLeft || []).filter(x => !result.ops.some(o => !o.invalid && o.type !== 'add' && o.index === x.index)).map(x => `line ${x.index + 1} (${x.label}): ${x.text.trim()} — written before ${changeDay}; the fix step neither rewrote it nor showed it still holds`),
        ...(result.unsureLeft || []).filter(x => !result.ops.some(o => !o.invalid && o.type !== 'add' && o.index === x.index)).map(x => `line ${x.index + 1} (${x.label}): ${x.text.trim()} — may rest on what ended; the model was unsure, so it is left as it is`),
        ...((result.gate && result.gate.outside) || []).map(x => `${x} — not in the sections you ticked, so left as it is`),
        ...(parsed.conflicts || []), ...(result.conflicts || []),
    ];
    const keptLines = (result.gate && result.gate.kept) || [];
    const keptHtml = keptLines.length
        ? `<div class="cu-conflicts"><div class="cu-warn"><b>Lines that still break a rule, kept as they were</b> (the fix step didn't fix them and the gate couldn't cut them without losing more; fix them in the lorebook):</div>${keptLines.map(x => `<div class="cu-warn">• line ${x.line} (${esc(x.label || 'top')}): ${esc(x.text.length > 160 ? `${x.text.slice(0, 160)}…` : x.text)} — ${esc(x.problem)}</div>`).join('')}</div>`
        : '';
    const missingHtml = result.missingLeft.length
        ? `<div class="cu-conflicts"><div class="cu-warn"><b>Notebook lines not on the card yet</b> (the chat preset deletes them once the canon point is stamped; add them before you save it):</div>${result.missingLeft.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>`
        : '';
    const outdatedHtml = outdated.length
        ? `<div class="cu-conflicts"><div class="cu-warn"><b>Lines that may no longer be true</b> (no change below covers them; fix them in the lorebook if they are right):</div>${outdated.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>`
        : '';

    const checkLine = (() => {
        const ch = result.check;
        if (!ch.ran) return '';
        if (ch.failed) return `<div class="cu-warn">The check failed (${esc(ch.failed)}), so only the code checks ran.</div>`;
        const parts = [];
        parts.push(ch.problems ? `${ch.problems} problem${ch.problems === 1 ? '' : 's'} in the changes` : 'no problems in the changes');
        if (ch.staleFound) parts.push(`${ch.staleFound} line${ch.staleFound === 1 ? '' : 's'} on the card no longer true`);
        if (result.missing.length) parts.push(`${result.missing.length} notebook line${result.missing.length === 1 ? '' : 's'} not on the card`);
        let text = `Check: ${parts.join(', ')}.`;
        const fx = result.fix;
        if (fx.failed) text += ` Fixing failed (${fx.failed}).`;
        else if (fx.ran) {
            const did = [];
            if (fx.fixed) did.push(`${fx.fixed} fixed`);
            if (fx.dropped) did.push(`${fx.dropped} dropped`);
            if (fx.kept) did.push(`${fx.kept} the fix step disputed`);
            if (fx.staleFixed) did.push(`${fx.staleFixed} outdated line${fx.staleFixed === 1 ? '' : 's'} changed`);
            if (fx.staleHeld) did.push(`${fx.staleHeld} outdated line${fx.staleHeld === 1 ? '' : 's'} kept with a log line`);
            if (fx.missingAdded) did.push(`${fx.missingAdded} change${fx.missingAdded === 1 ? '' : 's'} adding notebook lines`);
            if (fx.stancesAdded) did.push(`${fx.stancesAdded} change${fx.stancesAdded === 1 ? '' : 's'} adding his stances`);
            if (fx.refused) did.push(`${fx.refused} stance${fx.refused === 1 ? '' : 's'} it tried to drop kept`);
            if (fx.lintFixed) did.push(`${fx.lintFixed} line${fx.lintFixed === 1 ? '' : 's'} already on the card rewritten to the rules`);
            if (fx.beforeFixed) did.push(`${fx.beforeFixed} line${fx.beforeFixed === 1 ? '' : 's'} written before the change rewritten or removed`);
            if (fx.beforeHeld) did.push(`${fx.beforeHeld} kept with a log line that shows ${fx.beforeHeld === 1 ? 'it still holds' : 'they still hold'}`);
            if (did.length) text += ` Fix${fx.rounds === 2 ? ' (two rounds)' : ''}: ${did.join(', ')}.`;
        }
        const rc = result.recheck;
        if (rc.failed) text += ` Checking the fixes failed (${rc.failed}).`;
        else if (rc.ran) text += rc.problems ? ` ${rc.problems} problem${rc.problems === 1 ? '' : 's'} left after the last fix.` : ' The fixes check out.';
        return `<div class="cu-muted">${esc(text)}</div>${result.general.map(p => `<div class="cu-warn">${esc(FOUND_TEXT[p.kind] || p.kind)}: ${esc(p.text.slice(0, 300))}</div>`).join('')}`;
    })();
    const gateLine = (() => {
        const g = result.gate;
        if (!g) return '';
        const parts = [];
        if (g.dropped) parts.push(`${g.dropped} change${g.dropped === 1 ? '' : 's'} that still failed dropped (their lines stay as they were; listed under "Dropped after the check")`);
        if (g.reverted) parts.push(`${g.reverted} change${g.reverted === 1 ? '' : 's'} from the final read put back as before it`);
        if (g.cut) parts.push(`${g.cut} line${g.cut === 1 ? '' : 's'} already on the card cut down to what passes (marked "Cut by the gate")`);
        if ((g.kept || []).length) parts.push(`${g.kept.length} line${g.kept.length === 1 ? '' : 's'} that still break a rule kept as they were (listed at the top)`);
        if (g.moved) parts.push(`${g.moved} line${g.moved === 1 ? '' : 's'} moved into date order`);
        if (g.blocked) parts.push(`${g.blocked} stance${g.blocked === 1 ? '' : 's'} blocked until fixed`);
        return `<div class="${parts.length ? 'cu-warn' : 'cu-ok'}">${parts.length ? `Nothing that fails a check is saved: ${esc(parts.join('; '))}.` : 'Every change passes the checks.'}</div>`;
    })();
    const authorLine = job.authorKnown === false ? `<div class="cu-muted">This card's stored original already carries an update stamp, so which lines are the author's isn't known: the whole-card checks fix every line.</div>` : '';

    const raws = result.raws.map(([label, text]) => `<details><summary>${esc(label)}</summary><pre class="cu-pre">${esc(text)}</pre></details>`).join('');
    const dropped = result.dropped.length
        ? `<details><summary>Dropped after the check (${result.dropped.length})</summary>${result.dropped.map(op => `<div class="cu-dropped"><div><b>${esc(opHead(op))}</b> <span class="cu-muted">${esc(op.label || '')}</span></div>${(op.found || []).map(f => `<div class="cu-warn">${esc(FOUND_TEXT[f.kind] || f.kind)}: ${esc(f.text)}</div>`).join('')}<div class="cu-muted">${esc(op.dropped)}</div>${op.result?.length ? `<div class="cu-diff"><div class="cu-add">${esc(op.result.join('\n'))}</div></div>` : ''}</div>`).join('')}</details>`
        : '';
    const notebookList = job.notebook.length ? `<details><summary>Notebook lines read (${job.notebook.length})</summary><pre class="cu-pre">${esc(job.notebook.join('\n'))}</pre></details>` : '';
    const nowList = (parsed.now || []).length ? `<details><summary>What is true now, according to the update (${parsed.now.length})</summary><pre class="cu-pre">${esc(parsed.now.join('\n'))}</pre></details>` : '';
    const tail = `${dropped}${nowList}${notebookList}${logInfo ? logDetails(logInfo.newLines) : ''}${raws}`;
    const sw = result.sweep || { ran: false };
    const sweepLine = !sw.ran ? ''
        : sw.failed ? `<div class="cu-warn">The pass for lines that are no longer true failed (${esc(sw.failed)}), so look over the card yourself.</div>`
            : `<div class="cu-muted">Lines no longer true: ${sw.changes ? `${sw.changes} change${sw.changes === 1 ? '' : 's'} found.` : 'none found.'}</div>`;
    const pt = result.portrait || { ran: false };
    const portraitLine = !pt.ran ? ''
        : pt.failed ? `<div class="cu-warn">Rewriting how ${esc(card.title)} is with ${esc(ctx().name1 || 'the player character')} failed (${esc(pt.failed)}), so the other steps' changes to those lines were kept.</div>`
            : `<div class="cu-muted">How ${esc(card.title)} is with ${esc(ctx().name1 || 'the player character')}: ${pt.changes ? `${pt.changes} line${pt.changes === 1 ? '' : 's'} rewritten` : 'still right'}, from ${pt.scenes} message${pt.scenes === 1 ? '' : 's'} of the chat${pt.cut ? ' (the newest; older ones left out for length)' : ''}.</div>`;
    // (0.16.0) The fill step, and the sections it wrote.
    const fl = result.fill || { ran: false };
    const fillLine = !fl.ran ? ''
        : fl.failed ? `<div class="cu-warn">Writing the sections the story is silent on failed (${esc(fl.failed)}), so they hold only what the story gave them.</div>`
            : `<div class="${!fl.lines || fl.failedParts ? 'cu-warn' : 'cu-muted'}">${job.isNew ? `New card for ${esc(card.title)}, written as a lead` : `Sections ${esc(card.title)}'s card lacked, created: ${esc((job.created || []).map(k => sectionHeading(k)).join(', '))}`}: ${fl.lines} line${fl.lines === 1 ? '' : 's'} from the fill step, ${fl.madeUp} of them made up where the story is silent (marked "made up"; lines marked "from the chat" quote the story).${fl.failedParts ? ` ${fl.failedParts} of its requests failed, so some sections may be short.` : ''} A section that gets nothing is left out when you save.</div>`;
    const co = result.coherence || { ran: false };
    const coherenceLine = !co.ran ? ''
        : co.failed ? `<div class="cu-warn">The final read of the card failed (${esc(co.failed)}), so read the card over for lines that clash.</div>`
            : `<div class="cu-muted">Final read of the card: ${co.revised || co.added ? [co.revised ? `${co.revised} change${co.revised === 1 ? '' : 's'} tidied` : '', co.added ? `${co.added} more line${co.added === 1 ? '' : 's'} fixed` : ''].filter(Boolean).join(', ') : 'holds together'}.</div>`;
    const cu = result.cuts || { ran: false };
    const cutsLine = !cu.ran ? ''
        : cu.failed ? `<div class="cu-warn">Choosing cuts for size failed (${esc(cu.failed)}); the card is still over its warning.</div>`
            : `<div class="cu-muted">Over its size: ${cu.cut ? `${cu.cut} line${cu.cut === 1 ? '' : 's'} cut (ticked, marked "Cut for size"), ≈${cu.before.toLocaleString()} → ≈${cu.after.toLocaleString()} tokens` : cu.candidates ? 'nothing among the candidates could go without losing a fact' : 'no line qualifies to be cut (every history beat is referred to, and nothing repeats another section)'}.</div>`;
    const head = cardHead(card, tookText()) + editedNote(edited) + authorLine + fillLine + sweepLine + portraitLine + coherenceLine + cutsLine + checkLine + gateLine + requestsLine(job) + missingHtml + outdatedHtml;
    const real = items.filter(it => it.op.kind !== 'canon');

    const markDone = async () => {
        const log = logInfo ? getLog(logInfo.key) : null;
        if (log) log.applied = Math.max(log.applied || 0, logInfo.appliedTo);
        await ctx().saveMetadata();
    };
    if (!real.length) {
        let why = 'No usable changes in the reply.';
        if (parsed.none) why = 'Nothing in the log changes this card.';
        else if (parsed.ops.length) why = 'No changes left after the check.';
        block.html(`${head}<div class="cu-muted">${why}</div><div class="cu-row cu-buttons"><div class="menu_button cu-mark">Mark these log lines as done</div><div class="menu_button cu-report" title="Saves the card, every change and why, and every model reply to a text file.">Save run report</div></div>${tail}`);
        block.find('.cu-mark').on('click', async () => {
            await markDone();
            block.find('.cu-mark').replaceWith('<div class="cu-ok">Done. Next time only newer lines are used.</div>');
        });
        block.find('.cu-report').on('click', () => downloadReport(job, result, parsed, items, logInfo));
        return;
    }

    const chosen = () => items.filter(it => it.accept && !it.op.invalid && !it.blocked).map(it => it.op);
    /** What stops the ticked changes from being saved: a ticked change or a line of the card that fails a check. */
    const saveGuard = (picked) => {
        const now = codeCheck(job, picked.filter(o => o.kind !== 'canon'));
        const bad = items.filter(it => picked.includes(it.op) && (it.op.codeProblems || []).length);
        return { now, bad, reasons: bad.map(it => `${opHead(it.op)}: ${it.op.codeProblems[0]}`) };
    };
    const sizeLine = (afterText) => {
        const { tier, limit } = job.tier || cardTier(content, settings().cardLimit);
        const a = approxTokens(content.length);
        const size = sizeWarnings(afterText, { tier, limit, personaNames, share: Number(settings().entryShare) || 0 });
        return `<div class="cu-muted">Card size: ≈${a.toLocaleString()} → ≈${size.tokens.toLocaleString()} tokens with the ticked changes (${tier} card${limit ? `, warning at ${limit.toLocaleString()}` : ''}).</div>${size.warnings.map(w => `<div class="cu-warn">${esc(w)}</div>`).join('')}`;
    };
    const render = () => {
        const picked = chosen();
        const after = applyOps(content, picked);
        const guard = saveGuard(picked);
        // Lines in one entry or section that say much the same, or a field label twice in one entry.
        const repeats = nearRepeats(cardAfter(content, picked), ignoreNames);
        const repeatWarnings = new Map();
        for (const r of repeats) {
            const text = r.kind === 'label'
                ? `"${r.label}:" appears twice in ${r.where}.`
                : `Says much the same as another line in ${r.where}: "${r.excerpt.slice(0, 160)}${r.excerpt.length > 160 ? '…' : ''}"`;
            for (const id of r.ops) {
                if (!repeatWarnings.has(id)) repeatWarnings.set(id, []);
                repeatWarnings.get(id).push(text);
            }
        }
        const repeatHead = repeats.length ? `<div class="cu-warn">${repeats.length} place${repeats.length === 1 ? '' : 's'} where two lines in one entry or section say much the same, or a field label appears twice (marked below).</div>` : '';
        // Every stance he stated must be in the Knows list of his entry, in his words.
        const stAll = missingStances(job.stances || [], after, personaNames);
        // (0.18.1) A stance from a day the chat no longer holds can't be quoted: listed apart, for adding by hand.
        const dueSet = new Set(job.stancesDue || job.stances || []);
        const stMissing = stAll.filter(x => dueSet.has(x));
        const stOld = stAll.filter(x => !dueSet.has(x));
        const stanceHead = stMissing.length || stOld.length ? `<div class="cu-conflicts">${stMissing.length ? `<div class="cu-warn"><b>His stances not on the card yet</b> (where he stands, or a term he set; add them to the Knows list of his entry, in his words):</div>${stMissing.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}` : ''}${stOld.length ? `<details><summary class="cu-muted">${stOld.length} more of his stances from days the chat no longer has messages for: nothing to quote, so no change adds them (add any you want by hand)</summary>${stOld.map(x => `<div class="cu-muted">• ${esc(x)}</div>`).join('')}</details>` : ''}</div>` : '';
        const order = outOfOrder(cardAfter(content, picked), job.dates);
        const lintHead = [
            guard.now.carried.length ? `<div class="cu-conflicts"><div class="cu-warn"><b>Lines already on the card that break a rule</b> (no ticked change fixes them; they stay as they are):</div>${guard.now.carried.map(x => `<div class="cu-warn">• line ${x.line} (${esc(x.label || 'top')}): ${esc(x.text.length > 140 ? `${x.text.slice(0, 140)}…` : x.text)} — ${esc(x.problem)}</div>`).join('')}</div>` : '',
            guard.now.listed.length ? `<div class="cu-conflicts"><div class="cu-muted"><b>Lines from the original card that break a rule</b> (the author's words: listed, never rewritten):</div>${guard.now.listed.map(x => `<div class="cu-muted">• line ${x.line} (${esc(x.label || 'top')}): ${esc(x.text.length > 140 ? `${x.text.slice(0, 140)}…` : x.text)} — ${esc(x.problem)}</div>`).join('')}</div>` : '',
        ].join('');
        let html = `${head}${stanceHead}${lintHead}<div class="cu-size">${sizeLine(after)}</div>${repeatHead}`;
        let group = null;
        items.forEach((it, i) => {
            const op = it.op;
            if (op.label !== group) {
                group = op.label;
                html += `<div class="cu-group">${esc(group || (Number.isInteger(op.index) ? 'top of the card' : 'could not be placed'))}</div>`;
            }
            const warnings = [];
            if (it.blocked) {
                for (const t of op.blocked && Array.isArray(op.blocked) ? op.blocked : []) warnings.push(t);
                for (const t of op.codeProblems || []) if (!warnings.includes(t)) warnings.push(t);
            }
            for (const f of (op.found || []).filter(x => x.text !== op.invalid)) warnings.push(`${it.editedAfterCheck ? '(checked before your edit) ' : ''}${FOUND_TEXT[f.kind] || f.kind}: ${f.text.slice(0, 300)}`);
            if (op.disputed) warnings.push(`The updater disagrees with the check: ${op.disputed.slice(0, 300)}`);
            for (const t of it.baseWarnings) if (!warnings.includes(t)) warnings.push(t);
            if (!it.blocked) for (const t of op.codeProblems || []) if (!warnings.includes(t)) warnings.push(t);
            const much = op.kind === 'canon' ? [] : opRepeats(op, after, ignoreNames);
            for (const r of much) warnings.push(`Much like ${r.where}: "${r.excerpt.slice(0, 160)}${r.excerpt.length > 160 ? '…' : ''}"`);
            for (const t of repeatWarnings.get(op.id) || []) if (!much.length || t.startsWith('"')) warnings.push(t);
            if (order.has(op.id) && !warnings.some(w => w.startsWith('Out of date order'))) warnings.push(order.get(op.id));
            if (op.dropRefused) warnings.push(`The fix step tried to drop this stance (${op.dropRefused.slice(0, 200)}). A stance he states is kept.`);
            const notes = [];
            if (it.blocked) notes.push('Blocked: it fails a check, so it can\'t be saved. Edit it below to fix it.');
            if (op.fixed && op.firstFound?.length) notes.push(`Fixed after the check${op.fixed === 2 ? ', in the second round' : ''} (${[...new Set(op.firstFound.map(f => FOUND_TEXT[f.kind] || f.kind))].join(', ').toLowerCase()}).`);
            if (op.source === 'stale') notes.push('Added after the check found the line no longer true.');
            if (op.source === 'sweep') notes.push('Found by the pass for lines that are no longer true.');
            if (op.source === 'dates') notes.push('Day label checked against the chat headers.');
            if (op.source === 'missing') notes.push('Added after the check found a notebook line the card didn\'t hold.');
            if (op.source === 'stance') notes.push('Added because a stance he stated wasn\'t on the card.');
            if (op.source === 'lint') notes.push('Rewritten because the line, already on the card, broke a rule.');
            if (op.source === 'before') notes.push(`Rewritten or removed: written before ${changeDay}, and something it rested on ended or changed.`);
            if (op.source === 'size') notes.push(op.keptLine ? `Cut for size: the card already says it: "${op.keptLine.slice(0, 160)}"` : 'Cut for size: a history beat nothing on the card or later in the story refers to.');
            if (op.source === 'gate') notes.push(op.gateKind === 'move' || op.gateKind === 'moved' ? 'Moved by the gate: the same line, word for word, in date order.' : `${op.reason || 'Cut by the gate.'} Only the flagged words are cut; untick it to keep the line as it was.`);
            if (op.source === 'portrait') notes.push(`Rewritten whole from the scenes: how ${card.title} is with ${ctx().name1 || 'the player character'} now.`);
            if (op.source === 'coherence') notes.push('From the final read of the whole card.');
            if (op.source === 'fill') notes.push(op.madeUp ? `Made up: the story is silent here, so this was written to fill the card. Only the quote check is skipped for it.${(op.madeUpFound || []).length ? ' The check found a problem with it (above), so it comes unticked: tick it to keep it.' : ''}` : `From the story: written by the fill step from the lines in its source.${(op.madeUpFound || []).length ? ' The check found a problem with it (above), so it comes unticked: tick it to keep it.' : ''}`);
            if (op.indentFit) notes.push('Indented like the first item of its list.');
            if (op.numberFit) notes.push('Kept the line\'s number.');
            if (op.coherence) notes.push(`Tidied in the final read of the card${op.coherence.reason ? `: ${op.coherence.reason}` : '.'}`);
            if (op.coherenceReverted) notes.push(`The final read's version failed a check, so this is the version from before it (${op.coherenceReverted}).`);
            const lockedNote = it.locked ? ' disabled' : '';
            const canEdit = !op.invalid && (op.type !== 'remove' || (op.source === 'gate' && op.gateKind !== 'move'));
            const editText = op.type === 'remove' ? String(op.oldLine ?? '') : op.result.join('\n');
            html += `<div class="cu-item${op.invalid ? ' cu-invalid' : ''}${it.blocked ? ' cu-blocked' : ''}">
                <label class="checkbox_label"><input type="checkbox" data-accept="${i}"${it.accept && !it.blocked ? ' checked' : ''}${op.invalid || it.blocked ? ' disabled' : ''}${lockedNote}><b>${it.blocked ? 'Blocked: ' : ''}${esc(opHead(op))}</b>${op.madeUp ? ' <span class="cu-badge cu-madeup">made up</span>' : op.type !== 'remove' && /#\d+/.test(op.sourceText || '') ? ' <span class="cu-badge cu-fromchat">from the chat</span>' : ''}</label>
                ${op.sourceText ? `<div class="cu-muted cu-source"><b>Source:</b> ${esc(op.sourceText)}</div>` : ''}
                ${op.reason && op.source !== 'gate' ? `<div class="cu-muted">${esc(op.reason)}</div>` : ''}
                ${notes.map(n => `<div class="cu-muted">${esc(n)}</div>`).join('')}
                ${warnings.map(w => `<div class="cu-warn">${esc(w)}</div>`).join('')}
                <div class="cu-diff">${op.invalid && !op.result?.length && op.type !== 'remove' ? `<div class="cu-add">${esc(op.text || '')}</div>` : opDiffHtml(op)}</div>
                ${canEdit ? `<details><summary>${op.type === 'remove' ? 'Keep it, rewritten' : 'Edit before saving'}</summary><textarea class="text_pole cu-edit" data-edit="${i}" rows="${Math.min(10, 2 + Math.ceil(editText.length / 90))}">${esc(editText)}</textarea>${it.editNote ? `<div class="cu-warn">${esc(it.editNote)}</div>` : ''}</details>` : ''}
            </div>`;
        });
        const saveHtml = guard.reasons.length
            ? `<div class="menu_button cu-save disabled" title="Something ticked fails a check.">Save blocked</div>`
            : '<div class="menu_button cu-save">Save ticked changes</div>';
        const guardHtml = guard.reasons.length ? `<div class="cu-conflicts"><div class="cu-warn"><b>Nothing that fails a check is saved:</b></div>${guard.reasons.map(r => `<div class="cu-warn">• ${esc(r)}</div>`).join('')}</div>` : '';
        html += `${guardHtml}<div class="cu-row cu-buttons">${saveHtml}<div class="menu_button cu-tick-all" title="Ticks every change that can be ticked (not blocked or unplaceable ones).">Tick all</div><div class="menu_button cu-untick-all">Untick all</div><div class="menu_button cu-mark" title="Saves nothing; next time the update starts after these log lines.">Mark log lines as done without saving</div><div class="menu_button cu-report" title="Saves the card as it will be, every change and why, and every model reply to a text file.">Save run report</div></div>${tail}`;
        block.html(html);
        block.find('[data-accept]').on('change', function () {
            const it = items[Number(this.dataset.accept)];
            if (it.locked || it.blocked) {
                this.checked = !!it.accept && !it.blocked;
                return;
            }
            it.accept = this.checked;
            render();
        });
        // (0.17.3) Tick or untick every change at once; blocked, locked and unplaceable ones stay as they are.
        const tickAll = (on) => {
            for (const it of items) if (!it.locked && !it.blocked && !it.op.invalid) it.accept = on;
            render();
        };
        block.find('.cu-tick-all').on('click', () => tickAll(true));
        block.find('.cu-untick-all').on('click', () => tickAll(false));
        block.find('[data-edit]').on('change', function () {
            const it = items[Number(this.dataset.edit)];
            const value = this.value.replace(/\s+$/, '');
            if (!value.trim()) return;
            const op = it.op;
            const prev = { type: op.type, result: op.result.slice(), text: op.text, find: op.find };
            if (op.type === 'remove') {
                if (value === String(op.oldLine ?? '').replace(/\s+$/, '')) return;
                op.type = 'edit';
                op.find = null;
            }
            op.result = value.split('\n');
            op.text = value;
            op.find = null;
            if (op.found?.length) it.editedAfterCheck = true;
            op.userEdited = true;
            // His edit replaces what the check read; the code checks run again on it.
            const wasGate = op.source === 'gate';
            if (wasGate) op.source = 'edited';
            delete op.blocked;
            op.found = [];
            codeCheck(job, [...chosen().filter(o => o !== op), op]);
            const problems = op.codeProblems || [];
            if (problems.length) {
                if (wasGate) {
                    Object.assign(op, prev);
                    op.source = 'gate';
                    it.editNote = `Your version still fails: ${problems[0]} The line stays removed.`;
                } else {
                    it.blocked = true;
                    it.accept = false;
                    it.editNote = `Still fails: ${problems[0]}`;
                }
            } else {
                it.blocked = false;
                it.accept = true;
                it.editNote = '';
            }
            it.baseWarnings = opWarnings({ ...op, find: null }, { personaNames, dates: job.dates, original: job.original, src: job.src, retold }).warnings;
            render();
        });
        block.find('.cu-save').on('click', () => {
            if (saveGuard(chosen()).reasons.length) return toastr.warning('Something ticked fails a check; it is listed above the buttons.', 'Card Updater');
            saveOps(card, content, items.filter(it => !it.blocked), job.storyDate, block, logInfo);
        });
        block.find('.cu-mark').on('click', async () => {
            await markDone();
            block.find('.cu-mark').replaceWith('<div class="cu-ok">Log lines marked as done. Nothing was saved.</div>');
        });
        block.find('.cu-report').on('click', () => downloadReport(job, result, parsed, items, logInfo));
    };
    render();
}

/** One line on how long the run's requests took, the slowest named (0.14.0). */
function requestsLine(job) {
    const calls = job.calls || [];
    if (!calls.length) return '';
    const secs = ms => `${Math.round((ms || 0) / 1000)} s`;
    const slow = calls.slice().sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 3).map(r => `${r.step} ${secs(r.ms)}`).join(', ');
    return `<div class="cu-muted">${calls.length} request${calls.length === 1 ? '' : 's'}; slowest: ${esc(slow)}. Time and tokens for each are in the run report.</div>`;
}

/** The requests of a run, one line each, for the run report (0.14.0). */
function requestsTable(job) {
    const t0 = job.started || (job.calls?.[0]?.at ?? Date.now());
    const rows = (job.calls || []).map((r) => {
        const m = r.meta || {};
        const u = m.usage || {};
        const reason = u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens;
        const tok = u.prompt_tokens !== undefined
            ? `${u.prompt_tokens} in${u.prompt_tokens_details?.cached_tokens ? ` (${u.prompt_tokens_details.cached_tokens} cached)` : ''}, ${u.completion_tokens} out${reason !== undefined ? ` (${reason} thinking)` : ''}${u.cost !== undefined ? `, $${Number(u.cost).toFixed(4)}` : ''}`
            : `≈${Math.round(r.inChars / 4)} in (from ${r.inChars} chars)`;
        return `${r.step}${r.retry ? ` [retry: ${r.retry}]` : ''} · starts +${Math.round((r.at - t0) / 1000)} s · ${Math.round((r.ms || 0) / 1000)} s · ${tok} · thinking ${m.reasoningChars ?? '?'} chars, reply ${m.contentChars ?? '?'} chars${m.provider ? ` · ${m.provider}` : ''}${m.finishReason ? ` · ${m.finishReason}` : ''}${r.error ? ` · ERROR: ${r.error}` : ''}`;
    });
    return rows;
}

/**
 * The run report (0.13.0): the card as it will be saved with the ticked changes, every change with whether it is
 * ticked, blocked or dropped and why, the log lines the run used, and every model reply, in one text file.
 */
function downloadReport(job, result, parsed, items, logInfo) {
    const picked = items.filter(it => it.accept && !it.op.invalid && !it.blocked).map(it => it.op);
    const after = applyOps(job.content, picked);
    const status = it => (it.op.invalid ? `NOT PLACED (${it.op.invalid})` : it.blocked ? 'BLOCKED' : it.locked ? 'TICKED (gate, locked)' : it.accept ? 'TICKED' : 'UNTICKED');
    const opText = (op) => {
        const out = [`${opHead(op)}${op.label ? ` · ${op.label}` : ''} · from: ${op.source || 'update'}`];
        if (op.type !== 'add' && op.oldLine !== undefined) out.push(`OLD: ${String(op.oldLine).trim()}`);
        if (op.type !== 'remove') out.push(`NEW: ${(op.result || []).join('\n     ')}`);
        if (op.sourceText) out.push(`SOURCE: ${op.sourceText.replace(/\n/g, '\n        ')}`);
        if (op.reason) out.push(`REASON: ${op.reason}`);
        for (const t of op.codeProblems || []) out.push(`PROBLEM: ${t}`);
        for (const f of op.found || []) out.push(`CHECK: ${FOUND_TEXT[f.kind] || f.kind}: ${f.text}`);
        if (op.dropped) out.push(`DROPPED: ${op.dropped}`);
        if (Array.isArray(op.blocked)) for (const t of op.blocked) out.push(`BLOCKED AT THE GATE: ${t}`);
        return out.join('\n');
    };
    const parts = [
        `CARD UPDATER ${VERSION} RUN REPORT`,
        `Card: ${job.card.title} · story date: ${job.storyDate} · made ${new Date().toISOString()}`,
        `Original known: ${job.authorKnown === false ? 'no (every line counts as carried over)' : 'yes'}`,
        `Gate: ${JSON.stringify(result.gate || {})}`,
        `Fix: ${JSON.stringify(result.fix || {})} · rounds: ${JSON.stringify(result.rounds || [])}`,
        `Cuts: ${JSON.stringify(result.cuts || {})}`,
        `Fill: ${JSON.stringify(result.fill || { ran: false })}`,
        `Run: ${Math.round((Date.now() - (job.started || Date.now())) / 1000)} s until this report, ${(job.calls || []).length} requests`,
        '',
        '===== REQUESTS (time and tokens each) =====',
        ...requestsTable(job),
        '',
        '===== CARD AS IT WILL BE SAVED (ticked changes) =====',
        after,
        '',
        '===== CHANGES =====',
        ...items.map(it => `[${status(it)}] ${opText(it.op)}`),
        '',
        `===== DROPPED (${result.dropped.length}) =====`,
        ...result.dropped.map(op => opText(op)),
        '',
        '===== LOG LINES USED =====',
        ...(logInfo?.newLines || job.log || []),
        '',
        '===== WHAT IS TRUE NOW (update) =====',
        ...(parsed.now || []),
        '',
        ...result.raws.flatMap(([label, text]) => [`===== MODEL REPLY: ${label} =====`, text, '']),
        '===== CARD BEFORE =====',
        job.content,
    ];
    const blob = new Blob([parts.join('\n')], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `CardUpdater_${String(job.card.title).replace(/[^\p{L}\p{N}]+/gu, '_')}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        URL.revokeObjectURL(a.href);
        a.remove();
    }, 1000);
}

async function saveOps(card, content, items, storyDate, block, logInfo) {
    const chosen = items.filter(it => it.accept && !it.op.invalid).map(it => it.op);
    if (!chosen.some(op => op.kind !== 'canon')) {
        toastr.info('Tick at least one change to save.', 'Card Updater');
        return;
    }
    if (card.virtual) return saveNewCard(card, content, chosen, storyDate, block, logInfo);
    try {
        const current = await readEntry(card.world, card.uid);
        const base = card.readText ?? content;
        if (current !== base) {
            toastr.warning(`${card.title} was changed since it was drafted. Draft it again.`, 'Card Updater');
            return;
        }
        // (0.16.0) A section created for this update that got nothing ticked is left out.
        const updated = finishCard(applyOps(content, chosen), { created: card.created || [] });
        await keepVersion(card, base, storyDate);
        await writeEntry(card.world, card.uid, updated);
        chatStore().saved[`${card.world}|${card.uid}`] = String(stringHash(updated));
        const log = logInfo ? getLog(logInfo.key) : null;
        if (log) log.applied = Math.max(log.applied || 0, logInfo.appliedTo);
        markSaved(`${card.world}|${card.uid}`, updated, storyDate);
        await ctx().saveMetadata();
        const n = chosen.filter(op => op.kind !== 'canon').length;
        block.find('.cu-save').replaceWith(`<div class="cu-ok">Saved ${n} change${n === 1 ? '' : 's'}. The previous version is kept under Versions.</div>`);
        block.find('.cu-mark').remove();
        block.find('.cu-item input, .cu-item textarea').prop('disabled', true);
        toastr.success(`${card.title} updated.`, 'Card Updater');
    } catch (err) {
        console.error(LOG, err);
        toastr.error(`Saving failed: ${err?.message || err}`, 'Card Updater');
    }
}

/**
 * (0.16.0) Saves a new character's card as a new lorebook entry, with the settings of a card already in that
 * lorebook. Its log moves to the new entry, so later updates continue from it.
 */
async function saveNewCard(card, content, chosen, storyDate, block, logInfo) {
    const c = ctx();
    try {
        const text = finishCard(applyOps(content, chosen), { all: true });
        if (!looksLikeCard(text)) toastr.warning('This doesn\'t look like a card to Card Slicer (it needs sections such as PERSONALITY and SPEECH AND VOICE).', 'Card Updater');
        const oldKey = `${card.world}|${card.uid}`;
        const uid = await createEntry(card.world, { comment: card.title, keys: card.keys || [card.title], content: text });
        const key = `${card.world}|${uid}`;
        const st = chatStore();
        if (st.logs[oldKey]) {
            st.logs[key] = st.logs[oldKey];
            delete st.logs[oldKey];
        }
        if (st.logs[key] && logInfo) st.logs[key].applied = Math.max(st.logs[key].applied || 0, logInfo.appliedTo);
        st.saved[key] = String(stringHash(text));
        markSaved(key, text, storyDate);
        await c.saveMetadata();
        card.uid = String(uid);
        card.virtual = false;
        const n = chosen.filter(op => op.kind !== 'canon').length;
        block.find('.cu-save').replaceWith(`<div class="cu-ok">Saved to ${esc(card.world)} as a new entry, "${esc(card.title)}" (${n} line${n === 1 ? '' : 's'}). Later updates continue from its log.</div>`);
        block.find('.cu-mark').remove();
        block.find('.cu-item input, .cu-item textarea').prop('disabled', true);
        toastr.success(`${card.title} added to ${card.world}.`, 'Card Updater');
    } catch (err) {
        console.error(LOG, err);
        toastr.error(`Saving failed: ${err?.message || err}`, 'Card Updater');
    }
}

// ---------------------------------------------------------------- new cards

/** (0.16.0) A person without a card, as the card the update pipeline starts from: a lead skeleton, not yet saved. */
function newCardTarget(person, world, worlds) {
    const c = ctx();
    const names = [...new Set([...(person.forms || [person.name]).flatMap(f => nameVariants(f)), person.name])];
    const keys = [...new Set([person.name, ...(person.forms || []), ...nameVariants(person.name)])];
    return {
        virtual: true, world, worlds, uid: `new:${person.name}`, title: person.name, names, keys, tokens: 0,
        skeleton: skeletonCard(person.name, c.name1 || ''),
    };
}

/** A lorebook entry with nothing in it, for a lorebook that has no card to copy settings from. */
const ENTRY_DEFAULTS = Object.freeze({
    key: [], keysecondary: [], comment: '', content: '', constant: false, vectorized: false, selective: true, selectiveLogic: 0,
    addMemo: true, order: 100, position: 0, disable: false, excludeRecursion: false, preventRecursion: false, delayUntilRecursion: false,
    probability: 100, useProbability: true, depth: 4, group: '', groupOverride: false, groupWeight: 100, scanDepth: null,
    caseSensitive: null, matchWholeWords: null, useGroupScoring: null, automationId: '', role: null, sticky: 0, cooldown: 0, delay: 0,
});

/** Adds an entry to a lorebook with the settings of a card already in it, so it triggers like the others. @returns {Promise<string>} its uid */
async function createEntry(world, { comment, keys, content }) {
    const c = ctx();
    const data = await c.loadWorldInfo(world);
    if (!data) throw new Error(`The lorebook ${world} could not be loaded.`);
    data.entries ||= {};
    const like = Object.values(data.entries).find(e => e && typeof e.content === 'string' && looksLikeCard(e.content));
    const uid = Math.max(-1, ...Object.keys(data.entries).map(Number).filter(Number.isFinite)) + 1;
    const entry = like ? structuredClone(like) : structuredClone(ENTRY_DEFAULTS);
    Object.assign(entry, { uid, key: keys, keysecondary: [], comment, content, disable: false, displayIndex: uid });
    data.entries[uid] = entry;
    await c.saveWorldInfo(world, data, true);
    try {
        c.reloadWorldInfoEditor?.(world, false);
    } catch { /* editor not open */ }
    return String(uid);
}

function logDetails(lines) {
    return `<details><summary>Log lines used (${lines.length})</summary><pre class="cu-pre">${esc(lines.join('\n'))}</pre></details>`;
}

function diffHtml(oldBody, newBody) {
    return lineDiff(oldBody, newBody).map((d) => {
        const cls = d.type === 'add' ? 'cu-add' : d.type === 'del' ? 'cu-del' : 'cu-same';
        const mark = d.type === 'add' ? '+ ' : d.type === 'del' ? '− ' : '  ';
        return `<div class="${cls}">${esc(mark + d.line)}</div>`;
    }).join('');
}

async function runTighten(card, kinds, s, block, status, signal, counter, includeOriginal = false) {
    const c = ctx();
    const started = Date.now();
    const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
    const content = await readEntry(card.world, card.uid);
    if (content === null) {
        block.html(`${cardHead(card)}<div class="cu-warn">Entry not found.</div>`);
        return;
    }
    const key = `${card.world}|${card.uid}`;
    const edited = await syncBaseline(key, content);
    const original = getOriginal(key);
    const ranges = updatableRanges(content, new Set(kinds));
    if (original === null && !includeOriginal) {
        block.html(`${cardHead(card)}<div class="cu-muted">This card hasn't been updated in this chat, so there are no added lines to tighten. Tick "also condense the original card" to tighten it anyway.</div>`);
        return;
    }
    const persona = personaEntryLines(content, nameVariants(c.name1 || ''));
    const exempt = new Set([...persona].map(i => content.split(/\r?\n/)[i].trim()));
    const marked = markNewLines(content, original, ranges, { also: persona });
    if (!marked.newLines && !includeOriginal) {
        block.html(`${cardHead(card)}${editedNote(edited)}<div class="cu-muted">The ticked sections have no lines added by updates, so there is nothing to tighten. Tick "also condense the original card" to tighten it anyway.</div>`);
        return;
    }
    const tokens = approxTokens(content.length);
    const tick = setInterval(() => status.text(`${card.title} (${counter}): tightening ${marked.newLines} added lines… ${elapsed()}`), 1000);
    status.text(`${card.title} (${counter}): tightening ${marked.newLines} added lines…`);
    let reply;
    try {
        reply = await sendWithRetry(s, tightenSystemPrompt(c.name1, { original: includeOriginal }), tightenUserPrompt({
            card: marked.text, title: card.title, sections: ranges.map(r => r.title), tokens, limit: cardTier(original ?? content, s.cardLimit).limit,
            days: storyDaysNote(storyDates(c.chat)),
        }), {
            signal,
            reasoning: s.updateThinking,
            model: s.updateModel,
            onProgress: ({ contentChars, reasoningChars }) => status.text(`${card.title} (${counter}): tightening… ${elapsed()} · thinking ${reasoningChars.toLocaleString()} chars · writing ${contentChars.toLocaleString()} chars`),
            onRetry: () => status.text(`${card.title} (${counter}): the model got stuck, trying once more…`),
        });
    } catch (err) {
        clearInterval(tick);
        console.error(LOG, err);
        block.html(`${cardHead(card, elapsed())}${errorHtml('Tightening failed', err, signal)}`);
        return;
    }
    clearInterval(tick);
    const parsed = parseReply(reply);
    for (const u of parsed.updates) u.text = stripNewMarks(u.text);
    await renderReview(card, content, ranges, parsed, '', block, elapsed, reply, null, { tighten: true, original: original ?? content, exempt, edited, status, counter, signal, s });
}

/** Runs the check pass over the proposed sections and attaches what it finds to them. */
async function checkDraft(card, content, items, logLines, opts) {
    const { s, status, counter, signal } = opts;
    if (!s?.checkDrafts || !items.length) return { ran: false };
    const c = ctx();
    status?.text(`${card.title} (${counter}): checking the draft…`);
    try {
        const reply = await sendWithRetry(s, checkSystemPrompt(c.name1, { tighten: !!opts.tighten }), checkUserPrompt({
            card: content, title: card.title, items, log: logLines,
        }), { signal, reasoning: s.checkThinking });
        const found = parseCheck(reply);
        if (found === null) return { ran: true, failed: 'The check reply could not be read.', raw: reply };
        const general = [];
        for (const f of found) {
            const target = items.find(it => it.title.toUpperCase() === f.section.toUpperCase())
                || items.find(it => f.section && it.title.toUpperCase().includes(f.section.toUpperCase()));
            if (target) (target.found ||= []).push(f);
            else general.push(f);
        }
        return { ran: true, general, raw: reply };
    } catch (err) {
        if (signal?.aborted) throw err;
        console.error(LOG, err);
        return { ran: true, failed: err?.message || String(err) };
    }
}

const FOUND_LABEL = { lost: 'Lost', unsupported: 'Not in the log', wrong: 'Wrong', twice: 'Said twice' };

async function renderReview(card, content, ranges, parsed, storyDate, block, took, rawReply, logInfo, opts = {}) {
    const tookText = () => (typeof took === 'function' ? took() : took);
    const lines = content.split(/\r?\n/);
    const items = [];
    const unplaced = [];
    for (const u of parsed.updates) {
        const r = matchRange(ranges, u.heading);
        if (!r) {
            unplaced.push(u.heading);
            continue;
        }
        if (items.some(x => x.range === r)) continue;
        const oldBody = rangeBody(lines, r);
        if (oldBody.trim() === u.text.trim()) continue;
        items.push({ range: r, kind: r.kind, title: r.title, reason: u.reason, oldBody, newBody: u.text, accept: r.kind !== 'personality' });
    }

    const conflicts = (parsed.conflicts || []).length
        ? `<div class="cu-conflicts"><div class="cu-warn"><b>Lines that may no longer be true</b> (fix these yourself, in the lorebook):</div>${parsed.conflicts.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>`
        : '';
    let head = cardHead(card, tookText()) + editedNote(opts.edited) + conflicts;
    const tail = `${logInfo ? logDetails(logInfo.newLines) : ''}<details><summary>Model reply</summary><pre class="cu-pre">${esc(rawReply)}</pre></details>`;
    if (!items.length && opts.tighten) {
        block.html(`${head}<div class="cu-muted">${parsed.none ? 'Nothing to cut.' : 'No usable changes in the reply.'}${unplaced.length ? ` Could not place: ${esc(unplaced.join(', '))}.` : ''}</div>${tail}`);
        return;
    }
    if (!items.length) {
        const why = parsed.none ? 'Nothing in the log changes this card.' : 'No usable changes in the reply.';
        block.html(`${head}<div class="cu-muted">${why}${unplaced.length ? ` Could not place: ${esc(unplaced.join(', '))}.` : ''}</div>
            <div class="cu-row cu-buttons"><div class="menu_button cu-mark">Mark these log lines as done</div></div>${tail}`);
        block.find('.cu-mark').on('click', async () => {
            const log = getLog(logInfo.key);
            if (log) log.applied = Math.max(log.applied || 0, logInfo.appliedTo);
            await ctx().saveMetadata();
            block.find('.cu-mark').replaceWith('<div class="cu-ok">Done. Next time only newer lines are used.</div>');
        });
        return;
    }

    // Tighten may only touch lines added in play; a change to an original line is flagged and left unticked.
    if (opts.tighten) {
        for (const it of items) {
            it.lost = lostOriginalLines(it.oldBody, it.newBody, opts.original, { exempt: opts.exempt });
            if (it.lost.length) it.accept = false;
        }
    }

    // A second look: what went missing, what isn't backed by the log, what is now said twice.
    let check = { ran: false };
    try {
        check = await checkDraft(card, content, items, logInfo?.newLines || [], opts);
    } catch {
        block.html(`${cardHead(card)}<div class="cu-warn">Cancelled.</div>`);
        return;
    }
    for (const it of items) {
        if ((it.found || []).some(f => f.kind !== 'twice')) it.accept = false;
    }
    const names = [...(card.names || []), ...(ctx().name1 ? [ctx().name1] : [])];
    const computeRepeats = () => {
        if (opts.tighten) return;
        const newCard = applyReplacements(content, items.map(it => ({ start: it.range.start, end: it.range.end, body: it.newBody })));
        for (const it of items) {
            const added = lineDiff(it.oldBody, it.newBody).filter(d => d.type === 'add' && d.line.trim()).map(d => d.line);
            it.repeats = findRepeats(newCard, added, names);
        }
    };
    computeRepeats();
    head = cardHead(card, tookText()) + editedNote(opts.edited) + conflicts;

    const canon = opts.tighten ? null : sectionRanges(content).find(r => r.kind === 'canon' && !r.inline);
    let canonItem = null;
    if (canon && storyDate) {
        const oldBody = rangeBody(lines, canon);
        const newBody = canonPointBody(oldBody, storyDate);
        if (newBody !== oldBody) canonItem = { range: canon, kind: 'canon', title: canon.title, reason: `Marks the card as updated to ${storyDate}.`, oldBody, newBody, accept: true };
    }
    const all = canonItem ? [...items, canonItem] : items;

    const sizeLine = () => {
        const chosen = all.filter(it => it.accept);
        const after = chosen.length ? applyReplacements(content, chosen.map(it => ({ start: it.range.start, end: it.range.end, body: it.newBody }))) : content;
        const { tier, limit } = cardTier(opts.original ?? content, settings().cardLimit);
        const a = approxTokens(content.length);
        const size = sizeWarnings(after, { tier, limit, personaNames: nameVariants(ctx().name1 || ''), share: Number(settings().entryShare) || 0 });
        return `<div class="cu-muted">Card size: ≈${a.toLocaleString()} → ≈${size.tokens.toLocaleString()} tokens with the ticked sections (${tier} card${limit ? `, warning at ${limit.toLocaleString()}` : ''}).</div>${size.warnings.map(w => `<div class="cu-warn">${esc(w)}</div>`).join('')}`;
    };
    const checkLine = !check.ran ? ''
        : check.failed ? `<div class="cu-warn">The check pass failed (${esc(check.failed)}), so read every section carefully.</div>`
            : (() => {
                const n = items.reduce((a, it) => a + (it.found || []).length, 0) + (check.general || []).length;
                const general = (check.general || []).map(f => `<div class="cu-warn">${esc(FOUND_LABEL[f.kind])}${f.section ? ` (${esc(f.section)})` : ''}: ${esc(f.text.slice(0, 300))}</div>`).join('');
                return `<div class="${n ? 'cu-warn' : 'cu-ok'}">Check pass: ${n ? `${n} problem${n === 1 ? '' : 's'} found. Sections with something lost, unsupported or wrong come unticked.` : 'no problems found.'}</div>${general}`;
            })();
    const checkTail = check.raw ? `<details><summary>Check reply</summary><pre class="cu-pre">${esc(check.raw)}</pre></details>` : '';
    const render = () => {
        let html = `${head}${checkLine}<div class="cu-size">${sizeLine()}</div>`;
        if (unplaced.length) html += `<div class="cu-warn">Could not place: ${esc(unplaced.join(', '))}.</div>`;
        all.forEach((it, i) => {
            const warnings = it.kind === 'canon' ? [] : checkUpdate(it.kind, it.oldBody, it.newBody);
            if (it.lost?.length) warnings.unshift(`Changes ${it.lost.length} line${it.lost.length === 1 ? '' : 's'} from the original card, which Tighten should leave alone: "${it.lost[0].slice(0, 80)}${it.lost[0].length > 80 ? '…' : ''}"`);
            for (const f of it.found || []) warnings.unshift(`${it.editedAfterCheck ? '(checked before your edit) ' : ''}${FOUND_LABEL[f.kind]}: ${f.text.slice(0, 300)}`);
            for (const r of it.repeats || []) warnings.push(`Much like a line in ${r.where}: "${r.other.slice(0, 120)}${r.other.length > 120 ? '…' : ''}"`);
            html += `<div class="cu-item">
                <label class="checkbox_label"><input type="checkbox" data-accept="${i}"${it.accept ? ' checked' : ''}><b>${esc(it.title)}</b></label>
                ${it.reason ? `<div class="cu-muted">${esc(it.reason)}</div>` : ''}
                ${warnings.map(w => `<div class="cu-warn">${esc(w)}</div>`).join('')}
                <div class="cu-diff">${diffHtml(it.oldBody, it.newBody)}</div>
                <details><summary>Edit before saving</summary><textarea class="text_pole cu-edit" data-edit="${i}" rows="10">${esc(it.newBody)}</textarea></details>
            </div>`;
        });
        html += `<div class="cu-row cu-buttons"><div class="menu_button cu-save">Save ticked sections</div></div>${tail}${checkTail}`;
        block.html(html);
        block.find('[data-accept]').on('change', function () {
            all[Number(this.dataset.accept)].accept = this.checked;
            block.find('.cu-size').html(sizeLine());
        });
        block.find('[data-edit]').on('change', function () {
            const it = all[Number(this.dataset.edit)];
            it.newBody = this.value.replace(/\s+$/, '');
            if (it.found?.length) it.editedAfterCheck = true;
            if (opts.tighten) it.lost = lostOriginalLines(it.oldBody, it.newBody, opts.original, { exempt: opts.exempt });
            computeRepeats();
            render();
        });
        block.find('.cu-save').on('click', () => saveReview(card, content, all, storyDate, block, logInfo));
    };
    render();
}

async function saveReview(card, content, items, storyDate, block, logInfo) {
    const chosen = items.filter(it => it.accept);
    if (!chosen.length || chosen.every(it => it.kind === 'canon')) {
        toastr.info('Tick at least one section to save.', 'Card Updater');
        return;
    }
    try {
        const current = await readEntry(card.world, card.uid);
        if (current !== content) {
            toastr.warning(`${card.title} was changed since it was drafted. Draft it again.`, 'Card Updater');
            return;
        }
        const updated = applyReplacements(content, chosen.map(it => ({ start: it.range.start, end: it.range.end, body: it.newBody })));
        await keepVersion(card, content, storyDate);
        await writeEntry(card.world, card.uid, updated);
        chatStore().saved[`${card.world}|${card.uid}`] = String(stringHash(updated));
        await ctx().saveMetadata();
        const log = logInfo ? getLog(logInfo.key) : null;
        if (log) {
            log.applied = Math.max(log.applied || 0, logInfo.appliedTo);
            await ctx().saveMetadata();
        }
        block.find('.cu-save').replaceWith(`<div class="cu-ok">Saved ${chosen.length} section${chosen.length === 1 ? '' : 's'}. The previous version is kept under Versions.</div>`);
        block.find('.cu-item input, .cu-item textarea').prop('disabled', true);
        toastr.success(`${card.title} updated.`, 'Card Updater');
    } catch (err) {
        console.error(LOG, err);
        toastr.error(`Saving failed: ${err?.message || err}`, 'Card Updater');
    }
}

// ---------------------------------------------------------------- versions window

async function openVersions() {
    const c = ctx();
    if (!c.chat?.length) return toastr.info('Open a chat first.', 'Card Updater');
    const store = versionStore();
    const keys = Object.keys(store).filter(k => store[k]?.length);
    const root = $('<div class="card-updater-window"><h3>Card versions kept in this chat</h3><div class="cu-list"></div></div>');
    const render = () => {
        if (!keys.length) {
            root.find('.cu-list').html('<div class="cu-muted">No updates saved in this chat yet.</div>');
            return;
        }
        let html = '';
        for (const key of keys) {
            const list = store[key];
            html += `<div class="cu-group">${esc(list[0].title)} <span class="cu-muted">${esc(list[0].world)}</span></div>`;
            list.forEach((v, i) => {
                const when = new Date(v.at).toLocaleString();
                html += `<div class="cu-version"><span>Before the ${v.restored ? 'restore' : 'update'} on ${esc(when)}${v.storyDate ? ` (story: ${esc(v.storyDate)})` : ''}</span>
                    <div class="menu_button cu-restore" data-key="${esc(key)}" data-i="${i}">Restore</div>
                    <details><summary>Show</summary><pre class="cu-pre">${esc(v.content)}</pre></details></div>`;
            });
        }
        root.find('.cu-list').html(html);
        root.find('.cu-restore').on('click', async function () {
            const v = store[this.dataset.key]?.[Number(this.dataset.i)];
            if (!v) return;
            try {
                const current = await readEntry(v.world, v.uid);
                if (current === null) throw new Error('The entry is no longer in the lorebook.');
                await keepVersion({ world: v.world, uid: v.uid, title: v.title }, current, '', { restored: true });
                await writeEntry(v.world, v.uid, v.content);
                chatStore().saved[this.dataset.key] = String(stringHash(v.content));
                await ctx().saveMetadata();
                toastr.success(`${v.title} restored. The version it replaced is kept too.`, 'Card Updater');
                render();
            } catch (err) {
                toastr.error(`Restore failed: ${err?.message || err}`, 'Card Updater');
            }
        });
    };
    render();
    await new c.Popup(root, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true, leftAlign: true }).show();
}

// ---------------------------------------------------------------- settings panel

function thinkingOptions() {
    return THINKING_LEVELS.map(v => `<option value="${v}">${v.charAt(0).toUpperCase()}${v.slice(1)}</option>`).join('');
}

function settingsHtml() {
    return `
<div id="card_updater_settings" class="card-updater">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>Card Updater <span class="cu-muted">v${VERSION}</span></b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="cu-row cu-buttons">
        <div id="cu_open" class="menu_button">Update cards…</div>
        <div id="cu_versions" class="menu_button">Versions…</div>
      </div>
      <label for="cu_source">Connection source</label>
      <select id="cu_source" class="text_pole">
        <option value="openai">OpenAI Compatible (direct)</option>
        <option value="profile">Connection Profile</option>
        <option value="chat">The chat's connection</option>
      </select>
      <div class="cu-source" data-for="openai">
        <label for="cu_url">Endpoint URL</label>
        <input id="cu_url" class="text_pole" type="text" placeholder="https://openrouter.ai/api/v1/chat/completions">
        <label for="cu_key">API Key</label>
        <input id="cu_key" class="text_pole" type="password" autocomplete="off">
        <label for="cu_model">Model name</label>
        <input id="cu_model" class="text_pole" type="text" placeholder="z-ai/glm-5.3">
        <div class="cu-grid">
          <label for="cu_max">Max tokens</label><input id="cu_max" class="text_pole" type="number" min="0" step="1000">
          <label for="cu_temp">Temperature</label><input id="cu_temp" class="text_pole" type="number" min="0" max="2" step="0.05">
        </div>
        <div class="cu-grid">
          <label for="cu_think_log" title="Sent as reasoning effort (OpenRouter's format). Thinking is never turned off. Test connection uses this level.">Thinking while reading the story</label>
          <select id="cu_think_log" class="text_pole">${thinkingOptions()}</select>
          <label for="cu_think_update" title="Sent as reasoning effort (OpenRouter's format). Thinking is never turned off.">Thinking while updating the card</label>
          <select id="cu_think_update" class="text_pole">${thinkingOptions()}</select>
          <label for="cu_think_check" title="The check pass looks for lost facts, unsupported lines and repeats.">Thinking while checking a draft</label>
          <select id="cu_think_check" class="text_pole">${thinkingOptions()}</select>
        </div>
        <label for="cu_body" title="Added to every request, last, so it can add or replace any field, like SillyTavern's Include Body Parameters. YAML or JSON. A field set to null is left out of the request (reasoning: null drops the thinking effort).">Extra body parameters (YAML or JSON)</label>
        <textarea id="cu_body" class="text_pole" rows="2" placeholder="thinking: {type: enabled}"></textarea>
        <div id="cu_body_error" class="cu-warn" style="display:none"></div>
        <label class="checkbox_label" title="Sends provider.sort: throughput, so OpenRouter picks the provider that writes fastest. Extra body parameters can still add an ignore list."><input type="checkbox" id="cu_fastest"><span>OpenRouter: fastest provider first</span></label>
        <label class="checkbox_label" title="For testing changes cheaply: every request is capped at 8,000 tokens, thinking included, and the first one that hits the cap stops the run and shows the end of its thinking."><input type="checkbox" id="cu_test_mode"><span>Test mode (8,000-token cap per step; stop at the first cap)</span></label>
        <label for="cu_cards_at_once" title="How many ticked cards are drafted side by side.">Cards drafted at the same time</label>
        <input id="cu_cards_at_once" class="text_pole" type="number" min="1" max="6" step="1">
        <label for="cu_update_model">Model for updating and tightening (empty = same as above)</label>
        <input id="cu_update_model" class="text_pole" type="text" placeholder="z-ai/glm-5.3">
        <label class="checkbox_label"><input type="checkbox" id="cu_check"><span>Check each draft (one more request per card)</span></label>
        <label class="checkbox_label" title="After the update, the updating model goes through every line of the card against what is true now and writes a change for each line that no longer is. Changes in sections you didn't tick come unticked."><input type="checkbox" id="cu_sweep"><span>Look for lines that are no longer true (one more request per card)</span></label>
        <label class="checkbox_label" title="Changes the check flags, and lines it finds no longer true, go back to the updating model once, and the fixes are checked again."><input type="checkbox" id="cu_fix"><span>Fix what the check finds (up to two more requests)</span></label>
        <label class="checkbox_label" title="The lines that say how the character is with your persona (their entry's Now, Wants, Hides and Speech, and the lines in Identity, Personality, Speech and Intimacy that name you) are rewritten whole from the chat itself, as a description, instead of patched clause by clause."><input type="checkbox" id="cu_portrait"><span>Rewrite how they are with you from the chat (one more request per card)</span></label>
        <label class="checkbox_label" title="The updating model reads the whole card as it will be after the changes and fixes splices, lines that clash, leftovers and repeats."><input type="checkbox" id="cu_coherence"><span>Read the whole card at the end (one more request per card)</span></label>
        <div class="cu-row cu-buttons">
          <div id="cu_copy_sc" class="menu_button">Copy from Summaryception</div>
          <div id="cu_test" class="menu_button">Test connection</div>
        </div>
        <div class="cu-muted">Sends only the card, the story and the update instructions. Local servers need <code>enableCorsProxy: true</code> in config.yaml; cloud APIs like OpenRouter work without it.</div>
      </div>
      <div class="cu-source" data-for="profile">
        <label for="cu_profile">Connection Profile</label>
        <select id="cu_profile" class="text_pole"></select>
        <div class="cu-row cu-buttons"><div id="cu_test_profile" class="menu_button">Test connection</div></div>
      </div>
      <div class="cu-source" data-for="chat">
        <div class="cu-muted">Uses the chat's model and sampler settings, without your preset's prompts.</div>
      </div>
      <div class="cu-grid">
        <label for="cu_limit" title="Warning only: nothing is cut. A card counts as minor (700) or supporting (1800) from its size before its first update; anything larger is a lead and gets a warning past this. The template's 5000 for a lead is a minimum, not a ceiling.">Lead card warning at (tokens, 0 = none)</label>
        <input id="cu_limit" class="text_pole" type="number" min="0" step="500">
        <label for="cu_share" title="Warning only: the entry for your persona under RELATIONSHIPS gets a warning when it passes this share of the card's limit.">Persona entry warning at (% of the card's limit)</label>
        <input id="cu_share" class="text_pole" type="number" min="0" max="100" step="5">
        <label for="cu_first" title="Only for a chat with no Summaryception summary: how many of the newest messages a card's first run reads. 0 reads the whole chat.">First run without a summary: newest messages read (0 = all)</label>
        <input id="cu_first" class="text_pole" type="number" min="0" step="50">
      </div>
      <div id="cu_test_result" class="cu-muted"></div>
    </div>
  </div>
</div>`;
}

function showSource(source) {
    $('#card_updater_settings .cu-source').each(function () {
        $(this).toggle(this.dataset.for === source);
    });
}

function fillDirectFields(s) {
    $('#cu_url').val(s.apiUrl);
    $('#cu_key').val(s.apiKey);
    $('#cu_model').val(s.apiModel);
    $('#cu_max').val(s.maxTokens);
}

function bindSettings() {
    const c = ctx();
    const s = settings();

    if (!s.copiedFromSummaryception && !s.apiUrl) {
        const sc = summaryceptionConnection();
        if (sc) {
            Object.assign(s, { apiUrl: sc.apiUrl, apiKey: sc.apiKey, apiModel: sc.apiModel, maxTokens: sc.maxTokens || s.maxTokens });
            s.copiedFromSummaryception = true;
            save();
        }
    }

    $('#cu_source').val(s.source).on('change', function () {
        s.source = this.value;
        showSource(s.source);
        save();
    });
    showSource(s.source);
    fillDirectFields(s);
    $('#cu_url').on('input', function () { s.apiUrl = this.value.trim(); save(); });
    $('#cu_key').on('input', function () { s.apiKey = this.value.trim(); save(); });
    $('#cu_model').on('input', function () { s.apiModel = this.value.trim(); save(); });
    $('#cu_max').on('input', function () { s.maxTokens = Math.max(0, parseInt(this.value, 10) || 0); save(); });
    $('#cu_think_log').val(s.logThinking).on('change', function () { s.logThinking = this.value; save(); });
    $('#cu_think_update').val(s.updateThinking).on('change', function () { s.updateThinking = this.value; save(); });
    $('#cu_think_check').val(s.checkThinking).on('change', function () { s.checkThinking = this.value; save(); });
    $('#cu_update_model').val(s.updateModel).on('input', function () { s.updateModel = this.value.trim(); save(); });
    $('#cu_check').prop('checked', !!s.checkDrafts).on('change', function () { s.checkDrafts = !!this.checked; save(); });
    $('#cu_fastest').prop('checked', s.fastestProvider !== false).on('change', function () { s.fastestProvider = !!this.checked; save(); });
    $('#cu_test_mode').prop('checked', !!s.testMode).on('change', function () { s.testMode = !!this.checked; save(); });
    $('#cu_cards_at_once').val(Number(s.cardsAtOnce) || 3).on('input', function () { s.cardsAtOnce = Math.max(1, Math.min(6, Number(this.value) || 1)); save(); });
    $('#cu_fix').prop('checked', !!s.fixDrafts).on('change', function () { s.fixDrafts = !!this.checked; save(); });
    $('#cu_sweep').prop('checked', !!s.sweepDrafts).on('change', function () { s.sweepDrafts = !!this.checked; save(); });
    $('#cu_portrait').prop('checked', !!s.portraitDrafts).on('change', function () { s.portraitDrafts = !!this.checked; save(); });
    $('#cu_coherence').prop('checked', !!s.coherenceDrafts).on('change', function () { s.coherenceDrafts = !!this.checked; save(); });
    $('#cu_temp').val(s.temperature).on('input', function () { const v = parseFloat(this.value); s.temperature = Number.isFinite(v) ? v : 0.5; save(); });
    $('#cu_limit').val(s.cardLimit).on('input', function () { s.cardLimit = Math.max(0, parseInt(this.value, 10) || 0); save(); });
    $('#cu_share').val(s.entryShare).on('input', function () { s.entryShare = Math.min(100, Math.max(0, parseInt(this.value, 10) || 0)); save(); });
    const showBodyError = () => {
        const { error } = parseBodyParams(s.bodyParams);
        $('#cu_body_error').text(error).toggle(!!error);
    };
    $('#cu_body').val(s.bodyParams || '').on('input', function () { s.bodyParams = this.value; showBodyError(); save(); });
    showBodyError();
    $('#cu_first').val(s.firstRunMessages).on('input', function () { s.firstRunMessages = Math.max(0, parseInt(this.value, 10) || 0); save(); });

    $('#cu_copy_sc').on('click', () => {
        const sc = summaryceptionConnection();
        if (!sc) return toastr.info('Summaryception has no OpenAI-compatible connection saved.', 'Card Updater');
        Object.assign(s, { apiUrl: sc.apiUrl, apiKey: sc.apiKey, apiModel: sc.apiModel, maxTokens: sc.maxTokens || s.maxTokens });
        fillDirectFields(s);
        save();
        toastr.success('Copied. Change the model if you want a stronger one for card updates.', 'Card Updater');
    });
    const runTest = async () => {
        $('#cu_test_result').text('Testing…');
        try {
            const reply = await testConnection(s);
            $('#cu_test_result').text(`Connected. Reply: "${reply}"`);
        } catch (err) {
            $('#cu_test_result').text(`Failed: ${err?.message || err}`);
        }
    };
    $('#cu_test, #cu_test_profile').on('click', runTest);

    try {
        c.ConnectionManagerRequestService.handleDropdown('#cu_profile', s.profileId, (profile) => {
            s.profileId = profile?.id || '';
            save();
        });
    } catch (err) {
        $('#cu_profile').replaceWith('<div class="cu-muted">Connection Profiles are not available (the Connection Manager extension is off).</div>');
    }

    $('#cu_open').on('click', () => openUpdater().catch(err => {
        console.error(LOG, err);
        toastr.error(String(err?.message || err), 'Card Updater');
    }));
    $('#cu_versions').on('click', () => openVersions().catch(err => {
        console.error(LOG, err);
        toastr.error(String(err?.message || err), 'Card Updater');
    }));
}

jQuery(() => {
    settings();
    $('#extensions_settings2').append(settingsHtml());
    bindSettings();
    console.log(LOG, 'loaded');
});
