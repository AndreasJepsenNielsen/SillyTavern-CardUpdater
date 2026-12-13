// Card Updater for SillyTavern.
// Drafts updates to character cards from what has happened in the chat, as a list of changes to single lines.
// Each change is checked against the story and can be ticked on its own; the previous version is kept in the chat.

import { looksLikeCard, nameVariants, titleCase, mentionsAny, stringHash } from './cardparse.js';
import {
    UPDATABLE, updatableRanges, sectionRanges, rangeBody, applyReplacements, canonPointBody, storyItems, filterForCharacter,
    chunkItems, trackerLines, storyDateFrom, logSystemPrompt, logUserPrompt, parseLog, systemPrompt, userPrompt, parseReply,
    matchRange, lineDiff, checkUpdate, markNewLines, stripNewMarks, lostOriginalLines, tightenSystemPrompt, tightenUserPrompt,
    checkSystemPrompt, checkUserPrompt, parseCheck, findRepeats, lineLabels,
    numberCard, sectionSpans, parseOps, resolveOps, applyOps, normalizeLogLines, opsCheckSystemPrompt, opsCheckUserPrompt,
    parseOpsCheck, fixSystemPrompt, fixUserPrompt, opWarnings, opRepeats, wordDiff, nearRepeats, cardTier, sizeWarnings, originalLineSet, checkLogLines, retellings, unreferencedHistory,
    storyDates, storyDaysNote, editableRanges, sweepSystemPrompt, sweepUserPrompt, personaEntryLines, dayLabelOps, notebookLines,
    canonOp, uncardedPeople, spokenLines, cardOutline, newCardSystemPrompt, newCardUserPrompt, newCardCheckSystemPrompt,
    newCardCheckUserPrompt, parseCardCheck, newCardFixUserPrompt, parseNewCard, newCardWarnings,
    portraitTargets, sceneText, portraitSystemPrompt, portraitUserPrompt, cardAfter, numberAfter, coherenceSystemPrompt,
    coherenceUserPrompt, applyCoherence, canonStamp, dayOf, firstMessageOfDay, keepLogBefore, readStart,
    stanceLines, missingStances, isStanceItem, linesToTest, parseHolds, outOfOrder,
    cardLint, relatedLines, sizeCandidates, cutSystemPrompt, cutUserPrompt, parseCuts, verifyCuts, changeDayOf, holdsVerified,
} from './updater.js';
import { CARD_TEMPLATE } from './template.js';
import { send, testConnection, summaryceptionConnection, ModelError, THINKING_LEVELS, parseBodyParams } from './connection.js';

const MODULE = 'cardUpdater';
const VERSION = '0.12.3'; // keep in step with manifest.json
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
    cardTemplate: '', // template for new cards; empty = the built-in v12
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
    if (known) st.originals[key] = current;
    st.saved[key] = h;
    await ctx().saveMetadata();
    return known;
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
    const { items, end } = storyItems(c.chat, c.chatMetadata?.summaryception, { userName: c.name1, since, firstRunMessages: Number(s.firstRunMessages) || 0 });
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
async function sendWithRetry(s, system, user, opts) {
    try {
        return await send(s, system, user, opts);
    } catch (err) {
        if (opts.signal?.aborted || !(err instanceof ModelError) || !err.retryable) throw err;
        console.warn(LOG, 'retrying after:', err.message);
        if (opts.onRetry) opts.onRetry(err);
        return await send(s, system, user, opts);
    }
}

function errorHtml(prefix, err, signal) {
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
            <div class="cu-muted">People who speak on screen or have an NPC agenda row, with no card in the lorebook above. A new card is written from the story only (nothing invented), checked, and saved as a new entry with the same lorebook settings as your other cards.</div>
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
        for (let i = 0; i < chosen.length; i++) {
            if (stopAfter || abort.signal.aborted) break;
            const block = $('<div class="cu-result"></div>').appendTo(root.find('.cu-results'));
            await runNewCard(chosen[i], worlds, cards, s, block, root.find('.cu-status'), abort.signal, `${i + 1}/${chosen.length}`);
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
        for (let i = 0; i < chosen.length; i++) {
            if (stopAfter || abort.signal.aborted) break;
            const block = $('<div class="cu-result"></div>').appendTo(root.find('.cu-results'));
            const counter = `${i + 1}/${chosen.length}`;
            if (tighten) await runTighten(chosen[i], kinds, s, block, root.find('.cu-status'), abort.signal, counter, root.find('.cu-original-box').prop('checked'));
            else await runCard(chosen[i], kinds, doRead, s, block, root.find('.cu-status'), abort.signal, counter, doRelog);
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

async function runCard(card, kinds, read, s, block, status, signal, counter, relog = false) {
    const c = ctx();
    const started = Date.now();
    const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
    const content = await readEntry(card.world, card.uid);
    if (content === null) {
        block.html(`${cardHead(card)}<div class="cu-warn">Entry not found.</div>`);
        return;
    }
    const ranges = updatableRanges(content, new Set(kinds));
    if (!ranges.length) {
        block.html(`${cardHead(card)}<div class="cu-muted">This card has none of the ticked sections.</div>`);
        return;
    }
    const edited = await syncBaseline(`${card.world}|${card.uid}`, content);

    // Step 1: read the new part of the story into the character's log.
    const plan = planCard(card, { ...read, stamp: canonStamp(content) });
    const log = plan.log ? structuredClone(plan.log) : { coveredTo: null, lines: [], applied: 0 };
    if (plan.chunks.length) {
        let done = 0;
        const show = () => status.text(`${card.title} (${counter}): reading the story, ${done} of ${plan.chunks.length} part${plan.chunks.length === 1 ? '' : 's'} done… ${elapsed()}`);
        show();
        const tick = setInterval(show, 1000);
        const sys = logSystemPrompt(card.title, c.name1);
        const tasks = plan.chunks.map(chunk => async () => {
            const firstMsg = chunk.items.find(x => x.kind === 'message' || x.from >= 0);
            const lastDate = firstMsg && firstMsg.from > 0 ? storyDateFrom(c.chat, firstMsg.from - 1) : '';
            const reply = await sendWithRetry(s, sys, logUserPrompt({ name: card.title, names: card.names, text: chunk.text, lastDate }), { signal, reasoning: s.logThinking });
            done++;
            return checkLogLines(parseLog(reply), chunk.items);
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
    const original = originalLineSet(originalText);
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
        tier, original,
    };
    // Where he stands, or a term he set, in his words: every one must end up in the Knows list of his entry.
    job.stances = stanceLines(job.log);
    // The whole log kept for this card, for telling whether a later scene calls back to a history beat.
    job.logAll = log.lines.slice();
    const progress = what => ({ contentChars, reasoningChars }) => status.text(`${card.title} (${counter}): ${what}… ${elapsed()} · thinking ${reasoningChars.toLocaleString()} chars · writing ${contentChars.toLocaleString()} chars`);
    status.text(`${card.title} (${counter}): updating the card from ${job.log.length} log lines…`);
    let reply;
    try {
        reply = await sendWithRetry(s, systemPrompt(c.name1, { portrait: portraitOn }), userPrompt({
            card: job.numbered, title: card.title, sections: job.sections, log: job.log,
            trackers: job.trackers, storyDate: job.storyDate, tokens: job.tokens, limit: job.limit, days: job.days, notebook: job.notebook,
        }), {
            signal,
            reasoning: s.updateThinking,
            model: s.updateModel,
            onProgress: progress('updating the card'),
            onRetry: () => status.text(`${card.title} (${counter}): the model got stuck, trying once more…`),
        });
    } catch (err) {
        console.error(LOG, err);
        block.html(`${cardHead(card, elapsed())}${errorHtml('Updating the card failed', err, signal)}<div class="cu-muted">The log is saved, so the next run goes straight to this step.</div>${logDetails(newLines)}`);
        return;
    }
    const parsed = parseOps(reply);
    // What a change's <source> may quote: the log, the notebook, the tracker rows and the update's own "true now" lines.
    job.src = { log: job.log, extra: [...job.notebook, ...String(job.trackers || '').split('\n').filter(Boolean), ...parsed.now], chat: c.chat };
    let ops = resolveOps(content, parsed.ops.map((o, k) => ({ ...o, id: k + 1, source: 'update' })), ranges, { dates });
    const raws = [['Model reply', reply]];

    // Step 2b: every line of the card against what is true now; a change for each line that no longer is.
    let sweep = { ran: false };
    if (s.sweepDrafts && (ops.length || parsed.now.length)) {
        status.text(`${card.title} (${counter}): looking for lines that are no longer true…`);
        // When something ended or changed, the lines that may rest on it are answered one by one.
        const toTest = linesToTest(content, { now: parsed.now, ops: ops.filter(o => !o.invalid), skip: portraitOn ? targetIdx : null });
        try {
            const sweepReply = await sendWithRetry(s, sweepSystemPrompt(c.name1, { portrait: portraitOn }), sweepUserPrompt({
                card: job.numbered, title: card.title, sections: job.sections, now: parsed.now, log: job.log,
                trackers: job.trackers, storyDate: job.storyDate, ops: ops.filter(o => !o.invalid),
                tokens: job.tokens, limit: job.limit, days: job.days, notebook: job.notebook, toTest,
            }), {
                signal,
                reasoning: s.updateThinking,
                model: s.updateModel,
                onProgress: progress('looking for lines that are no longer true'),
                onRetry: () => status.text(`${card.title} (${counter}): the model got stuck, trying once more…`),
            });
            raws.push(['Reply for lines no longer true', sweepReply]);
            const found = parseOps(sweepReply);
            const first = ops.length;
            ops = resolveOps(content, [...ops, ...found.ops.map((o, k) => ({ ...o, id: first + k + 1, source: 'sweep' }))], ranges, { dates });
            sweep = { ran: true, changes: found.ops.length, toTest, holds: parseHolds(sweepReply) };
            job.toTest = toTest;
            job.sweepHolds = sweep.holds;
            job.changeDay = changeDayOf({ now: parsed.now, ops: ops.filter(o => !o.invalid), log: job.log });
        } catch (err) {
            if (signal?.aborted) {
                block.html(`${cardHead(card, elapsed())}<div class="cu-warn">Cancelled.</div>`);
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
        status.text(`${card.title} (${counter}): rewriting how ${card.title} is with ${c.name1 || 'the player'}…`);
        const scenes = sceneText(c.chat, card.names, { from: Number.isInteger(plan.scenesFrom) ? plan.scenesFrom : 0, userName: c.name1, maxChars: SCENE_CHARS });
        try {
            const portraitReply = await sendWithRetry(s, portraitSystemPrompt(c.name1), portraitUserPrompt({
                card: job.numbered, title: card.title, entry: targets.entry, targets, scenes: scenes.text, cut: scenes.cut, log: job.log,
                ops: ops.filter(o => !o.invalid && (o.type === 'add' || !targetIdx.has(o.index))), storyDate: job.storyDate, days: job.days, notebook: job.notebook,
            }), {
                signal,
                reasoning: s.updateThinking,
                model: s.updateModel,
                onProgress: progress(`rewriting how ${card.title} is with ${c.name1 || 'the player'}`),
                onRetry: () => status.text(`${card.title} (${counter}): the model got stuck, trying once more…`),
            });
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
                    again = await sendWithRetry(s, portraitSystemPrompt(c.name1), portraitUserPrompt({
                    card: job.numbered, title: card.title, entry: targets.entry, targets, scenes: scenes.text, cut: scenes.cut, log: job.log,
                    ops: ops.filter(o => !o.invalid && (o.type === 'add' || !targetIdx.has(o.index))), storyDate: job.storyDate, days: job.days, notebook: job.notebook,
                    problems: flaggedP.map(x => ({ line: x.o.line, text: x.o.result.join(' '), problems: x.w.problems })),
                }), { signal, reasoning: s.updateThinking, model: s.updateModel, onProgress: progress('fixing the rewritten lines') });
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
                block.html(`${cardHead(card, elapsed())}<div class="cu-warn">Cancelled.</div>`);
                return;
            }
            console.error(LOG, err);
            portrait = { ran: true, failed: err?.message || String(err) };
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
    result.dropped.push(...yielded);

    // Step 4: the whole card as it will read, for splices, clashes and leftovers the line-by-line steps can't see.
    result.coherence = { ran: false };
    if (s.coherenceDrafts && result.ops.some(o => !o.invalid && o.kind !== 'canon')) {
        status.text(`${card.title} (${counter}): reading the whole card as it will be…`);
        try {
            // Only the changes that come ticked: a change the check flagged shouldn't bend other lines to agree with it.
            const retoldNow = retellings(result.ops, [...(card.names || []), ...personaNames]);
            const likely = result.ops.filter(o => !o.invalid && !o.found?.length && !opWarnings(o, { personaNames, dates, original: job.original, src: job.src, retold: retoldNow }).untick);
            const after = cardAfter(content, likely);
            const coherenceReply = await sendWithRetry(s, coherenceSystemPrompt(c.name1), coherenceUserPrompt({
                card: numberAfter(after, likely), title: card.title, storyDate: job.storyDate, days: job.days,
            }), {
                signal,
                reasoning: s.updateThinking,
                model: s.updateModel,
                onProgress: progress('reading the whole card as it will be'),
                onRetry: () => status.text(`${card.title} (${counter}): the model got stuck, trying once more…`),
            });
            result.raws.push(['Reply for the final read of the card', coherenceReply]);
            const fx = applyCoherence(content, result.ops, after.origin, parseOps(coherenceReply).ops, ranges, { dates });
            result.ops = fx.ops;
            result.dropped.push(...fx.dropped);
            result.coherence = { ran: true, revised: fx.revised, added: fx.added };
        } catch (err) {
            if (signal?.aborted) {
                block.html(`${cardHead(card, elapsed())}<div class="cu-warn">Cancelled.</div>`);
                return;
            }
            console.error(LOG, err);
            result.coherence = { ran: true, failed: err?.message || String(err) };
        }
    }
    // Step 5: when a size warning fires, cut lines nothing needs (0.12.3): history beats no line of the card and no
    // later scene refers to, and lines another line already holds. Code picks the candidates, the model chooses and
    // quotes what keeps each fact, and code checks each cut. Cuts that hold up come ticked, until it is under.
    result.cuts = { ran: false };
    try {
        const retoldC = retellings(result.ops, [...(card.names || []), ...personaNames]);
        const ticked = result.ops.filter(o => !o.invalid && !o.found?.length && !opWarnings(o, { personaNames, dates, original: job.original, src: job.src, retold: retoldC }).untick);
        const aft = cardAfter(content, ticked);
        const share = Number(s.entryShare) || 0;
        const size = sizeWarnings(aft.text, { tier: tier.tier, limit: tier.limit, personaNames, share });
        const overCard = () => tier.limit && sizeNow > tier.limit;
        const overEntry = () => size.entryCap && entryNow > size.entryCap;
        let sizeNow = size.tokens;
        let entryNow = size.entryTokens;
        if (overCard() || overEntry()) {
            const ignore = [...(card.names || []), ...personaNames];
            const cands = sizeCandidates(aft, { original: job.original, logAll: job.logAll, ignoreNames: ignore, dates });
            if (cands.length) {
                status.text(`${card.title} (${counter}): over its size, choosing what to cut…`);
                const cutReply = await sendWithRetry(s, cutSystemPrompt(c.name1), cutUserPrompt({
                    card: numberAfter(aft, ticked), title: card.title, candidates: cands, tokens: size.tokens, limit: tier.limit, entryTokens: size.entryTokens, entryCap: size.entryCap,
                }), { signal, reasoning: s.updateThinking, model: s.updateModel, onProgress: progress('choosing what to cut for size') });
                result.raws.push(['Reply for cuts for size', cutReply]);
                const ok = verifyCuts(parseCuts(cutReply), cands, aft.text, ignore);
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
                    let next = Math.max(0, ...result.ops.map(o => o.id)) + 1;
                    const cutOps = resolveOps(content, take.map(cut => ({
                        id: next++, type: 'remove', line: cut.orig + 1, find: null, text: '', source: 'size', keptLine: cut.kept,
                        reason: cut.kind === 'repeat' ? 'Over the size warning: another line already holds this.' : 'Over the size warning: nothing on the card or later in the story refers to this beat.',
                    })), ranges, { dates });
                    result.ops.push(...cutOps.filter(o => !o.invalid));
                }
                result.cuts = { ran: true, candidates: cands.length, cut: take.length, before: size.tokens, after: sizeNow };
            } else result.cuts = { ran: true, candidates: 0, cut: 0, before: size.tokens, after: sizeNow };
        }
    } catch (err) {
        if (signal?.aborted) {
            block.html(`${cardHead(card, elapsed())}<div class="cu-warn">Cancelled.</div>`);
            return;
        }
        console.error(LOG, err);
        result.cuts = { ran: true, failed: err?.message || String(err) };
    }
    renderOpsReview(job, result, parsed, block, { took: elapsed, logInfo: { key: plan.key, appliedTo: log.lines.length, newLines }, edited });
}

/**
 * The check pass over a list of changes, then the fix step for what it found, then a check of the fixes.
 * @returns {Promise<{ops: object[], dropped: object[], stale: object[], general: object[], check: object, fix: object, recheck: object, conflicts: string[], raws: [string, string][]}>}
 */
async function checkAndFix(job, firstOps, { s, status, counter, signal, elapsed, progress }) {
    const c = ctx();
    const title = job.card.title;
    const out = { ops: firstOps, dropped: [], stale: [], missing: [], missingLeft: [], stances: [], lint: [], lintListed: [], before: [], general: [], check: { ran: false }, fix: { ran: false }, recheck: { ran: false }, conflicts: [], raws: [] };
    // The rewrite of how they are with the player character comes from the scenes, not the log, so the log check skips it.
    const live = firstOps.filter(op => !op.invalid && op.source !== 'dates' && op.source !== 'portrait');
    // Stances from the log that no change puts on the card (checked in code, so it holds even when the check misses it).
    const personaNamesC = nameVariants(c.name1 || '');
    const aft0 = cardAfter(job.content, firstOps.filter(o => !o.invalid));
    out.stances = missingStances(job.stances || [], aft0.text, personaNamesC);
    // Every code check on every line of the card (0.12.3). A line already on the card that fails goes to the fix
    // step; a line from the original card is listed, never rewritten; a line a change wrote gets the problem itself.
    const labels0 = lineLabels(job.content);
    const lintOps = new Map();
    for (const e of cardLint(aft0.text, { dates: job.dates })) {
        const o = aft0.origin[e.index];
        const oo = e.other !== undefined ? aft0.origin[e.other] : null;
        const opId = o && 'op' in o ? o.op : (oo && 'op' in oo && (e.kind === 'repeat' || e.kind === 'order') ? oo.op : null);
        if (opId != null) {
            if (e.kind === 'repeat' || e.kind === 'order') {
                if (!lintOps.has(opId)) lintOps.set(opId, []);
                lintOps.get(opId).push(e.problem);
            }
            continue;
        }
        if (!o || !('orig' in o)) continue;
        const line = job.content.split(/\r?\n/)[o.orig];
        const item = { line: o.orig + 1, label: labels0[o.orig], text: line.trim(), problem: e.problem, kind: e.kind };
        const list = job.original && job.original.has(line.trim()) ? out.lintListed : out.lint;
        const same = list.find(x => x.line === item.line);
        if (same) same.problem += ` ${item.problem}`;
        else list.push(item);
    }
    // Lines that may rest on something that ended, the pass for lines no longer true didn't change, and didn't
    // keep with a log line from that day or later: the fix step rewrites, removes, or keeps them with such a line.
    const touched0 = new Set(firstOps.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
    out.before = (job.toTest || []).filter(x => !touched0.has(x.index) && !(job.sweepHolds && holdsVerified(job.sweepHolds.get(x.index + 1), job.logAll || job.log, job.changeDay)));
    if (!s.checkDrafts || (!live.length && !job.notebook.length && !out.stances.length && !out.lint.length && !out.before.length)) return out;
    const say = what => status?.text(`${title} (${counter}): ${what}… ${elapsed()}`);

    say('checking the changes');
    let found;
    try {
        const related = new Map(live.map(o => [o.id, relatedLines(job.content, o.index)]));
        const reply = await sendWithRetry(s, opsCheckSystemPrompt(c.name1), opsCheckUserPrompt({ card: job.numbered, title, ops: live, log: job.log, trackers: job.trackers, notebook: job.notebook, related }), {
            signal, reasoning: s.checkThinking, onProgress: progress('checking the changes'),
        });
        out.raws.push(['Check reply', reply]);
        found = parseOpsCheck(reply);
        out.check = found ? { ran: true, problems: found.problems.length, staleFound: found.stale.length } : { ran: true, failed: 'The check reply could not be read.' };
        if (found) out.missing = [...new Set(found.missing)];
    } catch (err) {
        if (signal?.aborted) throw err;
        console.error(LOG, err);
        out.check = { ran: true, failed: err?.message || String(err) };
        return out;
    }
    if (!found) return out;
    for (const p of found.problems) {
        const op = live.find(o => o.id === p.id);
        if (op) (op.found ||= []).push({ kind: p.kind, text: p.text });
        else out.general.push(p);
    }
    const lines = job.content.split(/\r?\n/);
    const labels = lineLabels(job.content);
    const allowed = new Set();
    for (const r of job.ranges) for (let i = r.start + 1; i < r.end; i++) allowed.add(i);
    const editable = new Set();
    for (const r of editableRanges(job.content)) for (let i = r.start + 1; i < r.end; i++) editable.add(i);
    const touched = new Set(firstOps.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
    for (const i of job.portraitLines || []) touched.add(i);
    const staleSeen = new Set();
    out.stale = found.stale
        .filter(x => x.line >= 1 && x.line <= lines.length && lines[x.line - 1].trim() && !touched.has(x.line - 1) && !staleSeen.has(x.line) && staleSeen.add(x.line))
        .map(x => ({ line: x.line, text: x.text, label: labels[x.line - 1], quote: lines[x.line - 1].trim(), allowed: allowed.has(x.line - 1), editable: editable.has(x.line - 1) }));
    out.check.staleFound = out.stale.length;

    // Changes that couldn't be placed (quoted words not in the line, no such line) can be fixed too.
    const broken = firstOps.filter(o => o.invalid && /not in line|has no line|is blank/.test(o.invalid));
    for (const op of broken) op.found = [{ kind: 'placement', text: op.invalid }];
    // Rule breaks the code finds (a chain of dates, a clock time, a wrong day label…) go to the fix step too.
    const personaNames = nameVariants(c.name1 || '');
    const retold = retellings(firstOps, [...(job.card.names || []), ...personaNames]);
    for (const op of live) {
        const w = opWarnings(op, { personaNames, dates: job.dates, original: job.original, src: job.src, retold });
        const extra = lintOps.get(op.id) || [];
        if (w.problems.length || extra.length) op.codeProblems = [...w.problems, ...extra.filter(t => !w.problems.includes(t))];
    }
    const flagged = [...live.filter(op => op.found?.length || op.codeProblems?.length), ...broken];
    const fixable = out.stale.filter(x => x.editable);
    out.missingLeft = out.missing.slice();
    if (!s.fixDrafts || (!flagged.length && !fixable.length && !out.missing.length && !out.stances.length && !out.lint.length && !out.before.length)) return out;

    say(`fixing ${[flagged.length ? `${flagged.length} change${flagged.length === 1 ? '' : 's'}` : '', fixable.length ? `${fixable.length} stale line${fixable.length === 1 ? '' : 's'}` : '', out.missing.length ? `${out.missing.length} missing notebook line${out.missing.length === 1 ? '' : 's'}` : '', out.stances.length ? `${out.stances.length} missing stance${out.stances.length === 1 ? '' : 's'}` : '', out.lint.length ? `${out.lint.length} line${out.lint.length === 1 ? '' : 's'} breaking a rule` : '', out.before.length ? `${out.before.length} line${out.before.length === 1 ? '' : 's'} written before the change` : ''].filter(Boolean).join(', ')}`);
    let fixReply;
    try {
        fixReply = await sendWithRetry(s, fixSystemPrompt(c.name1, { portrait: !!job.portraitLines }), fixUserPrompt({
            card: job.numbered, title, sections: job.sections, log: job.log, trackers: job.trackers, storyDate: job.storyDate,
            ops: [...live, ...broken].sort((a, b) => a.id - b.id),
            problems: flagged.flatMap(op => [...(op.found || []).map(f => ({ id: op.id, ...f })), ...(op.codeProblems || []).map(t => ({ id: op.id, kind: 'rule', text: t }))]),
            stale: fixable, missing: out.missing, notebook: job.notebook, stances: out.stances,
            lint: out.lint, before: out.before, changeDay: Number.isInteger(job.changeDay) ? `Day ${job.changeDay}` : '',
            tokens: job.tokens, limit: job.limit, days: job.days,
        }), { signal, reasoning: s.updateThinking, model: s.updateModel, onProgress: progress('fixing what the check found') });
        out.raws.push(['Fix reply', fixReply]);
    } catch (err) {
        if (signal?.aborted) throw err;
        console.error(LOG, err);
        out.fix = { ran: true, failed: err?.message || String(err) };
        return out;
    }
    const fx = parseOps(fixReply);
    out.conflicts.push(...fx.conflicts);
    const summary = { ran: true, fixed: 0, dropped: 0, kept: 0, staleFixed: 0, missingAdded: 0, stancesAdded: 0, refused: 0, lintFixed: 0, beforeFixed: 0, beforeHeld: 0 };
    // Lines written before the change that the fix step kept, with a log line from that day or later.
    const fixHolds = parseHolds(fixReply);
    out.beforeHeld = new Set(out.before.filter(x => holdsVerified(fixHolds.get(x.index + 1), job.logAll || job.log, job.changeDay)).map(x => x.index));
    summary.beforeHeld = out.beforeHeld.size;
    let ops = [...firstOps];
    for (const d of fx.drops) {
        const op = ops.find(o => o.id === d.ref && !o.dropped);
        if (!op) continue;
        // A stance he stated is never dropped: it stays in the review, unticked, with the reason.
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
        if (!op || !op.found?.length) continue;
        op.disputed = k.reason || 'The updater says the change is right as it is.';
        summary.kept++;
    }
    let nextId = Math.max(0, ...ops.map(o => o.id)) + 1;
    const revisedIds = new Set();
    for (const raw of fx.ops) {
        const target = raw.ref !== null ? ops.find(o => o.id === raw.ref) : null;
        if (target) {
            if (target.dropped || revisedIds.has(target.id)) continue;
            const firstFound = [...(target.found || []), ...(target.codeProblems || []).map(t => ({ kind: 'rule', text: t }))];
            const next = { ...raw, id: target.id, source: target.source, fixed: true, firstFound, firstText: target.type === 'remove' ? '' : target.result.join('\n'), firstType: target.type };
            delete next.ref;
            ops[ops.indexOf(target)] = next;
            revisedIds.add(target.id);
            summary.fixed++;
        } else if (raw.ref === null && raw.lint !== null && raw.lint !== undefined) {
            const id = nextId++;
            ops.push({ ...raw, id, source: 'lint', lintFor: raw.lint });
            revisedIds.add(id);
            summary.lintFixed++;
        } else if (raw.ref === null && raw.before !== null && raw.before !== undefined) {
            const id = nextId++;
            ops.push({ ...raw, id, source: 'before', beforeFor: raw.before });
            revisedIds.add(id);
            summary.beforeFixed++;
        } else if (raw.ref === null && raw.stance?.length) {
            const id = nextId++;
            ops.push({ ...raw, id, source: 'stance' });
            revisedIds.add(id);
            summary.stancesAdded++;
        } else if (raw.ref === null && raw.missing?.length) {
            const id = nextId++;
            ops.push({ ...raw, id, source: 'missing', missingFor: raw.missing.filter(n => n >= 1 && n <= out.missing.length) });
            revisedIds.add(id);
            summary.missingAdded++;
        } else if (raw.ref === null) {
            const id = nextId++;
            ops.push({ ...raw, id, source: 'stale', staleFor: raw.stale ?? (raw.type === 'add' ? null : raw.line) });
            revisedIds.add(id);
            summary.staleFixed++;
        }
    }
    out.fix = summary;
    out.dropped = ops.filter(o => o.dropped);
    // Place every change again together, so two changes to one line are caught.
    ops = resolveOps(job.content, ops.filter(o => !o.dropped), job.ranges, { dates: job.dates });
    out.ops = ops;
    for (const x of out.stale) {
        const by = ops.find(o => !o.invalid && o.source === 'stale' && (o.staleFor === x.line || (o.type !== 'add' && o.index === x.line - 1)));
        if (by) x.fixedBy = by.id;
    }
    out.missingLeft = out.missing.filter((m, k) => !ops.some(o => !o.invalid && o.source === 'missing' && (o.missingFor || []).includes(k + 1)));

    const recheck = ops.filter(o => revisedIds.has(o.id) && !o.invalid);
    if (!recheck.length) return out;
    say('checking the fixes');
    try {
        const reply = await sendWithRetry(s, opsCheckSystemPrompt(c.name1, { stale: false }), opsCheckUserPrompt({
            card: job.numbered, title, ops: ops.filter(o => !o.invalid), log: job.log, trackers: job.trackers, notebook: job.notebook, only: recheck,
        }), { signal, reasoning: s.checkThinking, onProgress: progress('checking the fixes') });
        out.raws.push(['Check reply for the fixes', reply]);
        const again = parseOpsCheck(reply);
        if (!again) {
            out.recheck = { ran: true, failed: 'The check reply could not be read.' };
            return out;
        }
        let n = 0;
        for (const p of again.problems) {
            const op = recheck.find(o => o.id === p.id);
            if (!op) continue;
            (op.found ||= []).push({ kind: p.kind, text: p.text });
            n++;
        }
        out.recheck = { ran: true, problems: n, checked: recheck.length };
    } catch (err) {
        if (signal?.aborted) throw err;
        console.error(LOG, err);
        out.recheck = { ran: true, failed: err?.message || String(err) };
    }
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
    const retold = retellings(result.ops, ignoreNames);
    // Whole-card checks that land on a line a change wrote (the same thing said twice in a section, a list out of
    // date order) count as that change's problem.
    const aftAll = cardAfter(content, result.ops.filter(o => !o.invalid));
    const lintProblems = new Map();
    for (const e of cardLint(aftAll.text, { dates: job.dates })) {
        if (e.kind !== 'repeat' && e.kind !== 'order') continue;
        const o = aftAll.origin[e.index];
        if (!o || !('op' in o) || o.op == null) continue;
        if (!lintProblems.has(o.op)) lintProblems.set(o.op, []);
        lintProblems.get(o.op).push(e.problem);
    }
    const items = result.ops.filter(op => op.invalid !== 'It leaves the line as it is.' && !(op.source === 'dates' && op.invalid)).map((op) => {
        const w = opWarnings(op, { personaNames, dates: job.dates, original: job.original, src: job.src, retold });
        const extra = (lintProblems.get(op.id) || []).filter(t => !w.problems.includes(t));
        const problems = (op.found || []).length > 0 || extra.length > 0;
        return { op, baseWarnings: w.warnings, problems: [...w.problems, ...extra], accept: !op.invalid && !w.untick && !problems };
    });
    items.sort((a, b) => (a.op.index ?? 1e9) - (b.op.index ?? 1e9) || (a.op.type === 'add') - (b.op.type === 'add') || a.op.id - b.op.id);

    // The canon point says how far the card has been updated; a card without one gets one.
    const stamp = canonOp(content, job.storyDate);
    if (stamp && !(stamp.type === 'edit' && result.ops.some(o => !o.invalid && o.type !== 'add' && o.index === stamp.index))) {
        // The chat preset deletes its notebook lines once the card is stamped: only stamp when they are all on the card.
        const unsureNotebook = job.notebook.length && (!result.check.ran || result.check.failed || result.missingLeft.length);
        // A stance he stated that the card doesn't hold: stamping lets the preset drop its notebook entry too.
        const stancesLeft = missingStances(job.stances || [], cardAfter(content, result.ops.filter(o => !o.invalid)).text, personaNames);
        const unsure = unsureNotebook || stancesLeft.length > 0;
        const canonWarn = [];
        if (unsureNotebook) {
            canonWarn.push(result.missingLeft.length
                ? 'Some notebook lines aren\'t on the card yet (listed at the top). Stamping now lets the chat preset delete them.'
                : 'The check didn\'t run, so it isn\'t known whether every notebook line is on the card. Stamping lets the chat preset delete them.');
        }
        if (stancesLeft.length) canonWarn.push('Some of his stances aren\'t on the card yet (listed at the top). Stamping now lets the chat preset drop them from its notebook.');
        items.push({ op: stamp, baseWarnings: canonWarn, accept: !unsure });
    }

    const stale = result.stale.filter(x => !x.fixedBy);
    // Lines the sweep was asked to answer, that name what ended or changed, and got neither a change nor a <holds>.
    const sw0 = result.sweep || {};
    const touchedNow = new Set(result.ops.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
    const unanswered = (sw0.toTest || []).filter(x => x.named && !touchedNow.has(x.index) && !(sw0.holds && sw0.holds.has(x.index + 1)));
    // Lines written before the change that nothing rewrote, removed, or kept with a log line from that day or later.
    const unresolved = result.fix?.ran && (result.before || []).length
        ? result.before.filter(x => !touchedNow.has(x.index) && !(result.beforeHeld && result.beforeHeld.has(x.index)))
        : null;
    const changeDay = Number.isInteger(job.changeDay) ? `Day ${job.changeDay}` : 'the change';
    const outdated = [
        ...stale.map(x => `line ${x.line} (${x.label}): ${x.text}${x.allowed ? '' : ' — not in the sections you ticked'}`),
        ...(unresolved
            ? unresolved.map(x => `line ${x.index + 1} (${x.label}): ${x.text.trim()} — written before ${changeDay}; not rewritten, and not kept with a log line from that day or later`)
            : unanswered.map(x => `line ${x.index + 1} (${x.label}): ${x.text.trim()} — rests on something that ended or changed; the pass for lines no longer true didn't answer it`)),
        ...(parsed.conflicts || []), ...(result.conflicts || []),
    ];
    const missingHtml = result.missingLeft.length
        ? `<div class="cu-conflicts"><div class="cu-warn"><b>Notebook lines not on the card yet</b> (the chat preset deletes them once the canon point is stamped; add them before you save it):</div>${result.missingLeft.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>`
        : '';
    const outdatedHtml = outdated.length
        ? `<div class="cu-conflicts"><div class="cu-warn"><b>Lines that may no longer be true</b> (no change below covers them; fix them in the lorebook if they are right):</div>${outdated.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>`
        : '';

    const checkLine = (() => {
        const ch = result.check;
        if (!ch.ran) return '';
        if (ch.failed) return `<div class="cu-warn">The check failed (${esc(ch.failed)}), so read every change carefully.</div>`;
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
            if (fx.kept) did.push(`${fx.kept} kept as they were`);
            if (fx.staleFixed) did.push(`${fx.staleFixed} outdated line${fx.staleFixed === 1 ? '' : 's'} changed`);
            if (fx.missingAdded) did.push(`${fx.missingAdded} change${fx.missingAdded === 1 ? '' : 's'} adding notebook lines`);
            if (fx.stancesAdded) did.push(`${fx.stancesAdded} change${fx.stancesAdded === 1 ? '' : 's'} adding his stances`);
            if (fx.refused) did.push(`${fx.refused} stance${fx.refused === 1 ? '' : 's'} it tried to drop kept for you to check`);
            if (fx.lintFixed) did.push(`${fx.lintFixed} line${fx.lintFixed === 1 ? '' : 's'} already on the card rewritten to the rules`);
            if (fx.beforeFixed) did.push(`${fx.beforeFixed} line${fx.beforeFixed === 1 ? '' : 's'} written before the change rewritten or removed`);
            if (fx.beforeHeld) did.push(`${fx.beforeHeld} kept with a log line that shows ${fx.beforeHeld === 1 ? 'it still holds' : 'they still hold'}`);
            if (did.length) text += ` Fix: ${did.join(', ')}.`;
        }
        const rc = result.recheck;
        if (rc.failed) text += ` Checking the fixes failed (${rc.failed}).`;
        else if (rc.ran) text += rc.problems ? ` Still ${rc.problems} problem${rc.problems === 1 ? '' : 's'} after the fix.` : ' The fixes check out.';
        const flaggedLeft = items.some(it => (it.op.found || []).length || (it.problems || []).length);
        if (flaggedLeft) text += ' Changes with a problem come unticked.';
        const bad = !!(ch.problems || ch.staleFound) && (flaggedLeft || stale.length);
        return `<div class="${bad ? 'cu-warn' : 'cu-ok'}">${esc(text)}</div>${result.general.map(p => `<div class="cu-warn">${esc(FOUND_TEXT[p.kind] || p.kind)}: ${esc(p.text.slice(0, 300))}</div>`).join('')}`;
    })();

    const raws = result.raws.map(([label, text]) => `<details><summary>${esc(label)}</summary><pre class="cu-pre">${esc(text)}</pre></details>`).join('');
    const dropped = result.dropped.length
        ? `<details><summary>Dropped after the check (${result.dropped.length})</summary>${result.dropped.map(op => `<div class="cu-dropped"><div><b>${esc(opHead(op))}</b> <span class="cu-muted">${esc(op.label || '')}</span></div>${(op.found || []).map(f => `<div class="cu-warn">${esc(FOUND_TEXT[f.kind])}: ${esc(f.text)}</div>`).join('')}<div class="cu-muted">${esc(op.dropped)}</div>${op.result?.length ? `<div class="cu-diff"><div class="cu-add">${esc(op.result.join('\n'))}</div></div>` : ''}</div>`).join('')}</details>`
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
    const co = result.coherence || { ran: false };
    const coherenceLine = !co.ran ? ''
        : co.failed ? `<div class="cu-warn">The final read of the card failed (${esc(co.failed)}), so read the card over for lines that clash.</div>`
            : `<div class="cu-muted">Final read of the card: ${co.revised || co.added ? [co.revised ? `${co.revised} change${co.revised === 1 ? '' : 's'} tidied` : '', co.added ? `${co.added} more line${co.added === 1 ? '' : 's'} fixed` : ''].filter(Boolean).join(', ') : 'holds together'}.</div>`;
    const cu = result.cuts || { ran: false };
    const cutsLine = !cu.ran ? ''
        : cu.failed ? `<div class="cu-warn">Choosing cuts for size failed (${esc(cu.failed)}); the card is still over its warning.</div>`
            : `<div class="cu-muted">Over its size: ${cu.cut ? `${cu.cut} line${cu.cut === 1 ? '' : 's'} cut (ticked, marked "Cut for size"), ≈${cu.before.toLocaleString()} → ≈${cu.after.toLocaleString()} tokens` : cu.candidates ? 'nothing among the candidates could go without losing a fact' : 'no line qualifies to be cut (every history beat is referred to, and nothing repeats another section)'}.</div>`;
    const head = cardHead(card, tookText()) + editedNote(edited) + sweepLine + portraitLine + coherenceLine + cutsLine + checkLine + missingHtml + outdatedHtml;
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
        block.html(`${head}<div class="cu-muted">${why}</div><div class="cu-row cu-buttons"><div class="menu_button cu-mark">Mark these log lines as done</div></div>${tail}`);
        block.find('.cu-mark').on('click', async () => {
            await markDone();
            block.find('.cu-mark').replaceWith('<div class="cu-ok">Done. Next time only newer lines are used.</div>');
        });
        return;
    }

    const chosen = () => items.filter(it => it.accept && !it.op.invalid).map(it => it.op);
    const sizeLine = (afterText) => {
        const { tier, limit } = job.tier || cardTier(content, settings().cardLimit);
        const a = approxTokens(content.length);
        const size = sizeWarnings(afterText, { tier, limit, personaNames, share: Number(settings().entryShare) || 0 });
        return `<div class="cu-muted">Card size: ≈${a.toLocaleString()} → ≈${size.tokens.toLocaleString()} tokens with the ticked changes (${tier} card${limit ? `, warning at ${limit.toLocaleString()}` : ''}).</div>${size.warnings.map(w => `<div class="cu-warn">${esc(w)} Nothing is cut; Tighten can shorten it.</div>`).join('')}`;
    };
    const render = () => {
        const picked = chosen();
        const after = applyOps(content, picked);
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
        const stMissing = missingStances(job.stances || [], after, personaNames);
        const stanceHead = stMissing.length ? `<div class="cu-conflicts"><div class="cu-warn"><b>His stances not on the card yet</b> (where he stands, or a term he set; add them to the Knows list of his entry, in his words):</div>${stMissing.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>` : '';
        const aftR = cardAfter(content, picked);
        const order = outOfOrder(aftR, job.dates);
        // Every code check on the whole card as it will be saved: lines already on it are listed here (a line from
        // the original card is listed, never rewritten); lines a change wrote get the warning on the change.
        const lintNow = cardLint(aftR.text, { dates: job.dates });
        const lintOp = new Map();
        const lintCarried = [];
        const contentLines = content.split(/\r?\n/);
        for (const e of lintNow) {
            const o = aftR.origin[e.index];
            if (o && 'op' in o && o.op != null) {
                if (e.kind === 'repeat' || e.kind === 'order') {
                    if (!lintOp.has(o.op)) lintOp.set(o.op, []);
                    lintOp.get(o.op).push(e.problem);
                }
            } else if (o && 'orig' in o) {
                const t = contentLines[o.orig].trim();
                lintCarried.push(`line ${o.orig + 1} (${lineLabels(content)[o.orig] || 'top'}): ${t.length > 140 ? `${t.slice(0, 140)}…` : t} — ${e.problem}${job.original && job.original.has(t) ? ' (from the original card: listed, not rewritten)' : ''}`);
            }
        }
        const lintHead = lintCarried.length ? `<div class="cu-conflicts"><div class="cu-warn"><b>Lines already on the card that break a rule</b> (no ticked change fixes them):</div>${lintCarried.map(x => `<div class="cu-warn">• ${esc(x)}</div>`).join('')}</div>` : '';
        let html = `${head}${stanceHead}${lintHead}<div class="cu-size">${sizeLine(after)}</div>${repeatHead}`;
        let group = null;
        items.forEach((it, i) => {
            const op = it.op;
            if (op.label !== group) {
                group = op.label;
                html += `<div class="cu-group">${esc(group || (Number.isInteger(op.index) ? 'top of the card' : 'could not be placed'))}</div>`;
            }
            const warnings = [];
            for (const f of (op.found || []).filter(x => x.text !== op.invalid)) warnings.push(`${it.editedAfterCheck ? '(checked before your edit) ' : ''}${FOUND_TEXT[f.kind] || f.kind}: ${f.text.slice(0, 300)}`);
            if (op.disputed) warnings.push(`The updater disagrees with the check: ${op.disputed.slice(0, 300)}`);
            warnings.push(...it.baseWarnings);
            const much = op.kind === 'canon' ? [] : opRepeats(op, after, ignoreNames);
            for (const r of much) warnings.push(`Much like ${r.where}: "${r.excerpt.slice(0, 160)}${r.excerpt.length > 160 ? '…' : ''}"`);
            for (const t of repeatWarnings.get(op.id) || []) if (!much.length || t.startsWith('"')) warnings.push(t);
            if (order.has(op.id)) warnings.push(order.get(op.id));
            for (const t of lintOp.get(op.id) || []) if (!warnings.includes(t) && !(order.has(op.id) && t.startsWith('Out of date order'))) warnings.push(t);
            if (op.dropRefused) warnings.push(`The fix step tried to drop this stance (${op.dropRefused.slice(0, 200)}). A stance he states is kept: tick it if it's right.`);
            const notes = [];
            if (op.fixed && op.firstFound?.length) notes.push(`Fixed after the check (${op.firstFound.map(f => FOUND_TEXT[f.kind] || f.kind).join(', ').toLowerCase()}).`);
            if (op.source === 'stale') notes.push('Added after the check found the line no longer true.');
            if (op.source === 'sweep') notes.push('Found by the pass for lines that are no longer true.');
            if (op.source === 'dates') notes.push('Day label checked against the chat headers.');
            if (op.source === 'missing') notes.push('Added after the check found a notebook line the card didn\'t hold.');
            if (op.source === 'stance') notes.push('Added because a stance he stated wasn\'t on the card.');
            if (op.source === 'lint') notes.push('Rewritten because the line, already on the card, broke a rule.');
            if (op.source === 'before') notes.push(`Rewritten or removed: written before ${changeDay}, and something it rested on ended or changed.`);
            if (op.source === 'size') notes.push(op.keptLine ? `Cut for size: the card already says it: "${op.keptLine.slice(0, 160)}"` : 'Cut for size: a history beat nothing on the card or later in the story refers to.');
            if (op.source === 'portrait') notes.push(`Rewritten whole from the scenes: how ${card.title} is with ${ctx().name1 || 'the player character'} now.`);
            if (op.source === 'coherence') notes.push('From the final read of the whole card.');
            if (op.source === 'history') notes.push('Offered because the entry for the player character is over its size.');
            if (op.indentFit) notes.push('Indented like the first item of its list.');
            if (op.coherence) notes.push(`Tidied in the final read of the card${op.coherence.reason ? `: ${op.coherence.reason}` : '.'}`);
            html += `<div class="cu-item${op.invalid ? ' cu-invalid' : ''}">
                <label class="checkbox_label"><input type="checkbox" data-accept="${i}"${it.accept ? ' checked' : ''}${op.invalid ? ' disabled' : ''}><b>${esc(opHead(op))}</b></label>
                ${op.sourceText ? `<div class="cu-muted cu-source"><b>Source:</b> ${esc(op.sourceText)}</div>` : ''}
                ${op.reason ? `<div class="cu-muted">${esc(op.reason)}</div>` : ''}
                ${notes.map(n => `<div class="cu-muted">${esc(n)}</div>`).join('')}
                ${warnings.map(w => `<div class="cu-warn">${esc(w)}</div>`).join('')}
                <div class="cu-diff">${op.invalid && !op.result?.length && op.type !== 'remove' ? `<div class="cu-add">${esc(op.text || '')}</div>` : opDiffHtml(op)}</div>
                ${op.type !== 'remove' && !op.invalid ? `<details><summary>Edit before saving</summary><textarea class="text_pole cu-edit" data-edit="${i}" rows="${Math.min(10, 2 + Math.ceil(op.result.join('\n').length / 90))}">${esc(op.result.join('\n'))}</textarea></details>` : ''}
            </div>`;
        });
        html += `<div class="cu-row cu-buttons"><div class="menu_button cu-save">Save ticked changes</div><div class="menu_button cu-mark" title="Saves nothing; next time the update starts after these log lines.">Mark log lines as done without saving</div></div>${tail}`;
        block.html(html);
        block.find('[data-accept]').on('change', function () {
            items[Number(this.dataset.accept)].accept = this.checked;
            render();
        });
        block.find('[data-edit]').on('change', function () {
            const it = items[Number(this.dataset.edit)];
            const value = this.value.replace(/\s+$/, '');
            if (!value.trim()) return;
            it.op.result = value.split('\n');
            if (it.op.found?.length) it.editedAfterCheck = true;
            const w = opWarnings({ ...it.op, find: null }, { personaNames, dates: job.dates, original: job.original, src: job.src, retold });
            it.baseWarnings = w.warnings;
            it.problems = w.problems;
            render();
        });
        block.find('.cu-save').on('click', () => saveOps(card, content, items, job.storyDate, block, logInfo));
        block.find('.cu-mark').on('click', async () => {
            await markDone();
            block.find('.cu-mark').replaceWith('<div class="cu-ok">Log lines marked as done. Nothing was saved.</div>');
        });
    };
    render();
}

async function saveOps(card, content, items, storyDate, block, logInfo) {
    const chosen = items.filter(it => it.accept && !it.op.invalid).map(it => it.op);
    if (!chosen.some(op => op.kind !== 'canon')) {
        toastr.info('Tick at least one change to save.', 'Card Updater');
        return;
    }
    try {
        const current = await readEntry(card.world, card.uid);
        if (current !== content) {
            toastr.warning(`${card.title} was changed since it was drafted. Draft it again.`, 'Card Updater');
            return;
        }
        const updated = applyOps(content, chosen);
        await keepVersion(card, content, storyDate);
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

// ---------------------------------------------------------------- new cards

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

async function runNewCard(person, worlds, cards, s, block, status, signal, counter) {
    const c = ctx();
    const started = Date.now();
    const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
    const head = (extra = '') => `<div class="cu-card-title">New card: ${esc(person.name)} <span class="cu-muted">${esc(extra)}</span></div>`;
    const names = [...new Set([...(person.forms || [person.name]).flatMap(f => nameVariants(f)), person.name])];
    const dates = storyDates(c.chat);
    const storyDate = storyDateFrom(c.chat);
    const progress = what => ({ contentChars, reasoningChars }) => status.text(`${person.name} (${counter}): ${what}… ${elapsed()} · thinking ${reasoningChars.toLocaleString()} chars · writing ${contentChars.toLocaleString()} chars`);

    // Step 1: everything the story has on them, as a log.
    const { items, end } = storyItems(c.chat, c.chatMetadata?.summaryception, { userName: c.name1 });
    const chunks = chunkItems(filterForCharacter(items, names), CHUNK_CHARS);
    const log = [];
    if (chunks.length) {
        let done = 0;
        const show = () => status.text(`${person.name} (${counter}): reading the story, ${done} of ${chunks.length} part${chunks.length === 1 ? '' : 's'} done… ${elapsed()}`);
        show();
        const tick = setInterval(show, 1000);
        const sys = logSystemPrompt(person.name, c.name1);
        try {
            const parts = await runPool(chunks.map(chunk => async () => {
                const firstMsg = chunk.items.find(x => x.kind === 'message' || x.from >= 0);
                const lastDate = firstMsg && firstMsg.from > 0 ? storyDateFrom(c.chat, firstMsg.from - 1) : '';
                const reply = await sendWithRetry(s, sys, logUserPrompt({ name: person.name, names, text: chunk.text, lastDate }), { signal, reasoning: s.logThinking });
                done++;
                return checkLogLines(parseLog(reply), chunk.items);
            }), PARALLEL);
            for (const p of parts) log.push(...p);
        } catch (err) {
            clearInterval(tick);
            console.error(LOG, err);
            block.html(`${head(elapsed())}${errorHtml('Reading the story failed', err, signal)}`);
            return;
        }
        clearInterval(tick);
    }
    const job = {
        name: person.name, forms: person.forms || [person.name], count: person.count || 0,
        firstDate: Number.isInteger(person.first) ? storyDateFrom(c.chat, person.first) : '',
        lastDate: Number.isInteger(person.last) ? storyDateFrom(c.chat, person.last) : '',
        log: normalizeLogLines(log, dates),
        lines: spokenLines(c.chat, names),
        notebook: notebookLines(c.chat, names),
        trackers: trackerLines(c.chat, names),
        storyDate, days: storyDaysNote(dates),
        outline: '',
    };
    if (!job.log.length && !job.lines.length && !job.notebook.length) {
        block.html(`${head(elapsed())}<div class="cu-warn">The story has nothing on ${esc(person.name)} under that name, so there is nothing to write a card from.</div>`);
        return;
    }
    const sibling = cards.find(card => worlds.includes(card.world));
    if (sibling) {
        try {
            job.outline = cardOutline(await readEntry(sibling.world, sibling.uid) || '');
        } catch { /* layout is a help, not a must */ }
    }

    // Step 2: write the card.
    const template = String(s.cardTemplate || '').trim() || CARD_TEMPLATE;
    const system = newCardSystemPrompt(c.name1, template);
    status.text(`${person.name} (${counter}): writing the card…`);
    const raws = [];
    let drafted;
    try {
        const reply = await sendWithRetry(s, system, newCardUserPrompt(job), {
            signal, reasoning: s.updateThinking, model: s.updateModel, onProgress: progress('writing the card'),
            onRetry: () => status.text(`${person.name} (${counter}): the model got stuck, trying once more…`),
        });
        raws.push(['Model reply', reply]);
        drafted = parseNewCard(reply);
    } catch (err) {
        console.error(LOG, err);
        block.html(`${head(elapsed())}${errorHtml('Writing the card failed', err, signal)}${logDetails(job.log)}`);
        return;
    }
    if (!drafted.card) {
        block.html(`${head(elapsed())}<div class="cu-warn">The reply had no card in it.</div>${raws.map(([l, t]) => `<details><summary>${esc(l)}</summary><pre class="cu-pre">${esc(t)}</pre></details>`).join('')}`);
        return;
    }
    const stamp = text => {
        const op = canonOp(text, storyDate);
        return op ? applyOps(text, [op]) : text;
    };
    let card = stamp(drafted.card);
    let tier = drafted.tier;

    // Step 3: check it against the story, and fix what the check finds.
    const check = { ran: false };
    if (s.checkDrafts) {
        status.text(`${person.name} (${counter}): checking the card…`);
        try {
            const reply = await sendWithRetry(s, newCardCheckSystemPrompt(c.name1), newCardCheckUserPrompt({ ...job, card }), { signal, reasoning: s.checkThinking, onProgress: progress('checking the card') });
            raws.push(['Check reply', reply]);
            const found = parseCardCheck(reply);
            Object.assign(check, found === null ? { ran: true, failed: 'The check reply could not be read.' } : { ran: true, problems: found });
        } catch (err) {
            if (signal?.aborted) {
                block.html(`${head()}<div class="cu-warn">Cancelled.</div>`);
                return;
            }
            Object.assign(check, { ran: true, failed: err?.message || String(err) });
        }
        if (check.problems?.length && s.fixDrafts) {
            status.text(`${person.name} (${counter}): fixing ${check.problems.length} problem${check.problems.length === 1 ? '' : 's'}…`);
            try {
                const reply = await sendWithRetry(s, system, newCardFixUserPrompt(job, card, check.problems), { signal, reasoning: s.updateThinking, model: s.updateModel, onProgress: progress('fixing the card') });
                raws.push(['Fix reply', reply]);
                const fixed = parseNewCard(reply);
                if (fixed.card) {
                    card = stamp(fixed.card);
                    tier = fixed.tier || tier;
                    check.fixed = true;
                }
            } catch (err) {
                if (signal?.aborted) {
                    block.html(`${head()}<div class="cu-warn">Cancelled.</div>`);
                    return;
                }
                check.fixFailed = err?.message || String(err);
            }
        }
    }
    renderNewCard(person, job, { card, tier, check, raws, worlds, end, log: job.log }, block, elapsed());
}

const PROBLEM_TEXT = { unsupported: 'Not in the story', wrong: 'Wrong', missing: 'Missing', rule: 'Breaks a template rule' };

function renderNewCard(person, job, draft, block, took) {
    const c = ctx();
    const personaNames = nameVariants(c.name1 || '');
    const allWorlds = c.getWorldInfoNames ? c.getWorldInfoNames() : draft.worlds;
    const keys = [...new Set([person.name, ...(person.forms || []), ...nameVariants(person.name)])];
    const checkLine = !draft.check.ran ? ''
        : draft.check.failed ? `<div class="cu-warn">The check failed (${esc(draft.check.failed)}), so read the card carefully.</div>`
            : !draft.check.problems.length ? '<div class="cu-ok">Check: nothing invented, wrong or missing.</div>'
                : `<div class="${draft.check.fixed ? 'cu-muted' : 'cu-warn'}">Check: ${draft.check.problems.length} problem${draft.check.problems.length === 1 ? '' : 's'}${draft.check.fixed ? ', sent back and fixed:' : draft.check.fixFailed ? `; fixing failed (${esc(draft.check.fixFailed)}):` : ':'}</div>${draft.check.problems.map(p => `<div class="${draft.check.fixed ? 'cu-muted' : 'cu-warn'}">• ${esc(PROBLEM_TEXT[p.kind] || p.kind)}: ${esc(p.text.slice(0, 300))}</div>`).join('')}`;
    const tail = `${logDetails(draft.log)}${job.lines.length ? `<details><summary>Their lines used (${job.lines.length})</summary><pre class="cu-pre">${esc(job.lines.join('\n'))}</pre></details>` : ''}${job.notebook.length ? `<details><summary>Notebook lines used (${job.notebook.length})</summary><pre class="cu-pre">${esc(job.notebook.join('\n'))}</pre></details>` : ''}${draft.raws.map(([l, t]) => `<details><summary>${esc(l)}</summary><pre class="cu-pre">${esc(t)}</pre></details>`).join('')}`;
    const warnHtml = text => newCardWarnings(text, { tier: draft.tier, personaNames }).map(w => `<div class="cu-warn">${esc(w)}</div>`).join('');
    const size = text => `<div class="cu-muted">${draft.tier ? `${draft.tier.charAt(0).toUpperCase()}${draft.tier.slice(1)} character · ` : ''}about ${approxTokens(text.length).toLocaleString()} tokens.</div>`;
    block.html(`<div class="cu-card-title">New card: ${esc(person.name)} <span class="cu-muted">${esc(took)}</span></div>
        ${checkLine}
        <div class="cu-newwarn">${warnHtml(draft.card)}</div>
        <div class="cu-newsize">${size(draft.card)}</div>
        <textarea class="text_pole cu-edit cu-newtext" rows="22">${esc(draft.card)}</textarea>
        <div class="cu-grid cu-newmeta">
            <label>Lorebook</label><select class="text_pole cu-newworld">${allWorlds.map(w => `<option value="${esc(w)}"${w === draft.worlds[0] ? ' selected' : ''}>${esc(w)}</option>`).join('')}</select>
            <label>Entry title</label><input class="text_pole cu-newtitle" type="text" value="${esc(person.name)}">
            <label>Keys (comma between)</label><input class="text_pole cu-newkeys" type="text" value="${esc(keys.join(', '))}">
        </div>
        <div class="cu-row cu-buttons"><div class="menu_button cu-newsave">Save as a new entry</div></div>
        ${tail}`);
    block.find('.cu-newtext').on('input', function () {
        block.find('.cu-newwarn').html(warnHtml(this.value));
        block.find('.cu-newsize').html(size(this.value));
    });
    block.find('.cu-newsave').on('click', async () => {
        const content = String(block.find('.cu-newtext').val() || '').replace(/\s+$/, '');
        const world = String(block.find('.cu-newworld').val() || '');
        const comment = String(block.find('.cu-newtitle').val() || person.name).trim();
        const keyList = String(block.find('.cu-newkeys').val() || '').split(',').map(k => k.trim()).filter(Boolean);
        if (!content.trim() || !world) return toastr.info('The card or the lorebook is empty.', 'Card Updater');
        if (!looksLikeCard(content)) toastr.warning('This doesn\'t look like a card to Card Slicer (it needs sections such as PERSONALITY and SPEECH AND VOICE).', 'Card Updater');
        try {
            const uid = await createEntry(world, { comment, keys: keyList, content });
            const key = `${world}|${uid}`;
            const st = chatStore();
            st.logs[key] = { coveredTo: draft.end, lines: draft.log, applied: draft.log.length };
            st.originals[key] = content;
            st.saved[key] = String(stringHash(content));
            markSaved(key, content, storyDateFrom(c.chat));
            await c.saveMetadata();
            block.find('.cu-newsave').replaceWith(`<div class="cu-ok">Saved to ${esc(world)} as "${esc(comment)}". Later updates continue from its log.</div>`);
            block.find('textarea, input, select').prop('disabled', true);
            toastr.success(`${comment} added to ${world}.`, 'Card Updater');
        } catch (err) {
            console.error(LOG, err);
            toastr.error(`Saving failed: ${err?.message || err}`, 'Card Updater');
        }
    });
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
      <details class="cu-template"><summary>Card template for new cards</summary>
        <div class="cu-muted">Empty uses the built-in template (v12). Paste another template here to use it instead.</div>
        <textarea id="cu_template" class="text_pole" rows="8" placeholder="Built-in: CHARACTER CARD TEMPLATE — v12"></textarea>
      </details>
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
    $('#cu_template').val(s.cardTemplate || '').on('input', function () { s.cardTemplate = this.value; save(); });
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
