// Card Updater: the parts that don't touch SillyTavern (sections, prompt, reply parsing, diffs, checks).

import { headingInfo, classifyHeading, cleanProse, stateBlock, physicsText, mentionsAny, sigWords, overlap, speakerLabels, agendaRows } from './cardparse.js';
import { CARD_TEMPLATE } from './template.js';

/** Sections the updater may change, in the order they're offered. */
export const UPDATABLE = [
    ['identity', 'Identity'],
    ['personality', 'Personality'],
    ['appearance', 'Appearance'],
    ['body', 'Body'],
    ['intimacy', 'Intimacy'],
    ['history', 'History'],
    ['knowledge', 'Knowledge'],
    ['secrets', 'Secrets'],
    ['goals', 'Goals'],
    ['relationships', 'Relationships'],
    ['ordinary', 'Ordinary day'],
    ['social', 'Social world'],
    ['standing', 'Standing'],
];

const UPDATABLE_KINDS = new Set(UPDATABLE.map(([k]) => k));

// ---------------------------------------------------------------- sections in the raw card

/**
 * Splits a card into line ranges by its section headings, keeping the text exactly as written.
 * Inside RELATIONSHIPS every all-caps line is a person's entry, so the range runs to the next known section.
 * @returns {{kind: string, title: string, heading: string, inline: boolean, start: number, end: number}[]}
 */
export function sectionRanges(text) {
    const lines = String(text ?? '').split(/\r?\n/);
    const out = [];
    let cur = { kind: 'preamble', title: '', heading: '', inline: false, start: 0, end: 0 };
    let inRelationships = false;
    const open = (kind, title, heading, inline, i) => {
        cur.end = i;
        if (cur.kind !== 'preamble' || cur.end > cur.start) out.push(cur);
        cur = { kind, title, heading, inline, start: i, end: lines.length };
    };
    lines.forEach((line, i) => {
        const h = headingInfo(line);
        if (!h) return;
        const kind = classifyHeading(h.core);
        if (kind) {
            open(kind, h.core, line, !!h.rest, i);
            inRelationships = kind === 'relationships';
            return;
        }
        if (inRelationships) return;
        if (!h.rest && h.core.replace(/[^A-Z]/g, '').length >= 4 && out.length + (cur.kind === 'preamble' ? 0 : 1) > 0) {
            open('custom', h.core, line, false, i);
        }
    });
    cur.end = lines.length;
    if (cur.kind !== 'preamble' || cur.end > cur.start) out.push(cur);
    return out;
}

/** The body of a range (without its heading line and without trailing blank lines). */
export function rangeBody(lines, r) {
    const body = lines.slice(r.kind === 'preamble' ? r.start : r.start + 1, r.end);
    while (body.length && !body[body.length - 1].trim()) body.pop();
    while (body.length && !body[0].trim()) body.shift();
    return body.join('\n');
}

/** Sections a change may touch at all (unticked ones only by hand): everything but the top lines and CANON POINT. */
export function editableRanges(text) {
    return sectionRanges(text).filter(r => r.kind !== 'preamble' && r.kind !== 'canon' && !r.inline);
}

/** Ranges the updater may offer: an updatable kind, heading on its own line, first of its kind. */
export function updatableRanges(text, kinds = UPDATABLE_KINDS) {
    const seen = new Set();
    return sectionRanges(text).filter((r) => {
        if (!kinds.has(r.kind) || r.inline || seen.has(r.kind)) return false;
        seen.add(r.kind);
        return true;
    });
}

/**
 * Puts new section bodies into the card. Everything else stays byte for byte; each replaced section keeps
 * its heading line and the blank lines that followed it.
 * @param {string} text the card
 * @param {{start: number, end: number, body: string}[]} replacements by range
 */
export function applyReplacements(text, replacements) {
    const lines = String(text ?? '').split(/\r?\n/);
    const sorted = [...replacements].sort((a, b) => b.start - a.start);
    for (const r of sorted) {
        let tail = 0;
        for (let i = r.end - 1; i > r.start && !lines[i].trim(); i--) tail++;
        const isLast = r.end >= lines.length;
        const body = String(r.body ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '').split('\n');
        const blanks = new Array(isLast ? 0 : Math.max(1, tail)).fill('');
        lines.splice(r.start + 1, r.end - r.start - 1, ...body, ...blanks);
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------- canon point

const CANON_UPDATED_RE = /,?\s*updated with the story up to [^.]*\./i;

/** "Portrayed at Season 3, Episode 6. Nothing after ..." → "... Episode 6, updated with the story up to Day 3 - Monday. Nothing after ..." */
export function canonPointBody(body, storyDate) {
    const b = String(body ?? '').trim();
    if (!b || !storyDate) return b;
    const date = String(storyDate).trim().replace(/\.$/, '');
    if (CANON_UPDATED_RE.test(b)) {
        return b.replace(CANON_UPDATED_RE, (m, at) => `${at === 0 ? '' : m.trimStart().startsWith(',') ? ', ' : ' '}updated with the story up to ${date}.`);
    }
    const m = b.match(/^([^.]*?)(\.)(\s|$)/);
    if (!m) return `${b} Updated with the story up to ${date}.`;
    return `${m[1]}, updated with the story up to ${date}.${b.slice(m[0].length - m[3].length)}`;
}

/**
 * The change that stamps the card as updated to a story date: the CANON POINT line gets "updated with the story up
 * to …"; a card without the section gets one, before its first section.
 * @returns {object|null} a resolved op (id 'canon'), or null when there's nothing to change
 */
export function canonOp(content, storyDate) {
    if (!storyDate) return null;
    const lines = String(content ?? '').split(/\r?\n/);
    const all = sectionRanges(content);
    const canon = all.find(r => r.kind === 'canon' && !r.inline);
    const date = String(storyDate).trim().replace(/\.$/, '');
    const base = { id: 'canon', kind: 'canon', label: 'CANON POINT', find: null, reason: `Marks the card as updated to ${date}.` };
    if (canon) {
        let i = canon.start + 1;
        while (i < canon.end && !lines[i].trim()) i++;
        if (i >= canon.end) return { ...base, type: 'add', index: canon.start, line: canon.start + 1, oldLine: lines[canon.start], result: [`Card updated with the story up to ${date}.`] };
        const next = canonPointBody(lines[i], date);
        if (next === lines[i].trim()) return null;
        return { ...base, type: 'edit', index: i, line: i + 1, oldLine: lines[i], result: [lines[i].match(/^\s*/)[0] + next] };
    }
    const first = all.find(r => r.kind !== 'preamble');
    if (!first) return null;
    const body = ['CANON POINT', `Card updated with the story up to ${date}.`, ''];
    if (first.start === 0) return { ...base, type: 'edit', index: 0, line: 1, oldLine: lines[0], result: [...body, lines[0]], reason: `The card had no CANON POINT; adds one marking it as updated to ${date}.` };
    const at = first.start - 1;
    return { ...base, type: 'add', index: at, line: at + 1, oldLine: lines[at], result: lines[at].trim() ? ['', ...body] : body, reason: `The card had no CANON POINT; adds one marking it as updated to ${date}.` };
}

// ---------------------------------------------------------------- where a run starts reading

/** The date a card's CANON POINT says it was updated to ("updated with the story up to Day 34 - …"), or ''. */
export function canonStamp(content) {
    const lines = String(content ?? '').split(/\r?\n/);
    const canon = sectionRanges(content).find(r => r.kind === 'canon');
    if (!canon) return '';
    const m = lines.slice(canon.start, canon.end).join('\n').match(/updated with the story up to ([^.\n]+)\./i);
    return m ? m[1].trim() : '';
}

const HEADER_DAY_RE = /🗓️\s*Day\s+(\d+)/u;

/**
 * The story day number a date names: "Day 34 - Thursday 19 June" → 34. A date without a day number ("Thursday 19
 * June") is looked up in the chat headers.
 * @returns {number|null}
 */
export function dayOf(date, chat = []) {
    const m = String(date ?? '').match(/\bDay\s+(\d+)\b/i);
    if (m) return Number(m[1]);
    const want = String(date ?? '').trim().toLowerCase();
    if (!want) return null;
    for (const [day, label] of storyDates(chat)) if (label.toLowerCase().includes(want)) return day;
    return null;
}

/**
 * The first message of a story day: the first reply whose 🗓️ header names that day (or the next day the chat has,
 * when it skips that one), with the player's message just before it. null when the chat never gets there.
 */
export function firstMessageOfDay(chat, day) {
    if (!Number.isInteger(day)) return null;
    const msgs = Array.isArray(chat) ? chat : [];
    for (let i = 0; i < msgs.length; i++) {
        const h = String(msgs[i]?.mes ?? '').match(HEADER_DAY_RE);
        if (h && Number(h[1]) >= day) return i > 0 && msgs[i - 1]?.is_user ? i - 1 : i;
    }
    return null;
}

/** The story day of a message: its own 🗓️ header, or the newest one before it. */
export function dayAtMessage(chat, index) {
    const msgs = Array.isArray(chat) ? chat : [];
    for (let i = Math.min(index, msgs.length - 1); i >= 0; i--) {
        const h = String(msgs[i]?.mes ?? '').match(HEADER_DAY_RE);
        if (h) return Number(h[1]);
    }
    return null;
}

/** The message numbers a log line ends with: "(#412, #415)" → [412, 415]. */
function logLineMessages(line) {
    const out = [];
    for (const g of String(line ?? '').matchAll(/\(([^()]*#\d+[^()]*)\)/g)) for (const n of g[1].matchAll(/#(\d+)/g)) out.push(Number(n[1]));
    return out;
}

/**
 * The log lines that come before message `from`, for a run that reads the story again from there. A line with
 * message numbers is kept when they all come before `from`; a dated line without them when its day comes before the
 * day of `from`; an undated one is kept.
 */
export function keepLogBefore(lines, from, chat) {
    // The day `from` starts: the first header at or after it (a player's message before a new day's first reply
    // belongs to that day), or the newest one before it.
    let fromDay = null;
    for (let i = Math.max(0, from); i < (chat?.length || 0) && fromDay === null; i++) {
        const h = String(chat[i]?.mes ?? '').match(HEADER_DAY_RE);
        if (h) fromDay = Number(h[1]);
    }
    if (fromDay === null) fromDay = dayAtMessage(chat, from);
    return (lines || []).filter((line) => {
        const nums = logLineMessages(line);
        if (nums.length) return Math.max(...nums) < from;
        const d = String(line).match(/^\s*-\s*Day\s+(\d+)/i);
        if (d) return fromDay === null || Number(d[1]) < fromDay;
        return true;
    });
}

/**
 * Where a card's run starts reading the story.
 * @param {object} o
 * @param {'continue'|'stamp'|'start'|'message'} o.choice the window's "Read the story from"
 * @param {number} [o.pick] the message number for 'message'
 * @param {{date: string, day: number|null, from: number|null}} [o.stamp] the card's CANON POINT stamp, its day and first message
 * @param {{day: number|null, storyDate: string}|null} [o.saved] the card's last saved update in this chat
 * @param {boolean} [o.hasLog] whether the card has a log in this chat
 * @param {number} [o.chatLength]
 * @returns {{from: number|null, rebuild: boolean, note: string}} from null: where the log left off
 */
export function readStart({ choice = 'continue', pick = null, stamp = null, saved = null, hasLog = false, chatLength = 0 } = {}) {
    const stampOk = stamp && Number.isInteger(stamp.from);
    if (choice === 'start') return { from: null, rebuild: true, note: 'reads the whole story again' };
    if (choice === 'message') {
        if (Number.isInteger(pick) && pick >= 0 && pick < chatLength) return { from: pick, rebuild: false, note: `reads again from message #${pick}` };
        return { from: null, rebuild: false, note: 'no such message: continues where its log left off' };
    }
    if (choice === 'stamp') {
        if (stampOk) return { from: stamp.from, rebuild: false, note: `reads again from its stamped day, ${stamp.date} (message #${stamp.from})` };
        return { from: null, rebuild: false, note: stamp?.date ? `its stamp (${stamp.date}) isn't in the chat headers: continues where its log left off` : 'no stamp on the card: continues where its log left off' };
    }
    // Where the log left off, unless the card is older than its last saved update (restored, or put back by hand).
    if (hasLog && stampOk && Number.isInteger(stamp.day) && Number.isInteger(saved?.day) && stamp.day < saved.day) {
        return { from: stamp.from, rebuild: false, note: `card stamped ${stamp.date}, but last saved at ${saved.storyDate}: reads again from message #${stamp.from}` };
    }
    return { from: null, rebuild: false, note: '' };
}

// ---------------------------------------------------------------- the story

/** The newest story date from a header like `[ 🕰️ 04:35 PM | 🗓️ Day 1 - Saturday 17 May | 📍 ... ]`. */
export function storyDateFrom(chat, upTo = Infinity) {
    for (let i = Math.min((chat?.length || 0) - 1, upTo); i >= 0; i--) {
        const m = String(chat[i]?.mes ?? '').match(/🗓️\s*([^|\]\n]+)/u);
        if (m) return m[1].trim();
    }
    return '';
}

/**
 * The story text of a message: without the state block, thinking or styles, but with the text of the phone, paper
 * and TV inserts the preset frames between GFX markers (a framed text is part of the story). A frame that holds the
 * state block (its <details> sections) goes.
 */
export function storyProse(mes) {
    return String(mes ?? '')
        .replace(/<internal_states>[\s\S]*?<\/internal_states>/gi, ' ')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ')
        .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--\s*GFX_START\s*-->([\s\S]*?)<!--\s*GFX_END\s*-->/gi, (m, inner) => (/<details\b|<summary\b/i.test(inner) ? ' ' : `\n${inner}\n`));
}

export function tagless(text) {
    return String(text ?? '')
        .replace(/<summary>([\s\S]*?)<\/summary>/gi, '\n## $1\n')
        .replace(/<br\s*\/?>/gi, '\n')
        // (0.13.0) A phone insert is a stack of <div>s (time, bubble, bubble): each one is its own line, so a text
        // isn't glued to the time above it ("11:47 PMYou read me") and can be quoted.
        .replace(/<\/?(?:div|p|li|ul|ol|tr|table|h[1-6]|section|article|blockquote)\b[^>]*>/gi, '\n')
        .replace(/<\/?(?:span|td|th)\b[^>]*>/gi, ' ')
        .replace(/<[^>]+>/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * The story as an ordered list of pieces: Summaryception snippets where the chat has been summarised, raw
 * messages where it hasn't. With `since`, only what comes after that message index (raw messages are used for
 * anything a still-dated snippet doesn't cover, even when Summaryception has hidden them).
 * @param {object[]} chat SillyTavern chat messages
 * @param {object} store chatMetadata.summaryception, if any
 * @param {{userName?: string, since?: number|null, firstRunMessages?: number}} opts
 * @returns {{items: {kind: 'summary'|'message', from: number, to: number, text: string, isUser?: boolean, presence?: string}[], end: number}}
 */
export function storyItems(chat, store, { userName = 'User', since = null, firstRunMessages = 0 } = {}) {
    const msgs = Array.isArray(chat) ? chat : [];
    const end = msgs.length - 1;
    const layers = Array.isArray(store?.layers) ? store.layers : [];
    const layer0 = (Array.isArray(layers[0]) ? layers[0] : []).filter(sn => sn?.text && Array.isArray(sn.turnRange));
    const items = [];
    const msgItem = (i) => {
        const m = msgs[i];
        if (!m || (m.is_system && !m?.extra?.sc_ghosted)) return null;
        const text = tagless(storyProse(m.mes));
        if (!text) return null;
        const who = m.is_user ? userName : (m.name || 'Narrator');
        return { kind: 'message', from: i, to: i, text: `[#${i}] ${who}: ${text}`, isUser: !!m.is_user, presence: physicsText(stateBlock(m.mes)) };
    };

    const firstRun = since === null || since === undefined;
    if (firstRun) {
        // Everything: the whole summary, oldest layer first, then the chat after it.
        const hasSummary = layers.some(l => Array.isArray(l) && l.some(sn => sn?.text));
        if (hasSummary) {
            for (let li = layers.length - 1; li >= 0; li--) {
                for (const sn of Array.isArray(layers[li]) ? layers[li] : []) {
                    if (sn?.text) items.push({ kind: 'summary', from: sn.turnRange?.[0] ?? -1, to: sn.turnRange?.[1] ?? -1, text: String(sn.text).trim() });
                }
            }
        }
        const from = hasSummary
            ? (Number.isInteger(store?.summarizedUpTo) ? store.summarizedUpTo + 1 : 0)
            : (firstRunMessages > 0 ? Math.max(0, msgs.length - firstRunMessages) : 0);
        for (let i = from; i <= end; i++) {
            const it = msgItem(i);
            if (it) items.push(it);
        }
    } else {
        // Only what comes after `since`: the messages themselves, which every log line must quote (0.13.0); a dated
        // summary snippet only where its messages are gone from the chat.
        let i = since + 1;
        while (i <= end) {
            const sn = layer0.find(x => x.turnRange[0] === i);
            let gone = !!sn && sn.turnRange[1] >= i;
            if (gone) for (let k = sn.turnRange[0]; k <= Math.min(sn.turnRange[1], end) && gone; k++) if (msgItem(k)) gone = false;
            if (gone) {
                items.push({ kind: 'summary', from: sn.turnRange[0], to: sn.turnRange[1], text: String(sn.text).trim() });
                i = sn.turnRange[1] + 1;
                continue;
            }
            const it = msgItem(i);
            if (it) items.push(it);
            i++;
        }
    }
    return { items, end };
}

/**
 * Keeps the pieces that involve the character: summary snippets and messages that name them (in the text or in
 * the Physics row of that message's state block), and the player's messages right before or after a kept reply,
 * since those are their actions in the same scene.
 */
export function filterForCharacter(items, names) {
    const keep = items.map(it => mentionsAny(it.text, names) || (it.presence ? mentionsAny(it.presence, names) : false));
    items.forEach((it, k) => {
        if (keep[k] || it.kind !== 'message' || !it.isUser) return;
        const prev = items[k - 1];
        const next = items[k + 1];
        if ((prev && prev.kind === 'message' && !prev.isUser && keep[k - 1]) || (next && next.kind === 'message' && !next.isUser && keep[k + 1])) keep[k] = true;
    });
    return items.filter((_, k) => keep[k]);
}

/** Splits pieces into chunks of about maxChars. */
export function chunkItems(items, maxChars = 24000) {
    const chunks = [];
    let cur = [];
    let size = 0;
    for (const it of items) {
        if (cur.length && size + it.text.length > maxChars) {
            chunks.push(cur);
            cur = [];
            size = 0;
        }
        cur.push(it);
        size += it.text.length + 2;
    }
    if (cur.length) chunks.push(cur);
    return chunks.map(c => ({ items: c, text: c.map(x => x.text).join('\n\n'), to: Math.max(-1, ...c.map(x => x.to)) }));
}

/** A section or row of the state block that holds what a character thinks: guesses, never facts for a card. */
const THOUGHT_RE = /\bthoughts?\b|🧠|💭/iu;

function thoughtRow(t) {
    if (/^[^\p{L}\p{N}]*💭/u.test(t)) return true;
    const label = t.match(/^([^:|]{1,50})[:|]/);
    return !!label && /\bthoughts?\b/i.test(label[1]);
}

/**
 * Rows of the latest state block that name the character (their notebook entries, bond, agenda). Thought rows are
 * left out: what a character thinks or guesses is not something the card may take as fact.
 */
export function trackerLines(chat, names) {
    for (let i = (chat?.length || 0) - 1; i >= 0; i--) {
        const b = stateBlock(chat[i]?.mes);
        if (!b) continue;
        const out = [];
        let section = '';
        for (const line of tagless(b).split('\n')) {
            const t = line.trim();
            if (!t) continue;
            if (t.startsWith('## ')) {
                section = t.slice(3).trim();
                continue;
            }
            if (THOUGHT_RE.test(section) || thoughtRow(t)) continue;
            if (notebookItem(t, names)) continue; // these go to the update as their own block
            if (mentionsAny(t, names)) out.push(section ? `${section}: ${t}` : t);
        }
        return out.join('\n');
    }
    return '';
}

const NOTEBOOK_RE = /^(?:[-*•]\s*|\d+[.)]\s*)?\[R\]/i;

/**
 * The notebook line as it reads, if it is an [R] row that names the character. [T] rows and rows marked Untrue stay
 * in the notebook whatever the cards say, so they stay tracker rows.
 */
function notebookItem(line, names) {
    const t = String(line ?? '').trim();
    if (!NOTEBOOK_RE.test(t) || /\buntrue\b/i.test(t)) return null;
    if (!mentionsAny(t.replace(/[[\]]/g, ' '), names)) return null;
    return t.replace(/^(?:[-*•]\s*|\d+[.)]\s*)/, '');
}

/**
 * The GM's Notebook [R] rows that name the character, from the newest message that has a notebook: what they saw,
 * heard, found out, know or told. The chat preset deletes these rows once every card they name is stamped past their
 * day, so the card has to hold them first.
 */
export function notebookLines(chat, names) {
    for (let i = (chat?.length || 0) - 1; i >= 0; i--) {
        const b = stateBlock(chat[i]?.mes);
        if (!b) continue;
        return tagless(b).split('\n').map(l => notebookItem(l, names)).filter(Boolean);
    }
    return [];
}

// ---------------------------------------------------------------- how long each step thinks (0.14.0)

const DECIDES = {
    log: ['which events of this part go in the log, one line each with its quote', 'every event in the part has its line'],
    update: ['which lines of the card the log changes, and the change for each', 'each log line has a change or needs none'],
    sweep: ['for each listed line, whether it still holds', 'every listed line has a change or a <holds>'],
    portrait: ['how each listed line reads now, from the scenes', 'each listed line is written'],
    check: ['which of the changes break a rule, each problem named once', 'every change has been read once'],
    fix: ['for each listed problem, one fix, drop or keep', 'every listed problem has its answer'],
    coherence: ['which [changed] and [new] lines clash or don\'t read', 'each [changed] and [new] line has been read once'],
    cut: ['which candidates can go', 'every candidate has been looked at once'],
    fill: ['the lines of each section you write: from the story first, made up where it is silent', 'each section you were given is written'],
};

/** The leash on a step's thinking: what it decides, when it's done, and what it leaves to the code. */
export function thinkingLeash(step) {
    const d = DECIDES[step];
    if (!d) return '';
    return `\n\nHOW LONG TO THINK
This step decides only ${d[0]}. One pass: take each item once, decide it in a short note, and go on; you are done when ${d[1]}. Write the blocks in your reply, never in your thinking: think in short notes, not drafts. Don't plan first and write after, don't go back over an item you have decided, and don't count or trim. When you are unsure, leave it as it is and go on. Code checks after you (quotes against the chat, message numbers, dates, counts, the order of lines), so don't. Think a few thousand tokens, not tens of thousands. Write your reply, reasons included, in English.`;
}

/** The most tokens a step may use, thinking included (0.14.0). */
export const STEP_TOKENS = { log: 20000, update: 24000, sweep: 16000, portrait: 16000, check: 12000, fix: 20000, coherence: 10000, cut: 8000, fill: 24000 };

// ---------------------------------------------------------------- step 1: the character's log

export function logSystemPrompt(name, userName) {
    const u = userName || 'the player character';
    return `You keep a dated log of what happens to one character in a long roleplay, so their character card can be updated later. You read one part of the story and list what matters to ${name}.

LIST ONLY
- What ${name} did, said, saw or heard, and who was there.
- What ${name} was told or found out, and who told them.
- Lasting changes for ${name}: moving, a new job, a relationship starting, ending or changing, a secret coming out or being kept, an injury that lasts, a change in how they look, a goal reached or dropped, someone new coming into their life.
- Everything between ${name} and ${u}, including where ${u} says he stands and any terms he sets, in his words.

LEAVE OUT
- Anything ${name} did not see, hear or get told. Other characters' scenes without ${name} are not part of ${name}'s log. Leave such events out completely; don't list them with a note that ${name} missed them.
- Passing moods, small talk and routine that changes nothing.
- How ${u} looks, or what they wear or carry (jewellery, clothes, marks). The story may have made those up.

FORMAT
One line per event, starting with "- ", oldest first:
- [story date as the story writes it, or "undated"]: what happened. Present: who was there. (#message number: "words from that message")
The date only, without the clock time.
Plain words, events not interpretation. Keep each line short. For a text, a note or a screen, say who read it; being in the room is not reading it.
- End every line with the message it comes from, as the story part numbers it, and a few words from that message that show what the line says, copied letter for letter in quotes: (#412: "she sets the key on the counter"). From two messages: (#412: "…", #415: "…"). The card only takes a line whose quoted words are in the message it names; code checks every one. A line taken from a summary, which has no numbers, ends "(summary)", and can't go on the card.
- Words someone said go in quotes exactly as the message has them, never reworded inside the quotes. What ${u} said is logged as his words, in quotes, not as what they mean. An order or a remark about the conversation ("leave her out of this") is not a fact about the person it names.
- When ${u} says where he stands with ${name} or sets a term (what he will or won't do, what he is or isn't jealous of, his rules for the two of them), write it as its own line starting "Stance:", with his words in quotes exactly as he said them. This holds in the middle of a fight too: a warning (you might still lose me), a condition, a refusal to answer until something, a feeling he says he will keep having. One sentence of his per Stance line, the whole sentence in quotes: two such sentences are two Stance lines. Before you finish, read each thing ${u} said in this part once more: a sentence about where he stands that has no Stance line yet gets one. An order or demand for that moment or that conversation (come over, explain it to me, answer the question first) is not a stance: log it as a plain line.
- Log what was said and done. A guess or a suspicion is logged as the character's own ("she wonders what he saw"), never as what happened; a joke is logged as a joke, with who said it.
- A plan or an arrangement for later is logged as a plan ("set dinner for Tuesday 3 June"), never as if it happened. Only a later scene that shows it happen gets its own line.
- Several messages sent in one go are one text: one line per occasion, not per bubble. A phone screen often shows earlier texts again above the new one: log only the texts sent in this scene, on the day they were sent.
- When a relationship or an arrangement ends, the "Lasting" line says so in plain words ("ended the arrangement with him"), using what the character said about it ("two years, ended", "I'm done", "it's over"), not only the steps that led there.
- When someone says something that changes how two people stand with each other, give their words, and give the other person's answer with it. When one asks the other why, log the answer that stood at the end in the answerer's own words, quoted whole. For a line about what someone said, the quote at its end is the sentence that says it, whole, not a few words beside it: the later steps can only quote what the log quotes.
- Name who did or said what exactly as the story says. If the story doesn't make clear who did something, write "unclear who" rather than guessing a name.
- Keep who did what to whom exactly as the story has it, and name the act as the story describes it. Never turn one act into another (touching into sex, a kiss into more), and never merge two people's acts into one.
- When the story contradicts itself (a slip in who did something, an object in two places at once), keep what the rest of the scene supports, or write "unclear".
- The latest word wins. Within one scene, a later order, promise, answer or change of mind replaces an earlier one on the same matter: read the scene to its end and log how it ended, saying it replaced the earlier one. An order or rule given for one moment or one scene (no talking during sex, eyes on the road) is not a lasting change unless the speaker says it is (always, every time, whenever we're together, from now on).
- A "Lasting" line holds only what still holds at the end of this part.
- When ${name} points to an earlier self ("the real me", "who I used to be", "the girl I was with her"), log what they said about that self in their own words, not only the label.
If nothing in this part involves ${name}, reply with exactly: NONE`;
}

export function logUserPrompt({ name, names, text, lastDate }) {
    return `CHARACTER: ${name} (also written as: ${names.join(', ')})
${lastDate ? `The story date before this part: ${lastDate}\n` : ''}
<story_part>
${text}
</story_part>

Write ${name}'s log lines for this part, or NONE.`;
}

/** Log lines from a step-1 reply. */
export function parseLog(reply) {
    const text = String(reply ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
    if (/^NONE\.?$/i.test(text)) return [];
    return text.split('\n').map(l => l.trim()).filter(l => /^[-*•]\s+\S/.test(l)).map(l => `- ${l.replace(/^[-*•]\s+/, '')}`);
}

/** Quoted words in a text (double quotes, straight or curly), split at an ellipsis; only spans of two words or more. */
export function quotesIn(text) {
    const out = [];
    for (const m of String(text ?? '').matchAll(/["“]([^"“”\n]{3,}?)["”]/g)) {
        for (const part of m[1].split(/\.{3}|…/)) {
            const t = part.trim().replace(/^[,;:\s]+|[,;:\s]+$/g, '');
            if (t.split(/\s+/).filter(Boolean).length >= 2) out.push(t);
        }
    }
    return out;
}

const LOG_MARK_RE = /\[(?:quote not found|no source|no quote)\]/;

/** Word-level edit distance, giving up past `limit`. */
function wordDistance(a, b, limit) {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        let low = i;
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (cur[j] < low) low = cur[j];
        }
        if (low > limit) return limit + 1;
        prev = cur;
    }
    return prev[b.length];
}

/**
 * (0.15.4) The chat's own words for a quote the log got a word or two wrong ("when you get mine" for "when I get
 * mine"): the closest run of words in one of the texts, at most one word in five different, with the same first and
 * last word. A quote that narration splits in the chat is mended sentence by sentence; the result is then several
 * quotes. Returns the mended pieces, or null when a piece has no close match.
 */
export function mendQuote(quote, texts) {
    const toks = t => [...String(t ?? '').matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].map(m => ({ w: m[0].toLowerCase().replace(/['’]/g, ''), at: m.index, end: m.index + m[0].length }));
    const pool = (texts || []).filter(Boolean).map(t => ({ text: String(t), tw: toks(t) }));
    const closest = (q) => {
        const qw = toks(q).map(t => t.w);
        if (qw.length < 4) return null;
        const limit = Math.max(1, Math.floor(qw.length / 5));
        let best = null;
        for (const { text, tw } of pool) {
            for (let len = qw.length - limit; len <= qw.length + limit; len++) {
                if (len < 1) continue;
                for (let s = 0; s + len <= tw.length; s++) {
                    if (tw[s].w !== qw[0] || tw[s + len - 1].w !== qw[qw.length - 1]) continue;
                    const d = wordDistance(qw, tw.slice(s, s + len).map(t => t.w), limit);
                    if (d <= limit && (!best || d < best.d)) best = { d, text: text.slice(tw[s].at, tw[s + len - 1].end) };
                }
            }
        }
        return best ? best.text : null;
    };
    const whole = closest(quote);
    if (whole) return [whole];
    const pieces = String(quote).split(/(?<=[.!?…])\s+/).map(p => p.trim()).filter(Boolean);
    if (pieces.length < 2) return null;
    const out = [];
    for (const p of pieces) {
        if (pool.some(x => quoteInText(p, x.text))) { out.push(p); continue; }
        const m = closest(p);
        if (!m) return null;
        out.push(m);
    }
    return out;
}

/** A log line with one quote swapped for the mended pieces, each in the line's own quote marks. */
function swapQuote(line, quote, pieces) {
    const at = line.indexOf(quote);
    if (at < 0) return line;
    const open = /["“]/.test(line[at - 1] || '') ? line[at - 1] : '"';
    const close = /["”]/.test(line[at + quote.length] || '') ? line[at + quote.length] : '"';
    return line.slice(0, at) + pieces.join(`${close} … ${open}`) + line.slice(at + quote.length);
}

/**
 * Checks each log line against the story part it was written from: a line with no message number and no
 * "(summary)" gets " [no source]"; a quote that isn't in that part gets " [quote not found]". Later steps see the marks.
 * @param {string[]} lines from parseLog
 * @param {object[]} items the chunk's items (messages as "[#i] Who: text", summary snippets)
 */
export function checkLogLines(lines, items, chat = null) {
    let all = '';
    const byMsg = new Map();
    for (const it of items || []) {
        const body = String(it?.text ?? '').replace(/^\[#\d+\]\s*[^:\n]{0,80}:\s*/, '');
        all += `\n${body}`;
        if (it?.kind === 'message' && Number.isInteger(it.from)) byMsg.set(it.from, body);
    }
    const msgs = Array.isArray(chat) ? chat : null;
    // (0.13.0) A quote counts when it is in a message the line names (or one either side), as that message was kept.
    const inMsg = (q, nums) => nums.some(n => [n, n - 1, n + 1].some(k => (msgs ? k >= 0 && k < msgs.length && quoteInText(q, keptText(msgs[k])) : byMsg.has(k) && quoteInText(q, byMsg.get(k)))));
    return (lines || []).map((line) => {
        if (LOG_MARK_RE.test(line)) return line;
        let out = line;
        const nums = logLineMessages(line);
        if (!nums.length && !/#\d+/.test(line) && !/\(summary\)/i.test(line)) out += ' [no source]';
        // (0.15.4) A quote a word or two off the chat (a pronoun turned round) is put back in the chat's words.
        const texts = () => nums.length
            ? [...new Set(nums.flatMap(n => [n - 1, n, n + 1]))].map(k => (msgs ? (k >= 0 && k < msgs.length ? keptText(msgs[k]) : '') : (byMsg.get(k) || '')))
            : [all];
        for (const q of quotesIn(out.replace(/^-\s*[^:\n]{0,80}:\s*/, ''))) {
            if (findLoose(all, q) || inMsg(q, nums)) continue;
            const mended = mendQuote(q, texts());
            if (mended) out = swapQuote(out, q, mended);
        }
        const body = out.replace(/^-\s*[^:\n]{0,80}:\s*/, '');
        const qs = quotesIn(body);
        if (qs.some(q => !findLoose(all, q) && !inMsg(q, nums))) out += ' [quote not found]';
        // A line that names messages must quote one of them: the quote is what ties it to the chat.
        else if (nums.length && (msgs || nums.some(n => byMsg.has(n))) && !qs.some(q => inMsg(q, nums))) out += ' [no quote]';
        return out;
    });
}

const STANCE_RE = /^\s*-\s*(?:[^:\n]{0,80}:\s*)?Stance:\s*/i;

/** The "Stance:" lines of a log: where the player character said he stands, or a term he set, in his words. */
export function stanceLines(log) {
    return (log || []).filter(l => STANCE_RE.test(l));
}

/**
 * (0.18.1) The story days that have messages in the chat, from the 🗓️ date in the messages' headers: a message
 * belongs to the day of the last date at or before it.
 */
export function chatDays(chat) {
    const days = new Set();
    let cur = null;
    for (const m of Array.isArray(chat) ? chat : []) {
        const h = String(m?.mes ?? '').match(/🗓️\s*([^|\]\n]+)/u);
        const d = h && h[1].match(/\bDay\s+(\d+)\b/i);
        if (d) cur = Number(d[1]);
        if (cur != null) days.add(cur);
    }
    return days;
}

/** (0.18.1) The day of each log line: its own "Day N", or for an undated line the day of the dated line before it. */
export function logLineDays(log) {
    let cur = null;
    return (log || []).map((l) => {
        const head = String(l).replace(/^\s*[-*•]\s*/, '').slice(0, 60);
        const d = head.match(/\bDay\s+(\d+)\b/i);
        if (d) cur = Number(d[1]);
        return cur;
    });
}

/**
 * (0.18.1) Whether a log line can back a change of an update: it names a message, or its day has messages in the
 * chat to quote. A summary line from a day the chat no longer holds can't: there is nothing left to quote.
 */
export function logLineQuotable(line, day, days) {
    if (/#\d+/.test(String(line))) return true;
    if (!days || !days.size) return true; // a chat without dated headers: nothing to go by
    return day == null ? true : days.has(day); // a day it can't tell: not dropped
}

/**
 * (0.18.1) A change that adds to the card and rests only on log lines that can't back it (summary lines from days
 * the chat no longer holds): nothing the fix step does can source it. Returns the days, or null when it can be fixed.
 */
export function unquotableOnly(op, log, days) {
    if (!op || op.madeUp || op.invalid || op.dropped || op.source !== 'update') return null;
    if (op.type === 'remove' || (op.type === 'edit' && newWordsIn(op.oldLine, (op.result || []).join('\n')).length === 0)) return null;
    const text = String(op.sourceText ?? '').trim();
    if (!text || /#\d+/.test(text)) return null;
    const dayOf = logLineDays(log);
    const index = new Map((log || []).map((l, k) => [String(l).trim().replace(/^[-*•]\s*/, ''), k]));
    const found = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim().replace(/^[-*•]\s*/, '');
        if (!line) continue;
        const k = index.get(line);
        if (k === undefined) return null; // something other than a log line: the fix step may still source it
        if (logLineQuotable(line, dayOf[k], days)) return null;
        found.push(dayOf[k]);
    }
    if (!found.length) return null;
    return [...new Set(found.map(d => (d == null ? 'undated' : `Day ${d}`)))];
}

/**
 * (0.18.1) For the update calls: the log's days the chat has no messages for, whose lines can't back a change.
 * Empty when every day has messages, or the chat has no dated headers.
 */
export function unquotableDaysNote(log, days) {
    if (!days || !days.size) return '';
    const dayOf = logLineDays(log);
    const gone = [...new Set((log || []).map((l, k) => (!/#\d+/.test(l) && dayOf[k] != null && !days.has(dayOf[k]) ? dayOf[k] : null)).filter(d => d != null))].sort((a, b) => a - b);
    if (!gone.length) return '';
    const runs = [];
    for (const d of gone) {
        const last = runs[runs.length - 1];
        if (last && d === last[1] + 1) last[1] = d;
        else runs.push([d, d]);
    }
    const named = runs.map(([a, b]) => (a === b ? `Day ${a}` : `Day ${a} to Day ${b}`)).join(', ');
    return `THE DAYS THE CHAT NO LONGER HAS: ${named}. The log lines from ${runs.length === 1 && runs[0][0] === runs[0][1] ? 'that day' : 'those days'} (and the undated lines that follow them) are summaries with no message left to quote, so they can't back a change: read them to understand the story, and write no change that rests on them alone.`;
}

/**
 * The stance lines the card doesn't hold: none of their quoted words are in the entry for the player character
 * (a line without quotes: no line of the entry has most of its words).
 */
export function missingStances(stances, cardText, personaNames = []) {
    const lines = String(cardText ?? '').split(/\r?\n/);
    const all = [...personaEntryLines(cardText, personaNames)];
    // (0.14.0) Only the Knows list counts: his words in Shared history don't hold a stance.
    const of = listBlocks(lines);
    const knows = all.filter(i => of[i] >= 0 && of[i] !== i && fieldLabel(lines[of[i]]) === 'knows').map(i => lines[i]);
    const entry = knows.length ? knows : [];
    return (stances || []).filter((st) => {
        const body = String(st).replace(STANCE_RE, '').replace(/\s*\((?:#\d+[^)]*|summary)\)\s*$/, '');
        const qs = quotesIn(body);
        if (qs.length) {
            // The first thing he said, of four words or more, is in one Knows item as he said it.
            const main = qs.find(q => q.split(/\s+/).length >= 4) || qs[0];
            return !entry.some(l => quotesIn(l).some(x => quoteInText(main, x) || (x.split(/\s+/).length >= 4 && quoteInText(x, main))));
        }
        const w = sigWords(body.replace(/\s*\((?:#\d+[^)]*|summary)\)\s*$/, ''));
        if (!w.size) return false;
        return !entry.some(l => overlap(w, sigWords(l)) / w.size >= 0.6);
    });
}

/** Whether a change writes a Knows item that holds a stance from the log (its source quotes a "Stance:" line, or it quotes his words from one). */
export function isStanceItem(op, stances = []) {
    if (op?.list !== 'knows' || !Array.isArray(op.result)) return false;
    if (/\bStance:/i.test(String(op.sourceText ?? ''))) return true;
    const qs = quotesIn(op.result.join('\n'));
    return qs.some(q => (stances || []).some(st => findLoose(st, q)));
}

// ---------------------------------------------------------------- step 2: the card update

/** Where each kind of fact lives, so the card says everything once. */
function sayItOnce(u) {
    return `SAY IT ONCE
Each fact lives in one section, its home. Write a new fact in its home only, and don't restate it anywhere else.
- An event goes in Shared history, dated, and, only if it changes how they act from now on, in one behaviour line. Now, Wants, Hides, Speech, As it grows and INTIMACY never retell it.
- Anything involving ${u}, even when other people were there too: only in their entry for ${u} under RELATIONSHIPS. Never in HISTORY or KNOWLEDGE. Another person's entry mentions ${u} only for what is about that person (what they hide from that person, for example).
- An event with another person who has an entry: that person's entry (a few words in Shared history, or their Now line), not HISTORY.
- HISTORY only gets life changes (moving, a job, a break-up, a lasting injury) and events with nobody who has an entry.
- What they found out: KNOWLEDGE, only when it is not already an event anywhere in the card.
- What they hide: SECRETS. A Hides line in a relationship entry names the secret in a few words.
- A secret is out only when the log shows that exact fact told to someone or seen by them. Something like it happening in front of them (crying, a fight, a phone call) does not reveal it. Before you change who a secret is hidden from, read the Hides line in that person's entry; change both or neither.
- A Knows line, and KNOWLEDGE, holds only what this character found out. What they told someone else is an event: Shared history, or nowhere.
- What they fear or resent: the fear section, not PERSONALITY.
- Where they stand in a group: STANDING.
- Where things stand now (who they live with, work for, are with): IDENTITY, or the Now line of that person's entry, in a few words, without the date or how it happened. The event, dated, goes in HISTORY or that person's Shared history.
- A number (money, a count, an age, a distance) for one thing lives on one line. Other lines name the thing without the figure. Two lines never give different figures for the same thing.
- Never add a line the card already says somewhere else. A different angle is not a repeat: one entry says what happened between those two, SECRETS says who it is hidden from, another person's entry says how it touched them. The same fact told the same way twice is a repeat.`;
}

/** What survives when lines are condensed, in order; what goes first. */
function keepWhatMatters(u) {
    return `WHAT TO KEEP WHEN YOU CONDENSE
Drop first: objects, places, logistics, what was bought, carried or driven, where someone was dropped off, who arrived when. Keep, in this order:
a) words either person said that changed how they stand with each other, in their own words;
b) the character's answer to a charged line, together with the line. Never keep an answer without what it answered, and never keep a line without the answer that followed;
c) comparisons the character draws between ${u} and someone else;
d) the character's stated stance on what they saw or did;
e) the character's own summing-up of the other person or of their own situation;
f) anything another line of the card refers back to (when a Wants or Speech line depends on something that was said, keep what was said).
Shortening keeps the meaning: keep conditions and qualifiers such as when, usually, after, only if.
Never soften, censor or drop explicit or sexual facts; keep them in the card's own words.`;
}

/** How to handle names and contradictions; both end up as warnings in the review. */
const CHECKS = `NAMES AND CONTRADICTIONS
- Write a name for who did something only when the log or the card says it plainly. If you are not sure who did it, leave that fact out.
- Keep who did what to whom exactly as the log has it, and name each act as the log does. Never turn one act into another (touching into sex, a kiss into more), never swap who watched and who acted, and never merge two events into one. When the same event goes into two entries, both must say the same thing.
- A Speech line says how this character talks to that person. What the other person says, thinks or calls them is not Speech; leave it out or put it in Shared history.`;


const KEEP_IT_SHORT = `KEEP IT SHORT AND PLAIN
The roleplay model reads the whole card on every turn, so every line costs on every reply, and it copies the way the card is written.
- Shared history: one line per scene (a text exchange is a scene, a visit is a scene), however many beats it had. The line holds one beat: the one that changed where the two stand, with the words that changed it, quoted, in one sentence, even where older lines on the card hold more. Every other beat is left out, however big; a stance from the scene is in Knows, so a line never quotes the player character's words that are a stance. When one asked the other a question that decides where they stand (why, whether) and got an answer, the beat is that answer, in the answerer's words. A reason or answer that was taken back, or that the other person rejected in the scene, is not the beat; keep the one that stood at the end. Pick the beat, then write the line once. Don't count or trim lines: one scene, one line.
- The date is enough. Leave out clock times unless the time itself matters (a deadline, a near miss).
- Each line is one plain sentence: when, who did what, to whom. Write it so someone who never read the scene understands it: full words, no shorthand, no phrase that only makes sense if you remember the scene.
- Write like the rest of the card: flat facts. No literary turns, no lines that land, no summing up, no clothes, rooms, weather or other colour.
- Only events where this character acted, or that changed what they do, want or know from now on. Leave out what happened to the people around them (someone's car, someone else's news) unless it changed something for this character. A scene that changed nothing for them gets no line.
- A Shared history line records what happened and what was said. How the character took it is left out, or said as that moment's act ("answered flat and set a condition"), never as a manner phrase that reads like a trait ("without performing hurt", "refused to", "never shows", "as always").
- A line that records what someone said quotes their words exactly as the log has them; part of a quote is fine. Never reword them, and never add to them: no "saying … that …" in other words.
- When a new fact replaces an old one, change the old line instead of adding a new one. Never merge two lines into one.
- The exception: the Now, Wants, Hides and Speech lines of the entry for the player character describe how things stand with them in a few plain sentences. Shorten those, but never down to a label.`;

/** "CARD SIZE" line for the prompts. */
export function sizeNote(tokens, limit, { tighten = false } = {}) {
    if (!limit) return `CARD SIZE: about ${tokens.toLocaleString('en-US')} tokens.`;
    const over = tokens > limit;
    const what = tighten
        ? (over ? 'The card is over the limit: cut until it is under, without losing what drives the character.' : 'Keep it under the limit.')
        : (over
            ? 'The card is already over the limit. Still put every lasting fact on it, as short as it can be: change an existing line rather than add one, and cut what a new fact replaces. Tighten shortens the card later; a missing fact can\'t be added back that way.'
            : 'Your changes must not take the card over the limit.');
    return `CARD SIZE: about ${tokens.toLocaleString('en-US')} tokens. LIMIT: ${limit.toLocaleString('en-US')} tokens. ${what}`;
}

/** "STORY DAYS" for the prompts: how each day of the story is written in the chat headers. */
export function storyDaysNote(dates) {
    if (!dates || !dates.size) return '';
    const days = [...dates.entries()].sort((a, b) => a[0] - b[0]).slice(-60).map(([, full]) => full);
    return `STORY DAYS (write dates in this form): ${days.join('; ')}`;
}

/** The rules for writing changes, shared by the update step and the fix step. */
function updateRules(u, { portrait = false, stale = true } = {}) {
    void portrait; // (0.15.0) lines another step writes are left out of the card, not ruled out here
    const untrue = stale
        ? `- A line the new fact makes untrue (the old home, an arrangement that ended, a rule now broken): cut the clause that is no longer true, or put it in the past tense. Never restate the event in that line; the event lives only in its Shared history line.`
        : `- When a new fact's home already has a line about it, change that line instead of adding one. Other lines that still assume the old situation are fixed by another step; don't look for them.`;
    return `WHAT TO CHANGE
- Only what will still be true weeks of story time from now: who they are with and on what terms, where they live and work, what they now know, secrets that came out, goals reached or dropped, people who came into or left their life, lasting changes to how they look.
- Never write a passing state into the card: mood, where they are right now, what they are doing that day, injuries that heal within days, plans for the day. The game tracks those itself.
- A plan, a promise for later or a date set for something (dinner next week, Tuesday 3 June) is a plan: a dated line in Shared history saying it was set. It becomes an event only where a later log line shows it happen, and a habit only where the log shows it happen on more than one day. One act is history, not behaviour: a behaviour line (ORDINARY DAY, Now, SMALL HABITS, INTIMACY, PERSONALITY) needs the act on more than one day, or the character saying it is theirs (always, every time, I like it when).
- Never write how ${u} looks or what they wear or carry (jewellery, clothes, marks, their body). Those are for ${u} to decide, and the story may have made them up. Keep the act and leave out the detail.
- Use only facts the log or the card states. Add no causes, reasons, motives, feelings or details the log doesn't give (why someone came, what they had just finished, that something was unannounced). Check every fact you write against the rest of the card too: if the card says something happened before, don't write that it never did.
- What a character thinks, guesses, suspects or jokes is not a fact. A suspicion goes in as one ("Suspects W, no confirmation", or a question in their own words: "wants to know where he was that night"), never as an event no scene showed ("what he saw there that night"). A joke or a nickname said once is that day's words, not a fact or a habit. Every new trait or behaviour line needs a log line that shows it; quote that line in the source.
- Count by occasion, never by message bubble: texts sent together are one text. Write what was done and when ("texted him on Day 32 and Day 33"), never a running count or a verdict ("five times", "has not stopped since").
${untrue}
- When you are unsure whether a fact holds, or whether a line needs a change, leave the line as it is and go on. Don't argue it.
- The latest word wins. Within one scene a later order, promise or answer replaces an earlier one on the same matter, and an order or rule given for one moment or one scene (no talking during sex, eyes on the road) is not a lasting rule unless the speaker says it is (always, every time, from now on) or later scenes keep it up. A log line marked Lasting can be wrong about this: check it against the log lines after it from the same scene.
- When an event shows a lasting change in how they talk, cope or behave with one person, it goes in that person's entry: its Now and Speech lines say how they are with that person now. A general line (in PERSONALITY, SPEECH AND VOICE, SMALL HABITS, COPING, LIKES or FEARS) that it contradicts gets a sentence of its own about that person ("With ${u} she cries in front of him."), replacing any earlier words about them in that line. Never join it onto another sentence with a comma or a semicolon. When the change is with everyone, change the general line itself.
- When the character points to an earlier self ("the real me", "who I used to be", "the girl I was with her"), write what that self is like (how they talked, what they did, what made them happy) from the card and the story, never only the label or the few words a scene used about it.
- PERSONALITY changes only when the log shows a lasting change over many scenes and days, not after one event. Events change mood, closeness and choices, not who someone is. If you do change a PERSONALITY line, say in the reason which events show it.
- BODY changes only for something lasting on the body: a new tattoo, a piercing, a scar. Never marks, bruises, soreness or anything that fades within days.
- INTIMACY changes when the story lastingly changes how they are in bed: a first time, experience gained, something they now like or refuse. Rewrite the line that no longer holds as a description of how they act and how their voice changes, never as a quoted line or a list of words.
- Name body parts by their plain word (breasts, nipples, pussy, lips, clit, cock, balls, ass), never a stand-in (the pink of her, her sex, down there). The roleplay model copies the card's wording into the story.
- If the entry for ${u} says they have not met and now they have, change its lines into an entry for someone they know: Wants, Hides, a Speech line that says what they do when they talk to ${u} now (in front of whom, how close they stand, what they say first, what they do when they get nothing back), and Shared history.

${sayItOnce(u)}

${KEEP_IT_SHORT}

${CHECKS}

HOW TO WRITE A CHANGE
- In <source>, name the log lines the change rests on by their numbers (L12, L15), then write the line from them and nothing else. A log line is a source as a whole: code checks its quote against the chat, and every quote you write, so you don't: copy quotes from the log line as they stand. A line marked [quote not found], [no quote] or [no source], or one from a summary, is not a source.
- A change only rewrites the lines it names. Every other line of the card stays exactly as it is.
- A Knows line about ${u} that comes from his words quotes his words, and says what his words say: no more, and nothing else.
- A behaviour line (Speech, Wants, PERSONALITY, SMALL HABITS, INTIMACY, ORDINARY DAY) needs log lines from two different days in its source, or the character's own words saying it is theirs ("I always…", "I want…", "that's how I am").
- To change part of a line: quote the words to change exactly in <find>, and give what replaces them in <new>. Every other word of the line stays as it is. Use this for any line longer than about thirty words. To add words at the end of a line, quote its last few words in <find> and repeat them in <new> with the addition.
- When you change part of a line, read the whole line as it will read afterwards against what is true now. Every clause in it must still be true; change any that isn't, with a longer <find> or by giving the whole line.
- Every fact you write must agree with your other changes and with the rest of the card.
- To change a short line as a whole: give the whole line as it should read in <new>, without <find>. Keep every clause of the old line that the story hasn't contradicted word for word, punctuation included; change only the words that are no longer true.
- A line that lists what someone wants, likes, fears, knows or hides grows: add the new part and keep the earlier parts that still hold. Replace a part only when the log shows it ended, and say so in the reason.
- To add a line: say which existing line it goes after, and write it with the same leading spaces, bullet and field label as the lines around it. Code puts dated lines in date order, and lines of the same day in the order you write them.
- Remove a line, or words from a line, only when the log shows they are no longer true or the card already says them elsewhere. A removal's <source> is the number of the log line that shows it is no longer true (L12), or "line N" for the line that already says it.
- Never write line numbers into the text.
- KNOWLEDGE lines use: "Knows X. Learned it from Y on [date]." / "Believes Z. Z is false." / "Suspects W, no confirmation."
- RELATIONSHIPS: one entry per person, as things stand now. If two people have stopped speaking or got together, the entry's Now line says what the character does now.
- Now, Wants, Hides and Speech lines say how things stand today, in two to five plain sentences. To change one, rewrite the whole line from how the newest scene ended: never add a clause to the end, never chain dates ("since Day 6 …; since Day 7 …"). What happened, and when, goes in Shared history.
- In the entry for ${u}, keep a Knows list of what this character has learned about ${u}: his past, family, habits, plans, what he told them about other people, and where he stands with them and the terms he set (what he will and won't do, what he is or isn't jealous of, his rules for the two of them), each with its date, even when said in passing. A stance stays until he takes it back on screen. Knows holds only what this character learned about ${u}; what they told ${u} about themselves is Shared history, or nowhere. One short item each, with who told them when it wasn't ${u}. Add what was learned in the days the log covers; remove an item only when the story has made it untrue. A stance or term he states (every "Stance:" log line) goes in Knows with his words in quotes, as an item like: "his words" (him, [date]). Each line he said is its own item, even two from the same moment: two lines, two items. Nothing in an item but his words and the date: no reading of what he meant. Shared history doesn't repeat a stance; it lives in Knows only.
- A list in a relationship entry (Knows, Shared history) has its label once, as a heading line, and its items under it as plain lines indented like the Shared history lines ("  - his mother killed herself."). When the entry has no Knows section yet, create the heading line "- Knows:" the first time, with each item under it. Never repeat the label on every line. New items go after the last line of that block, all in one change.
- NOTEBOOK lines (when given) are the game's record of what people saw, heard, found out, know and told. The game deletes them once the card is updated, so every line that names this character as telling, being told, seeing, overhearing, finding out or knowing something, and that the card doesn't hold yet, becomes a change:
  - what ${u} told them: the Knows list of their entry for ${u}; where ${u} stands with them and the terms he set: the Knows list;
  - what they told ${u}: that entry's Shared history, short;
  - anything else they found out or were told: KNOWLEDGE, or the entry for the person it is about;
  - a secret: SECRETS, saying who knows it and who it is kept from ("kept from the group chat", "she has told no one").
  A line that only mentions this character as what other people talk about is not something they know; leave it.
- If the log has something lasting between this character and a named person who has no entry yet (terms agreed, a relationship, a conflict that goes on), add an entry for them at the end of RELATIONSHIPS: their name in capitals as a heading line, then the field lines the other entries use (Now, Wants, Speech, Shared history), each short.
- Dates: write the story's day and date in full, the way the chat headers do (for example "Day 3 - Monday 14 October"; see STORY DAYS). Never use words that count from a day: today, tonight, this morning, yesterday, last night, tomorrow, this week, "three days ago", or running counts like "four days clean". Give a count the date it started instead. Spoken lines in quotes keep their own words.
- Keep the card's prose flat and plain: facts, behaviour, things said. No flourishes, no summing up, no interpretation. Write what the character does, never what they don't do.`;
}

const CHANGE_FORMAT = `<change type="edit" line="57">
<source>L12, L15 (the numbers of the log lines it rests on)</source>
<find>the exact words in line 57 to change</find>
<new>what replaces them</new>
<reason>anything the source alone doesn't show, if needed</reason>
</change>
<change type="edit" line="12">
<source>L12</source>
<new>the whole short line as it should read</new>
</change>
<change type="add" after="80">
<source>L12</source>
<new>the new line</new>
</change>
<change type="remove" line="12">
<source>L12 (the log line that shows it is no longer true), or "line 40" when line 40 already says it</source>
<reason>which of the two</reason>
</change>`;

export function systemPrompt(userName, { portrait = false, now = true } = {}) {
    const u = userName || 'the player character';
    return `You update one character card for a long-running roleplay so it matches what has happened in the story. The roleplay model reads this card on every turn and treats it as the truth about the character. You get the card with numbered lines and a dated log of what happened to the character since the card was last updated. The log already holds only what the character did, saw or was told.

You don't rewrite the card. You return a short list of changes to single lines. Every line you don't name stays exactly as it is.

${updateRules(u, { portrait, stale: false })}

WHAT TO RETURN
${now ? `First, at most five short lines of what ended or changed for good, as of the newest date in the log: where they live and with whom, who they are with and on what terms, what they left or ended. Code uses these to find the lines that rested on what ended.
<now>
- one fact per line
</now>
Then go` : 'Go'} through the log once, in order. This step only puts the log's new facts on the card; whether the lines already on it still hold is tested by another step. The log can begin on the day the card was last updated, so its first lines may already be on the card: where the card has a line for that scene, leave it as it is. For each log line, decide whether it puts a lasting fact on the card, and if it does, write that change block right away, in this form:
${CHANGE_FORMAT}
Don't plan the changes first and write them after, and don't go back over a log line you have answered. Code puts additions in date order, and lines of the same day in the order you write them. Change lines in the card you are given; never change CANON POINT, the lines above the first section, or a quoted sample line. Most log lines change nothing on the card: note "no change" and go on. If nothing in the log changes these lines, return only <none/>.
At the very end, on its own line, write the newest story date in the log: <storydate>...</storydate>`;
}

/** "HISTORY (lines 58-68)" for each section the update may touch. */
export function sectionSpans(text, ranges) {
    const lines = String(text ?? '').split(/\r?\n/);
    return ranges.map((r) => {
        let end = r.end - 1;
        while (end > r.start && !lines[end].trim()) end--;
        return `${r.title} (lines ${r.start + 1}-${end + 1})`;
    });
}

function notebookBlock(title, notebook, { must = true } = {}) {
    const what = must
        ? `the game deletes these lines once this card is updated, so afterwards the card is the only record; every line where ${title} tells, is told, sees, overhears, finds out or knows something must be on the card`
        : 'a source, like the log';
    return `NOTEBOOK: THE GAME'S RECORD OF WHAT PEOPLE SAW, HEARD, FOUND OUT, KNOW AND TOLD, LINES NAMING ${title} (${what}):\n<notebook>\n${notebook.join('\n')}\n</notebook>`;
}

export function userPrompt({ card, title, sections, log, trackers, storyDate, tokens = 0, limit = 0, days = '', notebook = [], scope = '', now = true }) {
    const parts = [];
    parts.push(`CHARACTER CARD: ${title} (each line starts with its number)\n<card>\n${card}\n</card>`);
    void tokens; void limit; // (0.15.0) size is the cut step's work only
    parts.push(`SECTIONS YOU MAY UPDATE: ${sections.join(', ')}`);
    parts.push(`WHAT HAPPENED TO ${title} SINCE THE CARD WAS LAST UPDATED (oldest first; name a line by its L-number):\n<log>\n${numberLog(log)}\n</log>`);
    if (trackers) parts.push(`THE GAME'S TRACKER ROWS ABOUT ${title} FROM THE LATEST TURN (the current situation; use them for what they know and where things stand, never copy a passing mood into the card):\n<trackers>\n${trackers}\n</trackers>`);
    if (notebook.length) parts.push(notebookBlock(title, notebook));
    if (storyDate) parts.push(`CURRENT STORY DATE: ${storyDate}`);
    if (days) parts.push(days);
    if (scope) parts.push(scope);
    parts.push(now
        ? `List what ended or changed for ${title}, then the changes to the card. Return only the <now> block, the <change> blocks (or <none/>) and the <storydate> line.`
        : `Write the changes to the card for ${title}. Return only the <change> blocks (or <none/>) and the <storydate> line.`);
    return parts.join('\n\n');
}

/** The log with each line numbered ("L1| - Day 34: …"), so a change names its source by number (0.15.0). */
export function numberLog(log) {
    return (log || []).map((l, k) => `L${k + 1}| ${l}`).join('\n');
}

/**
 * A source written as log line numbers ("L12, L15") as the log lines themselves, for the code checks and the
 * review (0.15.0). Anything else in the source (an old-style copied line, "line 40") is kept as it is.
 */
export function expandSource(sourceText, log) {
    const t = String(sourceText ?? '').trim();
    if (!t) return t;
    if (!/\bL\d{1,4}\b/.test(t)) return t;
    const out = [];
    const rest = t.replace(/\bL(\d{1,4})\b(?:\s*[-–]\s*L?(\d{1,4}))?/g, (m, a, b) => {
        const from = Number(a);
        const to = b ? Number(b) : from;
        for (let k = from; k <= Math.min(to, from + 30); k++) if (log[k - 1]) out.push(log[k - 1]);
        return ' ';
    }).replace(/^[\s,;:.()-]+|[\s,;:.()-]+$/g, '').replace(/^(?:and|the log lines?|log lines?|lines?)\b[\s,]*/i, '').trim();
    if (rest && /[\p{L}]{3}/u.test(rest)) out.push(rest);
    return out.join('\n');
}

/**
 * (0.17.4) A source that names a notebook line ("Notebook 23") as that line itself: the notebook line the change's new
 * text shares most words with. The model sees the notebook without its numbers, so the number can't be looked up.
 */
export function expandNotebook(sourceText, newText, notebook = []) {
    const t = String(sourceText ?? '');
    if (!notebook.length || !/\bnotebook\b/i.test(t)) return t;
    const words = s => new Set((String(s).toLowerCase().match(/[\p{L}]{4,}/gu) || []));
    const want = words(newText);
    let best = null;
    let score = 0;
    for (const n of notebook) {
        const w = words(n);
        const hit = [...want].filter(x => w.has(x)).length / Math.max(1, want.size);
        if (hit > score) { score = hit; best = n; }
    }
    if (!best || score < 0.25) return t; // (0.17.5) the notebook often words it differently
    return t.replace(/\bnotebook(?:\s+(?:line|row|entry))?\s*#?\d*/i, '').replace(/^[\s,;]+|[\s,;]+$/g, '').split('\n').concat(best).filter(x => x.trim()).join('\n');
}

// ---------------------------------------------------------------- fixing what the check found

export function fixSystemPrompt(userName, { portrait = false, compact = false } = {}) {
    const u = userName || 'the player character';
    if (compact) return compactFixPrompt(fixSystemPrompt(userName, { portrait }), u);
    return `You proposed changes to one character card for a long-running roleplay. A checker compared them with the log and with the card and found problems. Fix them. The roleplay model reads this card on every turn and treats it as the truth about the character. Line numbers always refer to the card as it is now, before any change.

${updateRules(u, { portrait, stale: false })}

A change marked MADE UP was written on purpose where the story is silent, to fill the card: never drop it or cut parts of it for having no source. Fix only the rule it breaks, in its own words otherwise.

WHAT TO RETURN
For each change the checker flagged, return one of these:
- a corrected version, with op set to the change's number. It may change a different line or be a different kind of change (for example an edit of the line that already covers the event instead of a new line):
${CHANGE_FORMAT.replace(/<change type/g, '<change op="3" type')}
- <drop op="3"><reason>why it goes</reason></drop> when the change shouldn't be made at all (it repeats the card, it isn't in the log, it is a passing state). A Knows item about where ${u} stands or a term he set is never dropped: fix what the checker found by quoting his words from the log.
- <keep op="3"><reason>why the checker is wrong, quoting the log</reason></keep> when the checker is wrong and the change is right as it is.
For the notebook lines the checker found missing: put them on the card in the places the NOTEBOOK rule above gives them. All the items that go in the same block are one change: one <change> without op, its <new> holding every item as a plain line, placed after the last line of that block, with missing set to all their numbers (<change missing="1,3,4" type="add" after="80">). When the entry for ${u} has no Knows section yet, that change starts with the heading line "- Knows:".
For each stance under STANCES THE CARD DOESN'T HOLD YET: add it to the Knows list of the entry for ${u}, his words in quotes, with its date. All of them are one change: one <change> without op, its <new> holding every item as a plain line, placed after the last line of that Knows list, with stance set to all their numbers (<change stance="1,2" type="add" after="80">). A stance is never left out.
For each line under LINES ALREADY ON THE CARD THAT BREAK A RULE: a change without op that fixes what is named, with lint set to the line's number (<change lint="19" type="edit" line="19">). Change only the words that break the rule: every other word of the line stays exactly as it is (use <find> for the words you change). For a line that says the same thing as another line of its section, keep the event in the first line and say the rest of this one without it, in the past tense where it has ended ("Her terms with him were: …").
For each line under LINES WRITTEN BEFORE THE CHANGE: cut the clause that is no longer true or put it in the past tense, keeping every other word (<change before="19" type="edit" line="19">), or remove the line when all of it rested on what ended (<change before="19" type="remove" line="19">). Never restate the event that ended it. When what ended doesn't touch what the line says: <holds line="19">untouched</holds>; don't look for a log line to back it. When it still holds and a log line from that day or later shows it: <holds line="19">L12</holds>. When you are unsure: <holds line="19">unsure</holds>, and the line stays as it is; the moment you go back on a line, write unsure and go on.
For each stale line the checker listed: a change without op that makes the line true again, with stale set to the line's number (<change stale="19" type="edit" line="19">), keeping every part of the line that still holds. Changes outside SECTIONS YOU MAY UPDATE are reviewed by hand. If the checker was wrong about the line, keep it by naming the log line that shows it still holds: <holds line="19">L12</holds>. A stale line with no change and no <holds> stays as it is and is listed for the player.
Fix only what the checker found. The changes it didn't flag are kept as they are, so don't repeat them and don't add what they already add.`;
}

export function fixUserPrompt({ card, title, sections, log, trackers, storyDate, ops, problems, stale, tokens = 0, limit = 0, days = '', missing = [], notebook = [], stances = [], lint = [], before = [], changeDay = '', round = 1, brief = [] }) {
    const parts = [];
    if (round >= 2) parts.push('SECOND AND LAST ROUND. What is listed below still fails after your first fix. A change that still fails after this round is dropped, and its line stays as it was. A line already on the card that still breaks a rule, or a stale line with no change and no <holds>, is removed.');
    parts.push(`CHARACTER CARD: ${title} (each line starts with its number)\n<card>\n${card}\n</card>`);
    void tokens; void limit; // (0.15.0) size is the cut step's work only
    parts.push(`SECTIONS YOU MAY UPDATE: ${sections.join(', ')}`);
    parts.push(`WHAT HAPPENED TO ${title} SINCE THE CARD WAS LAST UPDATED (oldest first; name a line by its L-number):\n<log>\n${numberLog(log)}\n</log>`);
    if (trackers) parts.push(`THE GAME'S TRACKER ROWS ABOUT ${title} FROM THE LATEST TURN:\n<trackers>\n${trackers}\n</trackers>`);
    if (notebook.length) parts.push(notebookBlock(title, notebook));
    if (storyDate) parts.push(`CURRENT STORY DATE: ${storyDate}`);
    if (days) parts.push(days);
    parts.push(`YOUR CHANGES:\n${ops.map(describeOp).join('\n\n')}`);
    if (brief.length) parts.push(`YOUR OTHER CHANGES, IN SHORT (other requests handle them; here only so you see what else the card gets):\n${brief.map(briefOp).join('\n')}`);
    const found = [];
    for (const p of problems) found.push(`#${p.id} ${KIND_WORD[p.kind] || p.kind.toUpperCase()}: ${p.text}`);
    if (found.length) parts.push(`WHAT THE CHECKER FOUND IN YOUR CHANGES:\n${found.join('\n')}`);
    if (stale.length) parts.push(`STALE LINES THE CHECKER FOUND (the log shows they are no longer true):\n${stale.map(x => `line ${x.line} (${x.label}): ${x.text}`).join('\n')}`);
    if (missing.length) parts.push(`NOTEBOOK LINES THE CARD DOESN'T HOLD YET (the game deletes them after this update):\n${missing.map((m, k) => `${k + 1}. ${m}`).join('\n')}`);
    if (stances.length) parts.push(`STANCES THE CARD DOESN'T HOLD YET (where he stands, or a term he set, in his words):\n${stances.map((m, k) => `${k + 1}. ${m}`).join('\n')}`);
    if (lint.length) parts.push(`LINES ALREADY ON THE CARD THAT BREAK A RULE:\n${lint.map(x => `line ${x.line} (${x.label}): ${x.text}\n  -> ${x.problem}`).join('\n')}`);
    if (before.length) parts.push(`LINES WRITTEN BEFORE THE CHANGE${changeDay ? ` ON ${changeDay}` : ''} (something they may rest on ended or changed; rewrite, remove, or keep with a log line from ${changeDay || 'that day'} or later):\n${before.map(x => `line ${x.index + 1} (${x.label}): ${x.text.trim()}`).join('\n')}`);
    // (0.15.10) Name only what this request holds: the fix goes out in parts, side by side.
    const todo = [found.length ? 'the flagged changes' : '', stale.length ? 'the stale lines' : '', missing.length ? 'the missing notebook lines' : '', stances.length ? 'the missing stances' : '', lint.length ? 'the lines that break a rule' : '', before.length ? 'the lines written before the change' : ''].filter(Boolean);
    parts.push(`Fix ${todo.length ? todo.join(', ') : 'what is listed'}, and nothing else: other requests handle the rest at the same time. Return only <change>, <drop>, <keep>${before.length || stale.length ? ' and <holds>' : ''} blocks.`);
    return parts.join('\n\n');
}

// ---------------------------------------------------------------- tighten

const NEW_MARK = '[new] ';

/** Lines of the original card, trimmed, for telling original lines from lines added in play. */
export function originalLineSet(original) {
    return new Set(String(original ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean));
}

/**
 * The card with every line that isn't in the original marked "[new] ", for the given ranges only.
 * @returns {{text: string, newLines: number}}
 */
export function markNewLines(content, original, ranges, { also = null } = {}) {
    const lines = String(content ?? '').split(/\r?\n/);
    const orig = originalLineSet(original);
    if (also) for (const i of also) orig.delete(String(lines[i] ?? '').trim());
    const inRange = new Set();
    for (const r of ranges) for (let i = r.start + 1; i < r.end; i++) inRange.add(i);
    let newLines = 0;
    const out = lines.map((l, i) => {
        if (!inRange.has(i) || !l.trim() || orig.has(l.trim()) || headingInfo(l)) return l;
        newLines++;
        return NEW_MARK + l;
    });
    return { text: out.join('\n'), newLines };
}

/**
 * Lines of the player's own entry under RELATIONSHIPS (without its name line). That entry is written in play, so
 * Tighten may condense it like lines updates added.
 */
export function personaEntryLines(text, personaNames) {
    const lines = String(text ?? '').split(/\r?\n/);
    const out = new Set();
    const names = (personaNames || []).map(n => String(n).toLowerCase()).filter(Boolean);
    if (!names.length) return out;
    const rel = sectionRanges(text).find(r => r.kind === 'relationships');
    if (!rel) return out;
    let inEntry = false;
    const esc = n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const atStart = (t) => {
        const head = t.split(/\s*[([—–:]/)[0].replace(/[*_#]/g, '').trim().toLowerCase();
        return !!head && names.some(n => new RegExp(`^${esc(n)}($|[^\\p{L}])`, 'u').test(head));
    };
    for (let i = rel.start + 1; i < rel.end; i++) {
        const raw = lines[i];
        const h = headingInfo(raw);
        // A heading that starts with the player character's name, whatever follows in brackets, opens their entry,
        // even one too long for an ordinary heading.
        const named = !/^\s/.test(raw) && !/^[-*•]\s/.test(raw.trim()) && /^[*_#\s]*\p{Lu}{2,}/u.test(raw) && atStart(raw.trim());
        if (h || named) {
            inEntry = named || names.some(n => new RegExp(`(^|[^\\p{L}])${esc(n)}($|[^\\p{L}])`, 'u').test(h.core.toLowerCase()));
            continue;
        }
        if (inEntry && raw.trim()) out.add(i);
    }
    return out;
}

/** Takes off the [new] and [changed] marks the review steps put on lines, wherever a reply copied them. */
export function stripNewMarks(text) {
    return String(text ?? '').split('\n').map(l => l.replace(/^(\s*(?:\d{1,4}\s*\|\s?)?)\[(?:new|changed)\]\s?/i, '$1')).join('\n');
}

/** Lines of the original card that a proposed section body no longer holds word for word. */
export function lostOriginalLines(oldBody, newBody, original, { exempt = null } = {}) {
    const orig = originalLineSet(original);
    if (exempt) for (const t of exempt) orig.delete(t);
    const kept = new Set(String(newBody ?? '').split('\n').map(l => l.trim()));
    return String(oldBody ?? '').split('\n').map(l => l.trim()).filter(l => l && orig.has(l) && !kept.has(l));
}

export function tightenSystemPrompt(userName, { original = false } = {}) {
    const u = userName || 'the player character';
    const scope = original
        ? `WHAT YOU MAY CHANGE
- Lines marked [new] were added by updates during play; condense them as below.
- Lines without the mark come from the original card. This time you may condense them too, but only to cut repeats and old backstory: give old backstory one line per period of the character's life, keeping only what explains how they act now or involves people still in the story. Episodes with side characters who never come up now are cut, not summarised. Keep every original line that still matters word for word.
- Never remove a heading or a section, and never touch a section that isn't listed under SECTIONS YOU MAY TIGHTEN.`
        : `WHAT YOU MAY CHANGE
- Only lines marked [new]. Those were added by updates during play.
- Lines without the mark come from the original card. Keep each of them exactly as it is, in its place, even when you'd write it differently.
- Never remove a heading or a section, and never touch a section that isn't listed under SECTIONS YOU MAY TIGHTEN.`;
    return `You tighten one character card for a long-running roleplay. Updates from play have made it long and repetitive. Make it shorter while keeping what makes the character act the way they do.

${scope}

${sayItOnce(u)}

${KEEP_IT_SHORT}

${keepWhatMatters(u)}

${CHECKS}

HOW TO TIGHTEN
- Remove a [new] line when the card already states the same fact somewhere else; leave a few words pointing to it only where the reader would otherwise miss it.
- The entry for ${u} under RELATIONSHIPS is written in play, so all of it is marked [new]. Its Shared history keeps only the turning points: at most eight dated lines, each one or two sentences, cutting day-by-day detail. Its Now, Wants, Hides and Speech lines say how things stand today, without a chain of dates ("since Day 6 …; since Day 7 …"); they may be a few plain sentences of description, so shorten them but never down to a label. Its Knows list keeps every item that is still true: shorten items, never drop one, since the game keeps no other record of what was told.
- Write dates in full, as listed under STORY DAYS.
- Shorten [new] lines to one plain sentence. Keep dates and who was there.
- Merge [new] lines that say the same thing.
- Split a [new] line that crams several events into one line, then keep only the events that matter.
- Rewrite [new] lines that use shorthand or literary phrasing as plain sentences.
- If a Shared history holds more than about five events, keep the ones that matter most by the order above and cut the rest.
- Never drop a fact that matters to how the character acts or what they know just to save space.
- Keep the card's format: headings, bullet style, field labels.

WHAT TO RETURN
For every section you change, return the whole new body of that section (everything under its heading, without the heading line, and without the [new] marks), including every line you kept:
<update>
<heading>THE SECTION HEADING EXACTLY AS IN THE CARD</heading>
<reason>One short line: what was cut or merged.</reason>
<text>
the whole new section body
</text>
</update>
Add any <conflict> lines after the updates. If nothing can be cut, return only <none/> (and any <conflict> lines).`;
}

export function tightenUserPrompt({ card, title, sections, tokens, limit, days = '' }) {
    return [
        `CHARACTER CARD: ${title} (lines marked [new] were added in play)\n<card>\n${card}\n</card>`,
        `SECTIONS YOU MAY TIGHTEN: ${sections.join(', ')}`,
        sizeNote(tokens, limit, { tighten: true }),
        ...(days ? [days] : []),
        `Tighten the card for ${title}. Return only the <update> blocks, or <none/>.`,
    ].join('\n\n');
}

// ---------------------------------------------------------------- step 3: checking a draft

export function checkSystemPrompt(userName, { tighten = false } = {}) {
    const u = userName || 'the player character';
    const task = tighten
        ? `A proposed change shortens sections of a character card. Compare the old and new text of each changed section with the rest of the card and report problems.
- LOST: a fact in the old text that is now nowhere in the card. Cutting a fact that the card still states in another section is fine.
- UNSUPPORTED: a statement in the new text that the old card doesn't contain.
- WRONG: something the new text changed in meaning (who did what to whom, dates, conditions such as when, usually, after).`
        : `A proposed update changes sections of a character card. Compare the old and new text of each changed section with the log of what happened and with the rest of the card, and report problems.
- LOST: a fact in the old text that the new text no longer has, while the log does not show it stopped being true.
- UNSUPPORTED: a statement in the new text that neither the log nor the old card contains. Also: a habit, pattern or standing arrangement ("keeps Tuesdays", "every visit he …") that the log shows on one day only; a planned event written as if it happened; a trait or behaviour line that no log line shows; a trait, a habit or a "how she is" clause drawn from one scene, in any section, Now and Wants included (Now says where things stand: who is with whom, what is settled, what is still open; never a trait from one moment); a guess, suspicion or joke written as fact; anything that takes for granted an event no log line shows.
- WRONG: something in the new text that the log contradicts: who did what to whom, which act, dates, who was there, or a name mixed up.
- TWICE: a fact the new text adds that the card already states in another section or another entry (name where). Anything involving ${u} belongs only in their entry for ${u}.`;
    return `You check proposed changes to a character card for a long-running roleplay. You don't rewrite anything; you only report.

${task}

Quote the words exactly. One tag per problem:
<lost section="HEADING">the old words that went missing</lost>
<unsupported section="HEADING">the new words with nothing behind them</unsupported>
<wrong section="HEADING">the new words, then -> what the log says</wrong>
<twice section="HEADING">the new words, then -> where the card already says it</twice>
If there are no problems, reply with exactly: <ok/>`;
}

export function checkUserPrompt({ card, title, items, log }) {
    const parts = [`CHARACTER CARD AS IT IS NOW: ${title}\n<card>\n${card}\n</card>`];
    if (log && log.length) parts.push(`WHAT HAPPENED (the log the update was written from):\n<log>\n${log.join('\n')}\n</log>`);
    parts.push(`PROPOSED CHANGES:\n${items.map(it => `<section heading="${it.title}">\n<old>\n${it.oldBody}\n</old>\n<new>\n${it.newBody}\n</new>\n</section>`).join('\n')}`);
    parts.push('Report every problem, or <ok/>.');
    return parts.join('\n\n');
}

/** @returns {{kind: 'lost'|'unsupported'|'wrong'|'twice', section: string, text: string}[] | null} null when the reply has nothing readable */
export function parseCheck(reply) {
    const text = String(reply ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
    const out = [];
    for (const m of text.matchAll(/<(lost|unsupported|wrong|twice)(?:\s+section="([^"]*)")?\s*>([\s\S]*?)<\/\1>/gi)) {
        const t = m[3].trim();
        if (t) out.push({ kind: m[1].toLowerCase(), section: (m[2] || '').trim(), text: t });
    }
    if (!out.length && !/<ok\s*\/?>/i.test(text)) return null;
    return out;
}

const DATE_WORDS = new Set(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february',
    'march', 'april', 'august', 'september', 'october', 'november', 'december', 'morning', 'afternoon', 'evening', 'midnight']);

/** Which section (and, inside RELATIONSHIPS, which person's entry) each line of a card belongs to. */
export function lineLabels(text) {
    const lines = String(text ?? '').split(/\r?\n/);
    const labels = new Array(lines.length).fill('');
    for (const r of sectionRanges(text)) {
        let entry = '';
        for (let i = r.start; i < r.end; i++) {
            if (r.kind === 'relationships' && i > r.start) {
                const h = headingInfo(lines[i]);
                if (h) entry = h.core;
            }
            labels[i] = r.kind === 'relationships' && entry ? `${r.title} / ${entry}` : (r.title || 'top of the card');
        }
    }
    return labels;
}

/**
 * Added lines that say much the same as another line of the card after the change.
 * @param {string} newCard the card with the proposed changes applied
 * @param {string[]} addedLines lines the change adds
 * @param {string[]} ignoreNames names that shouldn't count as shared words (the character, the player)
 * @returns {{line: string, other: string, where: string}[]}
 */
export function findRepeats(newCard, addedLines, ignoreNames = []) {
    const exclude = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const lines = String(newCard ?? '').split(/\r?\n/);
    const labels = lineLabels(newCard);
    const sigs = lines.map(l => sigWords(l, exclude));
    const out = [];
    for (const added of addedLines) {
        const a = sigWords(added, exclude);
        if (a.size < 4) continue;
        const self = lines.findIndex(l => l === added);
        let best = null;
        lines.forEach((l, i) => {
            if (i === self || !l.trim() || l.trim() === added.trim()) return;
            const b = sigs[i];
            if (b.size < 4) return;
            const shared = overlap(a, b);
            const ratio = shared / Math.min(a.size, b.size);
            if (shared >= 4 && ratio >= 0.6 && (!best || ratio > best.ratio)) best = { ratio, i };
        });
        if (best) out.push({ line: added.trim(), other: lines[best.i].trim(), where: labels[best.i] });
    }
    return out;
}

// ---------------------------------------------------------------- the reply

function inner(block, tag) {
    const m = String(block).match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? m[1] : null;
}

/**
 * @returns {{updates: {heading: string, reason: string, text: string}[], storyDate: string, none: boolean}}
 */
export function parseReply(reply) {
    const text = String(reply ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
    const updates = [];
    for (const m of text.matchAll(/<update>([\s\S]*?)<\/update>/gi)) {
        const heading = (inner(m[1], 'heading') || '').replace(/[*#_]/g, '').trim();
        const body = inner(m[1], 'text');
        if (!heading || body === null) continue;
        updates.push({ heading, reason: (inner(m[1], 'reason') || '').trim(), text: body.replace(/^\n+|\s+$/g, '') });
    }
    const storyDate = (inner(text, 'storydate') || '').trim();
    const conflicts = [...text.matchAll(/<conflict>([\s\S]*?)<\/conflict>/gi)].map(m => m[1].trim()).filter(Boolean);
    return { updates, storyDate, conflicts, none: !updates.length && /<none\s*\/?>/i.test(text) };
}

/** Finds the range a reply's heading means: same title, else same kind. */
export function matchRange(ranges, heading) {
    const want = String(heading).toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
    const norm = (t) => String(t).toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
    return ranges.find(r => norm(r.title) === want) || ranges.find(r => r.kind === classifyHeading(want)) || null;
}

// ---------------------------------------------------------------- review helpers

/** Line diff (LCS). @returns {{type: 'same'|'add'|'del', line: string}[]} */
export function lineDiff(oldText, newText) {
    const a = String(oldText ?? '').split('\n');
    const b = String(newText ?? '').split('\n');
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            out.push({ type: 'same', line: a[i] });
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            out.push({ type: 'del', line: a[i++] });
        } else {
            out.push({ type: 'add', line: b[j++] });
        }
    }
    while (i < n) out.push({ type: 'del', line: a[i++] });
    while (j < m) out.push({ type: 'add', line: b[j++] });
    return out;
}

const RELATIVE_TIME_RE = /\b(?:today|tonight|this morning|this afternoon|this evening|yesterday|last night|tomorrow|this week|last week|next week|\d+|one|two|three|four|five|six|seven|eight|nine|ten|a few|several)\s*(?:days?|weeks?|months?|hours?)\s+ago\b|\b(?:today|tonight|this morning|yesterday|last night|tomorrow|this week)\b|\b\w+\s+days?\s+clean\b/gi;

/** Words that count from a day, outside quoted speech. */
export function relativeTimeWords(text) {
    const found = new Set();
    for (const line of String(text ?? '').split('\n')) {
        const unquoted = line.replace(/"[^"]*"|“[^”]*”/g, ' ');
        for (const m of unquoted.matchAll(RELATIVE_TIME_RE)) found.add(m[0].toLowerCase());
    }
    return [...found];
}

// ---------------------------------------------------------------- body parts named plainly

/** Words a body part after "the pink of her" can be, where the phrase names the part and is no stand-in. */
const NAMED_PART = 'lips?|nipples?|areolae?|areolas|breasts?|tits|pussy|clit|labia|cheeks?|mouth|tongue|gums|ears?|nose|face|'
    + 'skin|throat|neck|chest|scars?|knees?|palms?|hands?|fingers?|nails|toes|feet|thighs?|ass|eyelids?|eyes?|hair';

/** Stand-ins for a body part. The words after a few of them that make the phrase mean something else are skipped. */
const STAND_IN_RE = new RegExp([
    String.raw`\bthe\s+(?:[a-z]+\s+){0,2}pink\s+of\s+(?:her|him)\b(?!\s+(?:own\s+)?(?:${NAMED_PART})\b)`,
    String.raw`\b(?:her|his)\s+sex\b(?![\s-]+(?:life|lives|drive|work|worker|appeal|education|ed|toys?|tapes?|partners?|scenes?|positive|addiction|offenders?)\b)`,
    String.raw`\bdown\s+there\b`,
    String.raw`\bher\s+core\b(?![\s-]+(?:beliefs?|values?|fears?|wounds?|group|friends|identity|self|traits?|needs?|issues?|memor(?:y|ies)|strength|muscles|personality|desires?|of)\b)`,
    String.raw`\bher\s+cent(?:er|re)\b(?!\s+of\b)`,
    String.raw`\bhis\s+length\b(?!\s+of\b)`,
    String.raw`\bhis\s+member\b(?!\s+of\b)`,
    String.raw`\b(?:wo)?manhood\b`,
    String.raw`\bnether\b`,
].join('|'), 'gi');

/** Stand-ins for a body part anywhere in the text, each once, lowercase. */
export function standInWords(text) {
    const found = new Set();
    for (const m of String(text ?? '').matchAll(STAND_IN_RE)) found.add(m[0].toLowerCase().replace(/\s+/g, ' '));
    return [...found];
}

function standInWarning(words) {
    return `Stand-in for a body part: ${words.join(', ')}. Name the part plainly (breasts, nipples, pussy, lips, clit, cock, balls, ass).`;
}

/**
 * Warnings for one proposed section.
 * @returns {string[]}
 */
export function checkUpdate(kind, oldBody, newBody) {
    const warnings = [];
    const diff = lineDiff(oldBody, newBody);
    const removed = diff.filter(d => d.type === 'del' && d.line.trim());
    if (!String(newBody).trim()) warnings.push('The new section is empty.');
    if (kind === 'personality') warnings.push('Personality change: check the reason before accepting.');
    if (kind === 'history' && removed.length) warnings.push(`Removes or rewrites ${removed.length} existing history line${removed.length === 1 ? '' : 's'}.`);
    const lostHeads = removed.filter(d => headingInfo(d.line) && !String(newBody).includes(d.line.trim()));
    for (const d of lostHeads) warnings.push(`Drops "${d.line.trim()}".`);
    const added = diff.filter(d => d.type === 'add').map(d => d.line);
    const rel = relativeTimeWords(added.join('\n'));
    if (rel.length) warnings.push(`Counts from a day: ${rel.join(', ')}. Use the named date instead.`);
    for (const line of added) {
        const m = line.match(/\[check:([^\]]*)\]/i);
        if (m) warnings.push(`Unsure who did it, check before saving: "${m[1].trim()}"`);
    }
    const removed2 = diff.filter(d => d.type === 'del').map(d => d.line.trim().replace(/[.;,]$/, '')).filter(x => x.length > 20);
    const words = (t) => t.split(/\s+/).filter(Boolean).length;
    const long = added.filter((l) => {
        const base = removed2.find(r => l.includes(r));
        return words(base ? l.replace(base, '') : l) > 70;
    });
    if (long.length) warnings.push(`${long.length} added line${long.length === 1 ? ' is' : 's are'} over 70 words: "${long[0].trim().slice(0, 60)}…"`);
    const standIns = standInWords(newBody);
    if (standIns.length) warnings.push(standInWarning(standIns));
    return warnings;
}

// ---------------------------------------------------------------- lines that are no longer true

export function sweepSystemPrompt(userName, { portrait = false } = {}) {
    void userName;
    void portrait;
    return `You test lines of a character card against what ended or changed in the story, and write the change for each line that is no longer true. The roleplay model reads this card on every turn as the truth about the character.

You get only the lines to test, each with its number and the section or entry it sits in, what ended or changed (WHAT IS TRUE NOW), and the numbered log. Code picked these lines because they name what ended; another step has already written the new events.

Answer each line once, in order, with one block:
- What ended doesn't touch what the line says (it names the same person or place, but about something else): <holds line="N">untouched</holds>. Code leaves it as it is. Don't look for a log line to back it. A line that says in the present tense how things are with what ended (how she talks to him, what she does when he comes, what she is to him) is touched: put it in the past tense.
- It still holds and the log shows it: <holds line="N">L12</holds>, naming that log line.
- A clause of it is no longer true: a change that cuts that clause or puts it in the past tense, and keeps every other word of the line. Your <new> holds only the old line's words: no date, no "telling him", no "since", nothing about how it ended. Code rejects a change that adds words, and the line then stays as it was. The event lives only in its Shared history line.
- The whole line rested on what ended (a secret kept because of it, a wish to get away from it, a fear of losing it, a goal about it, a habit tied to it): remove it. A line that describes what it was (the terms, how she was in it, how it went) is history: put it in the past tense instead, never remove it. A want, a goal or a hope is never put in the past tense: one that is reached or ended is removed.
- You are unsure: <holds line="N">unsure</holds>. Code leaves the line as it is and lists it for the player. Don't argue it: the moment you go back on a line, write unsure and go on.

To change part of a line, quote the exact words in <find> and give what replaces them in <new>; an empty <new> cuts them. In <source>, name the log line by its L-number; code checks its quote, so you don't.
${CHANGE_FORMAT}
Return only the <change> and <holds> blocks, one per line tested.`;
}

export function sweepUserPrompt({ title, now, log, storyDate, days = '', toTest = [] }) {
    const parts = [];
    parts.push(`LINES TO TEST (${title}'s card; only these):\n${toTest.map(x => `line ${x.index + 1} (${x.label || 'top'}): ${x.text.trim()}`).join('\n')}`);
    parts.push(`WHAT IS TRUE NOW:\n<now>\n${(now || []).join('\n') || '(not listed; use the log)'}\n</now>`);
    parts.push(`WHAT HAPPENED TO ${title} SINCE THE CARD WAS LAST UPDATED (oldest first; name a line by its L-number):\n<log>\n${numberLog(log)}\n</log>`);
    if (storyDate) parts.push(`CURRENT STORY DATE: ${storyDate}`);
    if (days) parts.push(days);
    parts.push(`Answer every line under LINES TO TEST with one <change> or one <holds>.`);
    return parts.join('\n\n');
}

const CHANGE_WORD_RE = /\b(?:ended|ends|ending|left|leaves|moved out|moves out|moved in|moves in|broke up|broke it off|breaks up|split up|quit|quits|no longer|is over|was over|stopped|dropped|cut off)\b/i;
const THING_STOP = new Set(['same', 'other', 'first', 'last', 'next', 'night', 'morning', 'evening', 'afternoon', 'whole', 'story', 'card', 'rest', 'time', 'thing', 'things', 'truth', 'word', 'words', 'door', 'room', 'phone', 'text', 'texts', 'message', 'answer', 'question', 'point']);

/**
 * The lines the sweep must answer one by one when something ended or changed (in WHAT IS TRUE NOW or a planned
 * change): lines that name the person or thing involved (a RELATIONSHIPS entry's name, or "the X"), every line of
 * GOALS, SECRETS, CONTRADICTIONS, FEARS, STANDING and ORDINARY DAY, and the Now, Wants and Hides lines of the
 * relationship entries. Never the Shared history and Knows lists, headings, CANON POINT, or lines in `skip`.
 * @returns {{index: number, label: string, text: string, named: boolean}[]}
 */
export function linesToTest(content, { now = [], ops = [], skip = null } = {}) {
    const lines = String(content ?? '').split(/\r?\n/);
    const live = (ops || []).filter(o => !o.invalid);
    // (0.15.6) What ended comes from WHAT IS TRUE NOW when there is one: names and things in other new lines (a Hides
    // line that names someone, a Knows item) are not what ended, and pulled in lines nothing ended for.
    const fromNow = (now || []).filter(t => CHANGE_WORD_RE.test(t));
    const changed = fromNow.length ? fromNow : live.filter(o => o.type !== 'remove').flatMap(o => o.result || []).filter(t => CHANGE_WORD_RE.test(t));
    if (!changed.length) return [];
    const ranges = sectionRanges(content);
    const kindAt = new Array(lines.length).fill('');
    for (const r of ranges) for (let i = r.start; i < r.end; i++) kindAt[i] = r.kind;
    const rel = ranges.find(r => r.kind === 'relationships');
    // (0.15.0) Only lines that name what ended: a person in RELATIONSHIPS whose name the change lines give, a
    // thing they name ("the arrangement", "his penthouse").
    const terms = [];
    if (rel) {
        for (let i = rel.start + 1; i < rel.end; i++) {
            const h = headingInfo(lines[i]);
            const first = h ? String(h.core).split(/[\s(,]+/)[0] : '';
            if (!first || first.length < 2) continue;
            const re = new RegExp(`(^|[^\\p{L}])${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu');
            if (changed.some(t => re.test(t))) terms.push(re);
        }
    }
    const things = new Set();
    for (const t of changed) {
        // (0.15.17) The noun after the/his/her/their, past one name or hyphenated word ("the two-year arrangement",
        // "The Ellis arrangement").
        for (const m of t.matchAll(/\b(?:[Tt]he|[Hh]is|[Hh]er|[Tt]heir)\s+(?:[A-Z][\w'’]*\s+|[a-z]+-[a-z]+\s+)?([a-z][a-z]{4,})\b/g)) if (!THING_STOP.has(m[1])) things.add(m[1]);
    }
    for (const w of things) terms.push(new RegExp(`\\b${w}\\b`, 'i'));
    if (!terms.length) return [];
    const touched = new Set(live.filter(o => o.type !== 'add').map(o => o.index));
    const of = listBlocks(lines);
    const labels = lineLabels(content);
    const out = [];
    lines.forEach((l, i) => {
        if (!l.trim() || headingInfo(l) || (skip && skip.has(i)) || touched.has(i)) return;
        const kind = kindAt[i];
        if (!kind || kind === 'canon' || kind === 'preamble' || kind === 'history') return; // history records what happened
        if (of[i] >= 0) return; // a Knows or Shared history list, or its heading
        if (dateKey(l, null) || /^\s*[-*•]\s*Shared history\b/i.test(l)) return; // a dated history line, wherever it sits
        if (kind === 'speech' && SAMPLE_LINE_RE.test(l)) return;
        if (terms.some(re => re.test(l))) out.push({ index: i, label: labels[i], text: l, named: true });
    });
    return out;
}

/**
 * The story day something ended or changed: the newest day named in the lines of WHAT IS TRUE NOW or the changes
 * that say so, or else the newest day in the log.
 * @returns {number|null}
 */
export function changeDayOf({ now = [], ops = [], log = [] } = {}) {
    const changed = [...(now || []), ...(ops || []).filter(o => !o.invalid && o.type !== 'remove').flatMap(o => o.result || [])].filter(t => CHANGE_WORD_RE.test(t));
    let day = null;
    for (const t of changed) for (const m of String(t).matchAll(/\bDay\s+(\d+)\b/g)) day = Math.max(day ?? 0, Number(m[1]));
    if (day !== null) return day;
    for (const l of log || []) {
        const m = String(l).match(/\bDay\s+(\d+)\b/);
        if (m) day = Math.max(day ?? 0, Number(m[1]));
    }
    return day;
}

/** Whether a <holds> quote is a log line dated on or after `day` (a line can be kept only by what happened since). */
export function holdsVerified(quote, log, day, line = null, ignoreNames = []) {
    const q = String(quote ?? '').trim();
    if (!q) return false;
    // (0.14.0) The log line must be about the line it keeps: two words of substance in common, names aside.
    if (line !== null) {
        const ex = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
        const a = [...sigWords(String(line), ex)].map(w => w.slice(0, 5));
        const b = new Set([...sigWords(q, ex)].map(w => w.slice(0, 5)));
        if (a.filter(w => b.has(w)).length < 2) return false;
    }
    return (log || []).some((l) => {
        const body = sourceBody(l);
        if (!(findLoose(l, q.slice(0, 160)) || (body && findLoose(q, body.slice(0, 160))) || quoteInText(q, l))) return false;
        if (day === null || day === undefined) return true;
        const m = String(l).match(/\bDay\s+(\d+)\b/);
        return !!m && Number(m[1]) >= day;
    });
}

/** The sweep's answers for lines that still hold: line number (1-based) -> the words it quoted. */
export function parseHolds(reply) {
    const out = new Map();
    for (const m of stripThinking(reply).matchAll(/<holds\b([^>]*)>([\s\S]*?)<\/holds>/gi)) {
        const line = num(attrs(m[1]).line);
        if (line !== null) out.set(line, m[2].trim());
    }
    return out;
}

// ---------------------------------------------------------------- how they are with the player character, rewritten whole

/** What the update, sweep and fix steps are told when the rewrite step runs after them. */
function portraitNote(u) {
    return `LINES THAT ANOTHER STEP WRITES
The field lines of the entry for ${u} (Now, Wants, Hides, Speech and the like, not the Knows and Shared history lists), and the lines in IDENTITY, PERSONALITY, SPEECH AND VOICE and INTIMACY that name ${u}, are rewritten whole from the scenes in a step of their own. Don't change those lines. Put new events in Shared history, what was learned in Knows, and everything else where it belongs.`;
}

/** Field labels in a relationship entry that hold a list or a first impression, not how things stand. */
const PORTRAIT_SKIP = new Set(['knows', 'shared history', 'has seen', 'doesn\'t know', 'does not know']);
/** Sections whose lines that name the player character are rewritten with the entry. */
const PORTRAIT_KINDS = new Set(['identity', 'personality', 'speech', 'intimacy']);

/**
 * The lines that say how the character is with the player character now: the field lines of the entry for them
 * (Now, Wants, Hides, Speech and the like, at the entry's own indent; not the Knows and Shared history lists), and
 * the lines in IDENTITY, PERSONALITY, SPEECH AND VOICE (not sample lines) and INTIMACY that name them.
 * @returns {{entry: string, fields: {index: number, label: string, text: string}[], general: {index: number, label: string, text: string}[]}}
 */
export function portraitTargets(content, personaNames) {
    const lines = String(content ?? '').split(/\r?\n/);
    const names = (personaNames || []).filter(Boolean);
    const out = { entry: '', fields: [], general: [] };
    if (!names.length) return out;
    const labels = lineLabels(content);
    const own = [...personaEntryLines(content, names)].sort((a, b) => a - b);
    if (own.length) {
        out.entry = labels[own[0]].split(' / ').slice(1).join(' / ');
        const indent = Math.min(...own.map(i => lines[i].match(/^\s*/)[0].length));
        for (const i of own) {
            if (lines[i].match(/^\s*/)[0].length !== indent) continue;
            const lab = fieldLabel(lines[i]);
            // (0.16.0) An empty Now, Wants, Hides or Speech (a new card's skeleton) is written too; a list label isn't.
            if (!lab || PORTRAIT_SKIP.has(lab) || (/:\s*$/.test(lines[i]) && !['now', 'wants', 'hides', 'speech'].includes(lab))) continue;
            out.fields.push({ index: i, label: labels[i], text: lines[i] });
        }
    }
    for (const r of sectionRanges(content)) {
        if (!PORTRAIT_KINDS.has(r.kind) || r.inline) continue;
        for (let i = r.start + 1; i < r.end; i++) {
            const l = lines[i];
            if (!l.trim() || headingInfo(l)) continue;
            if (r.kind === 'speech' && SAMPLE_LINE_RE.test(l)) continue;
            if (mentionsAny(l, names)) out.general.push({ index: i, label: labels[i], text: l });
        }
    }
    return out;
}

/**
 * The chat itself from message `from` on: the replies that involve the character and the player's messages around
 * them, oldest first, keeping the newest when it runs over maxChars. The rewrite step reads the scenes, not the log.
 * @returns {{text: string, count: number, cut: boolean}}
 */
export function sceneText(chat, names, { from = 0, userName = 'User', maxChars = 60000 } = {}) {
    const msgs = Array.isArray(chat) ? chat : [];
    const items = [];
    for (let i = Math.max(0, from || 0); i < msgs.length; i++) {
        const m = msgs[i];
        if (!m || (m.is_system && !m?.extra?.sc_ghosted)) continue;
        const text = tagless(storyProse(m.mes));
        if (!text) continue;
        const who = m.is_user ? userName : (m.name || 'Narrator');
        items.push({ kind: 'message', from: i, to: i, text: `[#${i}] ${who}: ${text}`, isUser: !!m.is_user, presence: physicsText(stateBlock(m.mes)) });
    }
    const kept = filterForCharacter(items, names);
    const out = [];
    let size = 0;
    for (let k = kept.length - 1; k >= 0; k--) {
        const t = kept[k].text;
        if (out.length && size + t.length > maxChars) break;
        out.unshift(t);
        size += t.length + 2;
    }
    return { text: out.join('\n\n'), count: out.length, cut: out.length < kept.length };
}

export function portraitSystemPrompt(userName) {
    const u = userName || 'the player character';
    return `You rewrite the lines of one character card that say how the character is with ${u} now. The roleplay model reads this card on every turn and plays the character from it, so these lines decide how the character acts and talks with ${u}. Updates usually get them wrong in one of two ways: a new clause glued onto an old sentence until the line says two things at once, or a flat summary of the few words one scene used. Write them the way someone who watched every scene would describe the character to the person who has to play them next.

WHAT YOU GET
- The card, with numbered lines.
- THE LINES TO REWRITE: the field lines of the character's entry for ${u} (Now, Wants, Hides, Speech and any others), and the lines in IDENTITY, PERSONALITY, SPEECH AND VOICE and INTIMACY that name ${u}.
- THE SCENES: the chat itself since the card was last updated, oldest first. This is your main source.
- The log of what happened (a summary of the same scenes; where they disagree, the scenes win), and the changes other steps plan for the rest of the card.

READ THE SCENES TO THE END
- The latest word wins. Within a scene, a later order, promise, answer or change of mind replaces an earlier one on the same matter. Read every scene to its end before you decide what holds.
- An order or rule given for one moment or one scene (no talking during sex, eyes on the road in a car) is not a standing rule unless the speaker says it is (always, every time, whenever we're together, from now on) or later scenes keep it up.
- What you write is how things stand at the end of the newest scene.

SAY WHO THEY ARE, NOT WHICH WORDS WERE USED
- When the character points to a self or a time their story already knows ("the real me", "who I was before", "the girl I used to be", "how I was with her"), find that self in the card (HISTORY, PERSONALITY, INNER LIFE, SECRETS, the other entries) and in the scenes, and write what that self is like: how they talked and how much, what they did, what they dreamed about, what made them happy, how they were with the person they loved. For a character from a known show, film or book, that self as the source plainly shows it counts too. Never write only the label ("her real self", "the real girl") and never only repeat the few words a scene used about it.
- A word the scene used for a voice or a manner ("soft", "quiet", "the real one") is a pointer, not the description. Describe the voice: how fast, how much they talk, what about, whether they laugh, joke, tease, ask or tell, what their hands do.
- Describe what will show in an ordinary scene with ${u}: what they do when he comes in, what they talk about, how they touch him, what they do when he is funny, cruel or quiet.

THE ENTRY'S FIELD LINES
- Each is a description of how things stand now, in two to five plain sentences. Now: where they stand with ${u} and what the character does with him now; what they are waiting for from him is Wants', not Now's. Now holds what lasts past this scene: never what is happening or pending at this moment of it (a touch under way, a question just asked, an answer due before the scene ends). Wants: what they want from him now. Hides: what they hide from him now (drop anything he has since been told). Speech: how they talk to him now (the voice, how much, who leads, in front of other people). Any other field keeps its own job.
- Rewrite the whole line. Keep what still holds from the old line, in its own words, drop what has ended, and leave out what happened when (that is Shared history's job). Never tell a scene's events in a field line (who came where, what was confessed, who was texted): say where things stand or how they talk. The other lines are written at the same time and must not tell it either. Now carries no date, even when the old Now line has them: drop them. In the other fields, a date only where a change began ("since Day 9 - Sunday 25 May"), never a chain of dates.
- Keep the line's bullet and label exactly as they are.
- Each thing is said once. Now, Wants, Hides and Speech don't repeat each other, Shared history, INTIMACY or SOCIAL WORLD.

A LINE IN ANOTHER SECTION
- Change only its part about ${u}. That part is a sentence of its own, never a clause joined onto another sentence with a comma or a semicolon, and it replaces any earlier words about ${u} in that line. Every other word of the line stays exactly as written.
- SPEECH AND VOICE: when they talk differently to ${u} than to everyone else, the paragraph keeps one sentence of its own describing that voice (see above).
- PERSONALITY, IDENTITY and INTIMACY: a sentence on ${u} only where the section needs it; otherwise a short pointer ("how she is with him is in his entry").
- Add no event to it: what happened is Shared history's.
- A line that is right as it is: leave it out of your reply.

ALWAYS
- A line that only keeps or cuts words of the old line, or puts them in the past tense, needs no source: write <source>kept</source> and go on.
- Otherwise write the <source> first: one line per scene the line rests on, its [#number] and a few of its words in quotes, copied letter for letter (six to twelve words, enough to find it), never the whole scene line. Code checks the words against the chat, so don't check them again. Then write the line from those scenes and nothing else.
- A Speech, Wants, PERSONALITY or INTIMACY line needs scenes from two different days in its source, or the character's own words saying it is theirs ("I always…", "I want…", "that's how I am"). What happened once is Shared history's. This is for what the line newly says: words kept from the old line, or only put in the past tense, need no new source.
- Facts only from the scenes, the log, the card and, for a canon character's earlier self, the source. No motives or feelings nobody shows.
- Plain words in the card's own flat style: no literary turns, no lines that land. Body parts by their plain word.
- Nothing about how ${u} looks, or what he wears or carries.
- Dates in full, the way the chat headers write them (STORY DAYS). Never words that count from a day (today, tonight, yesterday, last night, tomorrow, this week, ago).
- A word or phrase the character keeps saying is named once, in the SPEECH AND VOICE paragraph, and nowhere else.
- No quoted lines in INTIMACY: describe how the voice changes.

WHAT TO RETURN
One block per line you change, numbered as in the card:
<change type="edit" line="186">
<source>[#1044] "six to twelve words from that scene", one line per scene</source>
<new>the whole line as it should read, with its bullet and label</new>
<reason>which earlier self it describes, if any</reason>
</change>
A line that should go: <change type="remove" line="186"><reason>why</reason></change>
Only lines listed under THE LINES TO REWRITE. If every one of them is right as it is, return only <none/>.`;
}

export function portraitUserPrompt({ card, title, entry = '', targets, scenes = '', cut = false, log = [], ops = [], storyDate = '', days = '', notebook = [], problems = [], kept = [], others = [] }) {
    const parts = [];
    parts.push(`CHARACTER CARD: ${title} (each line starts with its number)\n<card>\n${card}\n</card>`);
    const list = [...(targets?.fields || []), ...(targets?.general || [])].sort((a, b) => a.index - b.index);
    parts.push(`THE LINES TO REWRITE${entry ? ` (the entry is ${entry})` : ''}:\n${list.map(x => `line ${x.index + 1} (${x.label}): ${x.text.trim()}`).join('\n')}`);
    // (0.15.13) One line per request, side by side: the others are rewritten at the same time, each to its own job.
    if (others.length) parts.push(`THIS REQUEST REWRITES ONLY THE LINE${list.length === 1 ? '' : 'S'} UNDER THE LINES TO REWRITE. Lines ${others.join(', ')} are rewritten by other requests at the same time, each to its own job (the field jobs above), so write only what belongs in yours and don't plan theirs.`);
    parts.push(`THE SCENES SINCE THE CARD WAS LAST UPDATED (oldest first${cut ? '; older scenes left out for length' : ''}):\n<scenes>\n${scenes || '(none in the chat; use the log)'}\n</scenes>`);
    parts.push(`THE LOG OF THE SAME SCENES (oldest first):\n<log>\n${(log || []).join('\n')}\n</log>`);
    if (notebook.length) parts.push(notebookBlock(title, notebook, { must: false }));
    if (ops.length) parts.push(`CHANGES OTHER STEPS PLAN FOR THE REST OF THE CARD:\n${ops.map(describeOp).join('\n\n')}`);
    if (storyDate) parts.push(`CURRENT STORY DATE: ${storyDate}`);
    if (days) parts.push(days);
    if (problems.length) {
        parts.push(`YOUR REWRITE OF THESE LINES BROKE A RULE. Write each again, source first, so it holds; leave out a line you can't give a source for:\n${problems.map(p => `line ${p.line}: ${p.text}\n${p.problems.map(t => `  - ${t}`).join('\n')}`).join('\n')}`);
        parts.push(`Return a <change> block only for the line${problems.length === 1 ? '' : 's'} listed here (${problems.map(p => p.line).join(', ')}), or <none/> if none of them should change.${kept.length ? ` Line${kept.length === 1 ? '' : 's'} ${kept.join(', ')} ${kept.length === 1 ? 'is' : 'are'} handled elsewhere (kept as written, or rewritten by another request at the same time); don't return ${kept.length === 1 ? 'it' : 'them'}.` : ''} A line you leave out keeps your first rewrite, flagged for the player.`);
        return parts.join('\n\n');
    }
    parts.push(`Rewrite the lines that no longer say how ${title} is with them now. Return only <change> blocks, or <none/>.`);
    return parts.join('\n\n');
}

// ---------------------------------------------------------------- the final read of the whole card

/**
 * The card as it reads with the changes made (the same lines applyOps gives), and where each line comes from:
 * {orig: index in the card} or {op: change id, k: line of its result}.
 * @returns {{text: string, origin: object[]}}
 */
export function cardAfter(content, ops) {
    const lines = String(content ?? '').split(/\r?\n/);
    const replace = new Map();
    const after = new Map();
    for (const op of ops) {
        if (op.invalid || op.dropped || !Number.isInteger(op.index)) continue;
        if (op.type === 'add') {
            if (!after.has(op.index)) after.set(op.index, []);
            after.get(op.index).push(op);
        } else if (!replace.has(op.index)) replace.set(op.index, op);
    }
    const text = [];
    const origin = [];
    lines.forEach((l, i) => {
        const r = replace.get(i);
        if (r) {
            if (r.type !== 'remove') r.result.forEach((x, k) => { text.push(x); origin.push({ op: r.id, k }); });
        } else {
            text.push(l);
            origin.push({ orig: i });
        }
        for (const a of orderAdds(after.get(i) || [])) a.result.forEach((x, k) => { text.push(x); origin.push({ op: a.id, k }); });
    });
    return { text: text.join('\n'), origin };
}

/** The card after the changes, numbered, with [changed] and [new] on the lines the changes wrote. */
export function numberAfter(after, ops) {
    const byId = new Map(ops.map(o => [o.id, o]));
    return after.text.split('\n').map((l, n) => {
        const o = after.origin[n];
        const op = o && 'op' in o ? byId.get(o.op) : null;
        const mark = op && l.trim() ? (op.type === 'add' ? '[new] ' : '[changed] ') : '';
        return l || mark ? `${n + 1}| ${mark}${l}` : `${n + 1}|`;
    }).join('\n');
}

export function coherenceSystemPrompt(userName) {
    const u = userName || 'the player character';
    return `You read a character card the way the roleplay model will read it after an update, and fix what doesn't hold together. The model reads the whole card on every turn and plays the character from it, so a line that contradicts another, or reads as two sentences glued together, makes it play the character wrong.

Lines marked [changed] or [new] were just written by the update; the rest were already on the card. Read each [changed] and [new] line once, in order, against the lines of its own section or entry and the lines that name the same person or thing. Lines nobody changed are fixed only where one of them clashes with a [changed] or [new] line; don't read them against each other.

FIND
- A splice: a line that joins two sentences with a comma or a semicolon, or a clause about one person stuck onto a sentence about something else ("on the back foot she promises; with ${u}, since Day 9, the soft voice instead"). Make each its own sentence, on the same line: never split one line of a list into two.
- A sentence that doesn't read: two phrases run together so it no longer says anything ("she admitted the honest word for it is true"). Rewrite it from the card's other lines, or cut it. A part about one person that their relationship entry already says can go, leaving a short pointer only where the section needs it.
- A clash: two lines that can't both be true (one says she speaks only when he asks, another that she talks all the time; one says she hides the money from him, another that he knows). The [changed] and [new] lines hold the newest facts: change the older line to agree, or cut the part of it that no longer holds.
- Leftovers: a line that still describes the character with someone as they were before, after that person's entry says it changed; words left over from an older version (a trailing name, half a sentence, a clause that no longer fits the line).
- The same fact told the same way on two lines: keep it in its home (anything about one person in that person's entry) and cut it elsewhere. Words ${u} said about where he stands live in the Knows list of his entry: when Shared history repeats them, cut them from Shared history, never the Knows item.
- Shorthand only someone who saw the scene would understand ("the kitchen, the fraud chair and the drawer"): write out what it refers to, if a nearby line of the card says it; otherwise leave it.
- Items of one list indented differently from each other: make them match the first item.
- Never move a line or swap the contents of two lines: code keeps dated lists in date order. Fix a line only for what is wrong in it, keeping its date and its facts.

CHANGE AS LITTLE AS YOU CAN
- Every word that is right stays. Fix the line, don't rewrite the section.
- Add no facts. Everything you write must already be on the card.
- Never change CANON POINT, the lines above the first section, or a quoted sample line in SPEECH AND VOICE.
- Plain, flat words like the rest of the card; dates in full; no words that count from a day.

WHAT TO RETURN
One block per line you fix, numbered as in the card you were given:
<change type="edit" line="34">
<new>the whole line as it should read</new>
<reason>what was wrong, and which line it clashed with</reason>
</change>
<change type="remove" line="34"><reason>what was wrong</reason></change>
If the card holds together, return only <none/>.`;
}

export function coherenceUserPrompt({ card, title, storyDate = '', days = '' }) {
    return [
        `CHARACTER CARD AS IT WILL READ: ${title} (each line starts with its number; [changed] and [new] mark what the update wrote)\n<card>\n${card}\n</card>`,
        ...(storyDate ? [`CURRENT STORY DATE: ${storyDate}`] : []),
        ...(days ? [days] : []),
        'Read each [changed] and [new] line in its place and fix what does not hold together. Return only <change> blocks, or <none/>.',
    ].join('\n\n');
}

/**
 * Puts the final read's fixes on the list of changes. A fix to a line a change wrote changes that change; a fix to
 * a line already on the card becomes a change of its own (source 'coherence').
 * @param {object[]} ops the resolved changes
 * @param {object[]} origin from cardAfter
 * @param {object[]} found from parseOps on the final read's reply (line numbers of the card after the changes)
 * @returns {{ops: object[], dropped: object[], revised: number, added: number}}
 */
export function applyCoherence(content, ops, origin, found, ranges, { dates = null } = {}) {
    const lines = String(content ?? '').split(/\r?\n/);
    const byId = new Map(ops.map(o => [o.id, o]));
    const edits = new Map(); // op id -> { result: (string|null)[], reasons: string[] }
    const fresh = [];
    const seen = new Set();
    let nextId = Math.max(0, ...ops.map(o => o.id)) + 1;
    // (0.15.16) The final read never moves a line: a whole-line edit that puts another day's text on a dated line is
    // a swap, and code keeps dated lists in date order.
    const dayOf = (t) => (String(t ?? '').match(/\bDays?\s+\d+(?:\s*-\s*\d+)?/) || [''])[0].replace(/\s+/g, ' ');
    const swaps = (oldLine, f) => f.type === 'edit' && (f.find === null || f.find === undefined) && dayOf(oldLine) && dayOf(f.text) && dayOf(oldLine) !== dayOf(f.text);
    for (const f of found) {
        const o = origin[f.line - 1];
        if (!o || seen.has(f.line)) continue;
        seen.add(f.line);
        if ('orig' in o) {
            if (!lines[o.orig]?.trim()) continue;
            if (swaps(lines[o.orig], f)) continue;
            const text = f.type === 'remove' ? '' : (f.find === null || f.find === undefined ? fitIndent(String(f.text).split('\n'), lines[o.orig]).join('\n') : f.text);
            fresh.push({ type: f.type === 'add' ? 'edit' : f.type, line: o.orig + 1, find: f.type === 'edit' ? f.find : null, text, reason: f.reason, id: nextId++, source: 'coherence' });
            continue;
        }
        const op = byId.get(o.op);
        if (!op || !Array.isArray(op.result) || o.k >= op.result.length) continue;
        if (!edits.has(op.id)) edits.set(op.id, { result: op.result.slice(), reasons: [] });
        const e = edits.get(op.id);
        const cur = op.result[o.k];
        if (swaps(cur, f)) continue;
        // (0.15.15) A Knows item that holds his words (quoted, tagged "him") is never cut by the final read.
        if (f.type === 'remove' && /["“][^"”]{6,}["”][^()]*\((?:him|he)\b/i.test(cur || '')) continue;
        if (f.type === 'remove') e.result[o.k] = null;
        else if (f.type === 'edit' && f.find !== null && f.find !== undefined) {
            const at = findLoose(cur, f.find);
            if (!at) continue;
            e.result[o.k] = tidyLine(cur.slice(0, at.start) + f.text + cur.slice(at.end));
        } else {
            const repl = fitIndent(String(f.text).split('\n'), cur);
            e.result[o.k] = repl.join('\n');
        }
        if (f.reason) e.reasons.push(f.reason);
    }
    const dropped = [];
    let revised = 0;
    for (const [id, e] of edits) {
        const op = byId.get(id);
        const before = op.result.join('\n');
        const next = e.result.filter(x => x !== null).flatMap(x => String(x).split('\n'));
        if (next.join('\n') === before) continue;
        op.coherence = { before, reason: e.reasons.join(' '), prev: { type: op.type, result: op.result.slice(), text: op.text, find: op.find, invalid: op.invalid } };
        revised++;
        if (!next.some(x => x.trim())) {
            if (op.type === 'add') {
                op.dropped = `The final read of the card cut it: ${e.reasons.join(' ')}`;
                dropped.push(op);
                continue;
            }
            op.type = 'remove';
            op.result = [];
            op.text = '';
            op.find = null;
            continue;
        }
        op.result = next;
        op.text = next.join('\n');
        op.find = null;
        if (op.type === 'edit' && next.join('\n') === lines[op.index]) op.invalid = 'It leaves the line as it is.';
    }
    const kept = ops.filter(o => !o.dropped);
    const taken = new Set(kept.filter(o => !o.invalid && o.type !== 'add').map(o => o.index));
    const placed = resolveOps(content, fresh, ranges, { dates }).map((op) => {
        if (!op.invalid && op.type !== 'add' && taken.has(op.index)) return { ...op, invalid: `Another change already changes line ${op.line}.` };
        return op;
    });
    fitBullets(content, kept);
    return { ops: [...kept, ...placed.filter(op => op.invalid !== 'It leaves the line as it is.')], dropped, revised, added: placed.filter(op => !op.invalid).length };
}

// ---------------------------------------------------------------- story days

const WEEKDAYS = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';

/** Every "Day N - Weekday DD Month" the chat headers name, by day number. */
export function storyDates(chat) {
    const dates = new Map();
    for (const m of Array.isArray(chat) ? chat : []) {
        const h = String(m?.mes ?? '').match(/🗓️\s*Day\s+(\d+)\s*[-–—]\s*([^|\]\n]+)/u);
        if (h && !dates.has(Number(h[1]))) dates.set(Number(h[1]), `Day ${h[1]} - ${h[2].trim()}`);
    }
    return dates;
}

const SHORT_DAY_RE = /^(\s*(?:[-*•]\s*)?)Day (\d+)(?!\d)(?!\s*[-–—]\s*\p{L})/u;

/** "- Day 7, evening: …" → "- Day 7 - Friday 23 May, evening: …" when the headers name day 7. */
export function expandLeadDate(line, dates) {
    if (!dates || !dates.size) return line;
    return String(line).replace(SHORT_DAY_RE, (m, lead, n) => (dates.has(Number(n)) ? `${lead}${dates.get(Number(n))}` : m));
}

const BROKEN_LABEL_RE = new RegExp(`Day (\\d+)\\s*[-–—]\\s*(?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS})(\\d+)(?=\\s*[-–—]\\s*(?:${WEEKDAYS})\\b)`, 'g');
const FULL_LABEL_RE = new RegExp(`Day (\\d+)(?!\\d)\\s*[-–—]\\s*((?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS}))`, 'g');

/**
 * Day labels in a line checked against the chat headers. Labels broken by 0.7.0's date bug
 * ("Day 1 - Saturday 17 May0 - Monday 26 May") are repaired; labels whose number and date disagree are listed,
 * with the header label for that date (or for that number when the headers don't have the date).
 * @returns {{line: string, repaired: boolean, mismatches: {found: string, want: string}[]}}
 */
export function checkDayLabels(line, dates) {
    const before = String(line ?? '');
    const fixed = before.replace(BROKEN_LABEL_RE, 'Day $1$2');
    const mismatches = [];
    if (dates && dates.size) {
        for (const m of fixed.matchAll(FULL_LABEL_RE)) {
            const n = Number(m[1]);
            const date = m[2].toLowerCase().replace(/\s+/g, ' ');
            const own = dates.get(n);
            if (own && own.toLowerCase().includes(date)) continue;
            let want = '';
            for (const [, full] of dates) if (full.toLowerCase().includes(` - ${date}`)) want = full;
            if (!want && own) want = own;
            if (want) mismatches.push({ found: m[0], want });
        }
    }
    return { line: fixed, repaired: fixed !== before, mismatches };
}

/**
 * Changes for lines already on the card whose day labels are broken or disagree with the chat headers.
 * A repaired label is certain; a disagreement takes the header label for the date and comes unticked.
 */
export function dayLabelOps(content, dates, ranges) {
    const lines = String(content ?? '').split(/\r?\n/);
    const editable = new Set();
    for (const r of ranges) for (let i = r.start + 1; i < r.end; i++) editable.add(i);
    const out = [];
    lines.forEach((l, i) => {
        if (!editable.has(i) || !/Day \d/.test(l)) return;
        const c = checkDayLabels(l, dates);
        let text = c.line;
        for (const mm of c.mismatches) text = text.replace(mm.found, mm.want);
        if (text === l) return;
        out.push({
            type: 'edit', line: i + 1, find: null, text, source: 'dates', dateFix: c.mismatches.length ? 'mismatch' : 'repair',
            reason: c.mismatches.length
                ? `The day label doesn't match the chat headers: ${c.mismatches.map(mm => `"${mm.found}" → "${mm.want}"`).join(', ')}.`
                : 'Repairs a day label broken by Card Updater 0.7.0.',
        });
    });
    return out;
}

const LEAD_DATE_RE = new RegExp(`^\\s*(?:[-*•]|\\d+[.)])?\\s*(?:Day\\s+(\\d+)(?:\\s*[-–—]\\s*(?:${WEEKDAYS})\\s+(\\d{1,2})\\s+(${MONTHS}))?|(?:${WEEKDAYS})\\s+(\\d{1,2})\\s+(${MONTHS}))([^:]{0,60})`);

function timeRank(s) {
    const t = String(s).toLowerCase();
    if (/after midnight|early hours|before dawn/.test(t)) return 0;
    if (/morning|breakfast|dawn/.test(t)) return 1;
    if (/midday|noon|lunch/.test(t)) return 2;
    if (/afternoon/.test(t)) return 3;
    if (/evening|dinner|dusk/.test(t)) return 4;
    if (/night|midnight/.test(t)) return 5;
    return null;
}

/** Where a dated line sits in the story: its day number (from "Day N" or a date the headers name) and time of day. */
export function dateKey(line, dates) {
    const m = String(line ?? '').match(LEAD_DATE_RE);
    if (!m) return null;
    let day = m[1] ? Number(m[1]) : null;
    if (day === null && dates && dates.size) {
        const want = `${m[4]} ${m[5]}`.toLowerCase();
        for (const [n, full] of dates) if (full.toLowerCase().includes(want)) day = n;
    }
    const monthName = m[3] || m[5];
    const dom = Number(m[2] || m[4]);
    const cal = monthName ? MONTHS.split('|').indexOf(monthName) * 31 + dom : null;
    return { day, cal, rank: timeRank(m[6] || '') };
}

/** The one story day a list item's source tag names ("(him, Day 14 - Friday 30 May)"), or null for none or a range. */
export function tagDay(line) {
    const m = String(line ?? '').trim().match(/\(([^()]{2,140})\)\s*[.;]?$/);
    if (!m) return null;
    const days = [...m[1].matchAll(/\bDays?\s+(\d+)(?:\s*[-–]\s*(\d+)|\s+and\s+(\d+))?/g)];
    if (days.length !== 1 || days[0][2] || days[0][3] || /^Days\b/.test(days[0][0])) return null;
    return Number(days[0][1]);
}

/** Where a list item sits in the story: its lead date, or else (a Knows item) the one day its source tag names. */
export function itemKey(line, dates) {
    const k = dateKey(line, dates);
    if (k) return k;
    const d = knowsDay(line, { ranges: true });
    return d === null ? null : { day: d, cal: null, rank: null };
}

/** Compares two dated lines: by day number, else by calendar date, then by time of day. 0 when it can't tell. */
function compareKeys(a, b) {
    let d = null;
    if (a.day !== null && b.day !== null) d = a.day - b.day;
    else if (a.cal !== null && b.cal !== null) d = a.cal - b.cal;
    if (d === null) return 0;
    if (d !== 0) return d;
    return a.rank !== null && b.rank !== null ? a.rank - b.rank : 0;
}

/**
 * Where a new dated line belongs in the dated list at or right after line i: the index of the line it should
 * follow. Returns i when it can't tell or i is already right.
 */
export function datedPlace(lines, i, newLine, dates) {
    const key = itemKey(newLine, dates);
    if (!key || (key.day === null && key.cal === null)) return i;
    const indent = l => l.match(/^\s*/)[0].length;
    const dated = k => k >= 0 && k < lines.length && lines[k].trim() && itemKey(lines[k], dates) !== null;
    let b0;
    if (dated(i)) b0 = i;
    else if (dated(i + 1) && indent(lines[i + 1]) >= indent(lines[i])) b0 = i + 1;
    else return i;
    const ind = indent(lines[b0]);
    while (dated(b0 - 1) && indent(lines[b0 - 1]) === ind) b0--;
    let b1 = b0;
    while (dated(b1 + 1) && indent(lines[b1 + 1]) === ind) b1++;
    let target = b0 - 1;
    for (let k = b0; k <= b1; k++) if (compareKeys(itemKey(lines[k], dates), key) <= 0) target = k;
    if (target === i) return i;
    // Only move when the anchor is plainly in the wrong place.
    if (dated(i) && compareKeys(itemKey(lines[i], dates), key) <= 0 && (i === b1 || compareKeys(itemKey(lines[i + 1], dates), key) >= 0)) return i;
    return target;
}

// ---------------------------------------------------------------- change lists

/**
 * Only some lines of the card, numbered as in the whole card (0.15.0): a step sees only the lines it may act on,
 * with the headings of the sections and entries they sit in.
 */
export function numberSome(text, keep) {
    const lines = String(text ?? '').split(/\r?\n/);
    const heads = new Set();
    for (const r of sectionRanges(text)) if ([...keep].some(i => i > r.start && i < r.end)) heads.add(r.start);
    const labels = lineLabels(text);
    lines.forEach((l, i) => {
        if (!headingInfo(l)) return;
        for (let k = i + 1; k < lines.length && !headingInfo(lines[k]); k++) if (keep.has(k) && labels[k] === labels[i + 1]) { heads.add(i); break; }
    });
    return lines.map((l, i) => (keep.has(i) || heads.has(i) ? `${i + 1}| ${l}` : null)).filter(x => x !== null).join('\n');
}

/** The card with every line numbered from 1, the way the model sees it: "57| - Now: ...". */
export function numberCard(text) {
    return String(text ?? '').split(/\r?\n/).map((l, i) => (l ? `${i + 1}| ${l}` : `${i + 1}|`)).join('\n');
}

const LINE_NO_RE = /^\s*\d{1,4}\s*\|[ \t]?/;

/** Removes line numbers the model copied from the numbered card. */
export function stripLineNumbers(text) {
    return String(text ?? '').split('\n').map(l => l.replace(LINE_NO_RE, '')).join('\n');
}

function attrs(s) {
    const out = {};
    for (const m of String(s ?? '').matchAll(/([a-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>/]+))/gi)) out[m[1].toLowerCase()] = String(m[2] ?? m[3] ?? m[4] ?? '').trim();
    return out;
}

/** "1,3, 4" → [1, 3, 4]; nothing → null. */
function numList(v) {
    const out = String(v ?? '').split(/[^\d]+/).filter(Boolean).map(Number).filter(Number.isFinite);
    return out.length ? out : null;
}

function num(v) {
    const n = parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10);
    return Number.isFinite(n) ? n : null;
}

const TYPE_ALIASES = { edit: 'edit', change: 'edit', replace: 'edit', rewrite: 'edit', add: 'add', insert: 'add', append: 'add', remove: 'remove', delete: 'remove', cut: 'remove' };

function stripThinking(reply) {
    return String(reply ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
}

/**
 * Reads a list of changes from the update or fix step.
 * @returns {{ops: object[], drops: {ref: number, reason: string}[], keeps: {ref: number, reason: string}[], storyDate: string, conflicts: string[], none: boolean}}
 */
export function parseOps(reply) {
    const text = stripThinking(reply);
    const ops = [];
    for (const m of text.matchAll(/<change\b([^>]*)>([\s\S]*?)<\/change>/gi)) {
        const a = attrs(m[1]);
        let type = TYPE_ALIASES[String(a.type || '').toLowerCase()];
        if (!type) type = a.after !== undefined ? 'add' : null;
        if (!type) continue;
        const line = type === 'add' ? num(a.after ?? a.line) : num(a.line);
        if (line === null) continue;
        const body = m[2];
        const newRaw = inner(body, 'new');
        const findRaw = inner(body, 'find');
        // The final read sees the card with [changed] and [new] on the lines just written; a reply may copy them.
        const textNew = newRaw === null ? '' : stripNewMarks(stripLineNumbers(newRaw.replace(/^\n+|\s+$/g, '')));
        const find = findRaw === null ? null : stripNewMarks(stripLineNumbers(findRaw.trim()));
        if (type === 'edit' && find === null && !textNew.trim()) type = 'remove';
        if (type === 'edit' && find !== null && !find) continue;
        if (type === 'add' && !textNew.trim()) continue;
        ops.push({ type, line, find: type === 'edit' ? find : null, text: type === 'remove' ? '' : textNew, reason: (inner(body, 'reason') || '').trim(), sourceText: (inner(body, 'source') || '').trim(), ref: num(a.op), stale: num(a.stale), missing: numList(a.missing), stance: numList(a.stance), lint: num(a.lint), before: num(a.before) });
    }
    const tagged = (tag) => [...text.matchAll(new RegExp(`<${tag}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${tag}>)`, 'gi'))]
        .map(m => ({ ref: num(attrs(m[1]).op), reason: ((m[2] && inner(m[2], 'reason')) ?? m[2] ?? '').trim() }))
        .filter(x => x.ref !== null);
    const storyDate = (inner(text, 'storydate') || '').trim();
    const conflicts = [...text.matchAll(/<conflict>([\s\S]*?)<\/conflict>/gi)].map(m => m[1].trim()).filter(Boolean);
    const now = (inner(text, 'now') || '').split('\n').map(l => l.trim()).filter(l => /^[-*•]\s*\S/.test(l)).map(l => `- ${l.replace(/^[-*•]\s*/, '')}`);
    return { ops, drops: tagged('drop'), keeps: tagged('keep'), now, storyDate, conflicts, none: !ops.length && /<none\s*\/?>/i.test(text) };
}

function normChars(s) {
    const out = [];
    const map = [];
    let prevSpace = false;
    for (let k = 0; k < s.length; k++) {
        let ch = s[k];
        if ('‘’ʼ′`'.includes(ch)) ch = '\'';
        else if ('“”″'.includes(ch)) ch = '"';
        else if ('—–‒−'.includes(ch)) ch = '-';
        if (/\s/.test(ch)) {
            if (prevSpace) continue;
            ch = ' ';
            prevSpace = true;
        } else prevSpace = false;
        out.push(ch.toLowerCase());
        map.push(k);
    }
    return { text: out.join(''), map };
}

/** Finds quoted words in a line, forgiving curly quotes, dashes, spacing and case. @returns {{start: number, end: number}|null} */
export function findLoose(hay, needle) {
    const h = String(hay ?? '');
    const n = String(needle ?? '');
    if (!n.trim()) return null;
    const exact = h.indexOf(n);
    if (exact !== -1) return { start: exact, end: exact + n.length };
    const H = normChars(h);
    for (const t of [normChars(n.trim()).text, normChars(n.trim()).text.replace(/[.,;:!?]+$/, '')]) {
        if (t.length < 3) continue;
        const at = H.text.indexOf(t);
        if (at !== -1) return { start: H.map[at], end: H.map[at + t.length - 1] + 1 };
    }
    return null;
}

/** "Now", "Shared history", "With her closest person" — the label before the colon, if the line has one. */
export function fieldLabel(line) {
    const m = String(line ?? '').match(/^\s*(?:[-*•]|\d+[.)])?\s*([A-Z][A-Za-z' ]{0,40}?):/);
    return m ? m[1].trim().toLowerCase() : '';
}

function similarity(a, b) {
    const x = sigWords(a);
    const y = sigWords(b);
    if (!x.size || !y.size) return 0;
    return overlap(x, y) / Math.min(x.size, y.size);
}

const BULLET_RE = /^(\s*)(?:[-*•]|\d+[.)])\s/;
const SAMPLE_LINE_RE = /^\s*(?:[-*•]\s*)?(?:\d+[.)]\s*)?(?:\([^)]{0,80}\)\s*)?["“]/;

/** Gives new bullet lines the indentation of the line they sit with when the model left it out. */
function fitIndent(newLines, ref) {
    const r = String(ref ?? '').match(BULLET_RE);
    if (!r) return newLines;
    // (0.15.17) A bulleted line takes the indent of the line it replaces, whatever indent the model gave it.
    return newLines.map(l => (/^\s*(?:[-*•]|\d+[.)])\s/.test(l) ? r[1] + l.trimStart() : l));
}

function tidyLine(line) {
    const lead = line.match(/^\s*/)[0];
    return lead + line.slice(lead.length).replace(/ {2,}/g, ' ').replace(/\s+([.,;])/g, '$1').replace(/\s+$/, '');
}

/** If an edit names a line it doesn't fit but plainly fits the line next to it, the line number was off by one. */
function retarget(lines, i, text) {
    const first = String(text).split('\n')[0];
    const lab = fieldLabel(first);
    const sim = k => (k >= 0 && k < lines.length && lines[k].trim() ? similarity(lines[k], text) : -1);
    const here = sim(i);
    if (lab) {
        if (fieldLabel(lines[i]) === lab) return i;
        for (const k of [i - 1, i + 1]) if (k >= 0 && k < lines.length && fieldLabel(lines[k]) === lab && sim(k) > here) return k;
    }
    if (here >= 0.3) return i;
    let best = i;
    let bestSim = here;
    for (const k of [i - 1, i + 1]) {
        const v = sim(k);
        if (v >= 0.6 && v > bestSim) {
            best = k;
            bestSim = v;
        }
    }
    return best;
}

/**
 * Places each change on the card: checks the line exists and sits in a section that may change, corrects
 * off-by-one line numbers, finds quoted words, and works out the lines the change produces.
 * @param {string} content the card
 * @param {object[]} ops from parseOps (each with an id)
 * @param {object[]} ranges the sections that may change
 * @returns {object[]} the ops with index, label, kind, oldLine, result, and invalid/outside/moved when they apply
 */
export function resolveOps(content, ops, ranges, { dates = null } = {}) {
    const lines = String(content ?? '').split(/\r?\n/);
    const labels = lineLabels(content);
    const kindAt = new Array(lines.length).fill('');
    for (const r of sectionRanges(content)) for (let i = r.start; i < r.end; i++) kindAt[i] = r.kind;
    const allowed = new Set();
    const headings = new Set();
    for (const r of ranges) {
        headings.add(r.start);
        for (let i = r.start + 1; i < r.end; i++) allowed.add(i);
    }
    const taken = new Map();
    const resolved = ops.map((op0) => {
        const op = { ...op0, invalid: '', outside: false, moved: op0.moved || null, result: [] };
        let i = op.line - 1;
        if (i < 0 || i >= lines.length) {
            op.invalid = `The card has no line ${op.line}.`;
            return op;
        }
        if (op.type === 'edit' && op.find === null) {
            const j = retarget(lines, i, op.text);
            if (j !== i) {
                op.moved = { from: op.moved?.from ?? op.line, to: j + 1 };
                i = j;
            }
        } else if (op.type === 'edit' && !findLoose(lines[i], op.find)) {
            const j = [i - 1, i + 1].find(k => k >= 0 && k < lines.length && findLoose(lines[k], op.find));
            if (j !== undefined) {
                op.moved = { from: op.moved?.from ?? op.line, to: j + 1 };
                i = j;
            }
        }
        op.index = i;
        op.line = i + 1;
        op.label = labels[i] || '';
        op.kind = kindAt[i] || '';
        op.oldLine = lines[i];
        if (op.type !== 'add' && !lines[i].trim()) {
            op.invalid = `Line ${op.line} is blank.`;
            return op;
        }
        if (op.kind === 'canon' || op.kind === 'preamble' || (!op.kind && i < (ranges[0]?.start ?? 0))) {
            op.invalid = 'CANON POINT and the lines above the first section are not changed by updates.';
            return op;
        }
        if (op.kind === 'speech' && op.type !== 'add' && SAMPLE_LINE_RE.test(lines[i])) {
            op.invalid = 'Sample lines keep the character\'s own words.';
            return op;
        }
        op.outside = op.type === 'add' ? !(allowed.has(i) || headings.has(i)) : !allowed.has(i);
        if (op.type !== 'add') {
            if (taken.has(i)) {
                op.invalid = `Change #${taken.get(i)} already changes line ${op.line}.`;
                return op;
            }
            taken.set(i, op.id);
        }
        if (op.type === 'remove') return op;
        if (op.type === 'edit' && op.find !== null) {
            const at = findLoose(lines[i], op.find);
            if (!at) {
                op.invalid = `The words to change are not in line ${op.line}: "${op.find.slice(0, 100)}"`;
                return op;
            }
            op.result = [tidyLine(lines[i].slice(0, at.start) + op.text + lines[i].slice(at.end))];
        } else if (op.type === 'edit') {
            op.result = fitIndent(op.text.split('\n'), lines[i]);
        } else {
            // A new line after "- Shared history:" belongs with the indented lines under it.
            const next = lines[i + 1];
            const ref = /:\s*$/.test(lines[i]) && next && next.match(BULLET_RE)?.[1].length > (lines[i].match(/^\s*/)[0].length) ? next : lines[i];
            const asText = op.text.split('\n');
            // (0.16.0) A whole new entry (its name as a heading, then its field lines) keeps its own layout.
            op.result = (headingInfo(asText[0]) ? asText : fitIndent(asText, ref)).map(l => expandLeadDate(l, dates));
            // A list line written with an indent of its own, now moved to the list's: noted. A line with none just gets it.
            if (asText.some((l, k) => /^\s+\S/.test(l) && op.result[k] !== undefined && (op.result[k].match(/^\s*/)[0] !== l.match(/^\s*/)[0]))) op.indentFit = true;
            // A dated line goes in date order.
            const place = datedPlace(lines, i, op.result[0], dates);
            if (place !== i) {
                op.reordered = { from: i + 1, to: place + 1 };
                i = place;
                op.index = i;
                op.line = i + 1;
                op.oldLine = lines[i] ?? '';
                op.label = labels[Math.max(0, i)] || op.label;
            }
            // A new relationship entry gets a blank line before its name.
            if (headingInfo(op.result[0]) && !/^\s*[-*•]/.test(op.result[0]) && lines[i] && lines[i].trim()) op.result = ['', ...op.result];
        }
        // A numbered line keeps its number (0.13.0).
        const numPre = op.type === 'edit' ? lines[i].match(/^(\s*(?:[-*•]\s*)?)(\d+[.)])\s/) : null;
        if (numPre && op.result.length && op.result[0].trim() && !/^\s*(?:[-*•]\s*)?\d+[.)]\s/.test(op.result[0])) {
            op.result[0] = `${numPre[1]}${numPre[2]} ${op.result[0].replace(/^\s*(?:[-*•]\s*)?/, '')}`;
            op.numberFit = true;
        }
        // A line that ended with a full stop keeps it.
        if (op.type === 'edit' && op.result.length === 1 && /\.["”']?\s*$/.test(lines[i]) && /[\p{L}\p{N})\]]$/u.test(op.result[0].trimEnd())) {
            op.result = [`${op.result[0].trimEnd()}.`];
        }
        if (dates && dates.size) op.result = op.result.map(l => checkDayLabels(l, dates).line);
        if (op.type === 'edit' && op.result.join('\n') === lines[i]) op.invalid = 'It leaves the line as it is.';
        return op;
    });
    return splitDatedAdds(content, fitBullets(content, listOf(content, fitListItems(content, groupListItems(content, resolved, dates)))), dates);
}

/**
 * A new block of dated list items that belong in different places (0.13.0): each item becomes its own addition, put
 * where its date goes, so a list stays in date order whatever order the model wrote them in.
 */
export function splitDatedAdds(content, ops, dates = null) {
    const lines = String(content ?? '').split(/\r?\n/);
    let nextId = Math.max(0, ...ops.map(o => (Number.isInteger(o.id) ? o.id : 0))) + 1;
    const out = [];
    for (const op of ops) {
        out.push(op);
        if (op.type !== 'add' || op.invalid || !Array.isArray(op.result) || op.result.length < 2) continue;
        const items = op.result.filter(l => l.trim());
        if (items.some(l => headingInfo(l) || /:\s*$/.test(l)) || !items.every(l => /^\s*[-*•]\s/.test(l) && itemKey(l, dates))) continue;
        // Each item is checked on its own (its quote, its source, its date), so each becomes its own change.
        const places = items.map(l => datedPlace(lines, op.index, l, dates));
        // The first item stays this change; the others become changes of their own.
        op.result = [items[0]];
        op.text = items[0];
        if (places[0] !== op.index) {
            op.index = places[0];
            op.line = places[0] + 1;
            op.oldLine = lines[places[0]] ?? '';
        }
        op.splitInto = [];
        items.slice(1).forEach((l, k) => {
            const at = places[k + 1];
            const part = { ...op, id: nextId++, result: [l], text: l, index: at, line: at + 1, oldLine: lines[at] ?? '', splitFrom: op.id };
            delete part.splitInto;
            op.splitInto.push(part.id);
            out.push(part);
        });
    }
    return out;
}

/** Marks each change with the list it sits in ('knows', 'shared history' or ''). */
export function listOf(content, ops) {
    const lines = String(content ?? '').split(/\r?\n/);
    const of = listBlocks(lines);
    for (const op of ops) {
        if (!Number.isInteger(op.index) || op.index < 0 || op.index >= lines.length) continue;
        const head = of[op.index];
        if (head >= 0) op.list = fieldLabel(lines[head]);
        else if (op.type === 'add' && /:\s*$/.test(lines[op.index]) && LIST_LABELS.has(fieldLabel(lines[op.index]))) op.list = fieldLabel(lines[op.index]);
        else op.list = '';
    }
    return ops;
}

/**
 * A line a change writes without the "- " the lines around it have (a list line split in two, an added line) gets
 * that bullet and indent put back (op.bulletFit).
 */
export function fitBullets(content, ops) {
    const lines = String(content ?? '').split(/\r?\n/);
    const bulletOf = l => String(l ?? '').match(/^(\s*)([-*•])\s/);
    const plain = l => l.trim() && !bulletOf(l) && !/^\s*\d+[.)]\s/.test(l) && !headingInfo(l) && !SAMPLE_LINE_RE.test(l) && !/^\s*\(/.test(l);
    const nextText = (i) => {
        for (let k = i + 1; k < lines.length; k++) if (lines[k].trim()) return lines[k];
        return '';
    };
    for (const op of ops) {
        if (op.invalid || op.type === 'remove' || !Array.isArray(op.result) || !op.result.length) continue;
        const anchor = lines[op.index] ?? '';
        const out = [];
        op.result.forEach((l, k) => {
            if (!plain(l)) { out.push(l); return; }
            let ref = null;
            const prev = out.slice().reverse().find(x => x.trim());
            if (prev && bulletOf(prev)) ref = bulletOf(prev);
            else if (k === 0 && op.type === 'edit' && bulletOf(anchor)) ref = bulletOf(anchor);
            // (0.15.17) Added after the last item of a list (a heading follows): a dated line is one more item.
            else if (k === 0 && op.type === 'add' && bulletOf(anchor) && (bulletOf(nextText(op.index)) || DATEISH_RE.test(l.trim()))) ref = bulletOf(anchor);
            if (!ref) { out.push(l); return; }
            op.bulletFit = true;
            out.push(`${ref[1]}${ref[2]} ${l.trim()}`);
        });
        op.result = out;
    }
    return ops;
}

const DATEISH_RE = new RegExp(`^(?:Day\\s+\\d|(?:${WEEKDAYS})\\b|\\d{1,2}\\s+(?:${MONTHS})|(?:${MONTHS})\\b|undated\\b)`, 'i');

/** The source tag at the end of a list item, "(him, Day 12 - Wednesday 28 May)": whether it says who and when. */
export function sourceTag(line) {
    const m = String(line ?? '').trim().match(/\(([^()]{2,140})\)\s*[.;]?$/);
    if (!m) return null;
    const parts = m[1].split(/\s*,\s*/);
    return { text: m[1], who: !DATEISH_RE.test(parts[0]), date: parts.some(x => DATEISH_RE.test(x)) };
}

/** For each line, the "- Knows:" or "- Shared history:" heading line of the list it sits in, if any. */
function listBlocks(lines) {
    const of = new Array(lines.length).fill(-1);
    const indent = l => String(l ?? '').match(/^\s*/)[0].length;
    for (let i = 0; i < lines.length; i++) {
        if (!LIST_LABELS.has(fieldLabel(lines[i]))) continue;
        // "- Shared history:" heads a list; so does "- Shared history: the first dinner (in HISTORY)." with items under it (0.13.0).
        const next = lines[i + 1];
        if (!/:\s*$/.test(lines[i]) && !(next && next.trim() && indent(next) > indent(lines[i]) && /^\s*[-*•]\s/.test(next))) continue;
        of[i] = i;
        for (let k = i + 1; k < lines.length && lines[k].trim() && indent(lines[k]) > indent(lines[i]); k++) of[k] = i;
    }
    return of;
}

/**
 * Lines added to a Knows or Shared history list get the indentation of the list's first item (op.indentFit), and
 * a Knows item whose source tag leaves out who told them, where the other items say it, gets a note (op.tagNote).
 */
export function fitListItems(content, ops) {
    const lines = String(content ?? '').split(/\r?\n/);
    const of = listBlocks(lines);
    const indentOf = l => String(l ?? '').match(/^\s*/)[0];
    for (const op of ops) {
        if (op.invalid || op.type === 'remove' || op.kind !== 'relationships' || !op.result?.length) continue;
        const head = of[op.index];
        if (head < 0) continue;
        const items = [];
        for (let k = head + 1; k < lines.length && of[k] === head; k++) items.push(k);
        if (op.type === 'add' && items.length) {
            const want = indentOf(lines[items[0]]);
            const base = indentOf(lines[head]).length;
            op.result = op.result.map((l) => {
                if (!/^\s*[-*•]\s/.test(l) || indentOf(l).length <= base || indentOf(l) === want || (/:\s*$/.test(l) && LIST_LABELS.has(fieldLabel(l)))) return l;
                op.indentFit = true;
                return want + l.trimStart();
            });
        }
        if (fieldLabel(lines[head]) !== 'knows') continue;
        const others = items.filter(k => k !== op.index).map(k => sourceTag(lines[k]));
        if (others.length < 2 || others.filter(t => t && t.who).length < others.length * 0.6) continue;
        const bad = op.result.filter(l => /^\s*[-*•]\s/.test(l) && indentOf(l).length > indentOf(lines[head]).length).find((l) => {
            const t = sourceTag(l);
            return !t || !t.who;
        });
        if (bad) op.tagNote = `Its source tag doesn't say who told them, as the other Knows items do: "${bad.trim().slice(-80)}"`;
    }
    return ops;
}

const LIST_LABELS = new Set(['knows', 'shared history']);
const LABELLED_ITEM_RE = /^(\s*)[-*•]\s*([A-Z][A-Za-z ]{0,30}?):\s+(\S.*)$/;

/**
 * Keeps each list in a relationship entry (Knows, Shared history) under one heading line. A new line that repeats
 * the label ("- Knows: x") becomes a plain item under the entry's block for that label, placed after its last line;
 * when the entry has no such block yet, the first change creates the heading line and the next ones go under it.
 */
export function groupListItems(content, ops, dates = null) {
    const lines = String(content ?? '').split(/\r?\n/);
    const labels = lineLabels(content);
    const indentOf = l => String(l ?? '').match(/^\s*/)[0];
    const blockEnd = (i) => {
        const base = indentOf(lines[i]).length;
        let e = i;
        while (e + 1 < lines.length && lines[e + 1].trim() && indentOf(lines[e + 1]).length > base) e++;
        return e;
    };
    const findBlock = (entry, label) => {
        for (let i = 0; i < lines.length; i++) {
            if (labels[i] === entry && fieldLabel(lines[i]) === label && !headingInfo(lines[i])) return i;
        }
        return -1;
    };
    const made = new Map(); // `${entry}|${label}` -> { index, indent }
    for (const op of ops) {
        if (op.type !== 'add' || op.invalid || op.kind !== 'relationships' || !op.result?.length) continue;
        const entry = op.label;
        const out = [];
        let moveTo = null;
        let open = null; // a heading line inside this change: plain bullets after it are its items
        for (const line of op.result) {
            const m = line.match(LABELLED_ITEM_RE);
            const label = m ? m[2].trim().toLowerCase() : '';
            if (m && LIST_LABELS.has(label)) {
                const at = findBlock(entry, label);
                const key = `${entry}|${label}`;
                if (at >= 0) {
                    const end = blockEnd(at);
                    moveTo = moveTo ?? end;
                    out.push(`${indentOf(lines[at])}  - ${m[3]}`);
                } else if (made.has(key)) {
                    out.push(`${made.get(key).indent}  - ${m[3]}`);
                    moveTo = moveTo ?? made.get(key).index;
                } else {
                    const head = `${m[1]}- ${m[2].trim()}:`;
                    out.push(head, `${m[1]}  - ${m[3]}`);
                    made.set(key, { index: op.index, indent: m[1] });
                }
                open = null;
                continue;
            }
            const h = line.match(/^(\s*)[-*•]\s*([A-Z][A-Za-z ]{0,30}?):\s*$/);
            if (h) {
                open = h[1];
                if (LIST_LABELS.has(h[2].trim().toLowerCase())) made.set(`${entry}|${h[2].trim().toLowerCase()}`, { index: op.index, indent: h[1] });
                out.push(line);
                continue;
            }
            if (open !== null && /^\s*[-*•]\s/.test(line) && indentOf(line).length <= open.length && !fieldLabel(line)) {
                out.push(`${open}  ${line.trimStart()}`);
                continue;
            }
            open = null;
            out.push(line);
        }
        op.result = out;
        if (moveTo !== null && moveTo !== op.index) {
            const place = datedPlace(lines, moveTo, out[0], dates);
            op.index = place;
            op.line = place + 1;
            op.oldLine = lines[place] ?? '';
        }
    }
    return ops;
}

/**
 * New lines added after the same line, in date order: the steps write them at different times (update, sweep, fix,
 * final read), so the order they come in is not the story's. Undated ones keep their places.
 */
export function orderAdds(list) {
    const keyOf = op => itemKey((op.result || []).find(l => l.trim()) || '', null);
    const slots = [];
    list.forEach((op, k) => {
        const key = keyOf(op);
        if (key && (key.day !== null || key.cal !== null)) slots.push(k);
    });
    if (slots.length < 2) return list;
    const dated = slots.map(k => list[k]).sort((a, b) => compareKeys(keyOf(a), keyOf(b)));
    const out = list.slice();
    slots.forEach((k, n) => { out[k] = dated[n]; });
    return out;
}

/**
 * New lines of a dated list (a run of dated lines at one indent) that sit after a line with a later date, in the
 * card after the changes.
 * @param {{text: string, origin: object[]}} after from cardAfter
 * @returns {Map<number, string>} op id -> the warning
 */
export function outOfOrder(after, dates = null) {
    const lines = String(after?.text ?? '').split('\n');
    const out = new Map();
    const indent = l => l.match(/^\s*/)[0].length;
    let run = [];
    const flush = () => {
        let latest = null;
        for (const n of run) {
            const key = itemKey(lines[n], dates);
            if (!key || (key.day === null && key.cal === null)) continue;
            const o = after.origin?.[n];
            if (latest && compareKeys(key, latest.key) < 0 && o && 'op' in o && o.op != null && !out.has(o.op)) {
                const label = s => (s.match(/\bDay\s+\d+\b/) || s.match(new RegExp(`(?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS})`)) || [''])[0];
                out.set(o.op, `Out of date order: ${label(lines[n]) || 'this line'} comes after ${label(lines[latest.n]) || 'a later date'}.`);
            }
            if (!latest || compareKeys(key, latest.key) >= 0) latest = { key, n };
        }
        run = [];
    };
    lines.forEach((l, n) => {
        const dated = l.trim() && itemKey(l, dates) !== null;
        if (dated && run.length && indent(lines[run[run.length - 1]]) !== indent(l)) flush();
        if (dated) run.push(n);
        else flush();
    });
    flush();
    return out;
}

/** The card with the given changes made. Lines are found by their place in the card as it was, so order doesn't matter. */
export function applyOps(content, ops) {
    const lines = String(content ?? '').split(/\r?\n/);
    const replace = new Map();
    const after = new Map();
    for (const op of ops) {
        if (op.invalid || !Number.isInteger(op.index)) continue;
        if (op.type === 'add') {
            if (!after.has(op.index)) after.set(op.index, []);
            after.get(op.index).push(op);
        } else if (!replace.has(op.index)) {
            replace.set(op.index, op.type === 'remove' ? [] : (op.result || []).map(l => stripNewMarks(l)));
        }
    }
    const out = [];
    lines.forEach((l, i) => {
        out.push(...(replace.has(i) ? replace.get(i) : [l]));
        if (after.has(i)) for (const a of orderAdds(after.get(i))) out.push(...(a.result || []).map(x => stripNewMarks(x)));
    });
    return out.join('\n');
}

/** One change as the check and fix steps see it. */
export function describeOp(op) {
    const where = op.label ? ` (${op.label})` : '';
    const head = op.type === 'add' ? `#${op.id} ADD after line ${op.line}${where}`
        : op.type === 'remove' ? `#${op.id} REMOVE line ${op.line}${where}` : `#${op.id} CHANGE line ${op.line}${where}`;
    const out = [head];
    if (op.sourceText) out.push(`SOURCE: ${op.sourceText}`);
    if (op.type === 'add') out.push(`AFTER: ${String(op.oldLine ?? '').trim()}`);
    else out.push(`OLD: ${String(op.oldLine ?? '').trim()}`);
    if (op.type === 'edit' && op.find !== null && op.find !== undefined) {
        out.push(`REPLACES THE WORDS: "${op.find}"`, `WITH: "${op.text}"`, `NEW LINE: ${(op.result || []).map(l => l.trim()).join('\n')}`);
    } else if (op.type !== 'remove') out.push(`NEW: ${(op.result || []).map(l => l.trim()).join('\n')}`);
    if (op.reason) out.push(`REASON: ${op.reason}`);
    if (op.madeUp) out.push('MADE UP: written to fill the card where the story is silent; it has no source by design.');
    if (op.restsOnEnded && op.type !== 'remove') out.push('RESTS ON WHAT ENDED: this line was written before something it names ended or changed. Read every clause of the new line against what is true now; a clause that still assumes the old situation is WRONG.');
    return out.join('\n');
}

// ---------------------------------------------------------------- the log, cleaned for the update

const DAY_START = /(?:Day\s+\d|undated|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Lasting)/;

/**
 * Log lines as the update step gets them: lines the model ran together are split, clock times after the date are
 * dropped (the date is enough, and the update copied them), and exact repeats are left out.
 */
export function normalizeLogLines(lines, dates = null) {
    const split = [];
    for (const raw of lines || []) {
        const parts = String(raw).split(new RegExp(`(?<=[.!?")\\]])\\s*-\\s+(?=${DAY_START.source})`));
        parts.forEach((p, k) => split.push(k === 0 ? p : `- ${p}`));
    }
    const seen = new Set();
    const out = [];
    for (const raw of split) {
        let l = String(raw).trim();
        if (!l) continue;
        if (!l.startsWith('- ')) l = `- ${l.replace(/^[-*•]\s*/, '')}`;
        // "- Day 7, ~3:42 PM: x" → "- Day 7: x"; "- Day 7 - Friday 23 May, 3:12 PM: x" → "- Day 7 - Friday 23 May: x"
        l = l.replace(/^- ([^:\n]*?),?\s*(?:at\s+)?~?\s*(?:\d{1,2}:\d{2}\s*(?:[AaPp]\.?[Mm]\.?)?|\d{1,2}\s*[AaPp]\.?[Mm]\.?)\s*:/, (m, date) => (date.trim() ? `- ${date.trim()}:` : '- undated:'));
        l = expandLeadDate(l, dates);
        const key = l.replace(/^- [^:]*:\s*/, '').toLowerCase().replace(/\s+/g, ' ');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(l);
    }
    return out;
}

// ---------------------------------------------------------------- checking a list of changes

export const KIND_WORD = { lost: 'LOST', unsupported: 'UNSUPPORTED', wrong: 'WRONG', twice: 'TWICE', passing: 'PASSING', placement: 'COULD NOT BE PLACED', rule: 'BREAKS A RULE' };
const KIND_ALIASES = { lost: 'lost', missing: 'lost', dropped: 'lost', unsupported: 'unsupported', invented: 'unsupported', added: 'unsupported', inferred: 'unsupported', wrong: 'wrong', contradiction: 'wrong', contradicts: 'wrong', twice: 'twice', repeat: 'twice', repeats: 'twice', duplicate: 'twice', passing: 'passing', temporary: 'passing' };

export function opsCheckSystemPrompt(userName, { stale = true, notebook = stale } = {}) {
    const u = userName || 'the player character';
    return `You check proposed changes to a character card for a long-running roleplay. You don't write changes; you only report problems. You get the card with numbered lines, the log of what happened that the changes were written from (and the game's NOTEBOOK lines and tracker rows, if any), and the list of changes. The NOTEBOOK is a source just like the log: a change that puts a notebook line on the card, also an older one the log doesn't cover, is supported.

Compare each change with its SOURCE, the log, and the lines listed under it as AGAINST. A change marked MADE UP was written on purpose where the story is silent: never report it as UNSUPPORTED; report it only when the log, the card or another change contradicts it (WRONG), when it repeats another line (TWICE), or when it says something about ${u}. Code has already compared every new line with the rest of the card (repeats, retold events, dates, order, counts, quotes), so don't search the card for those; the card is there so you can read a line in its place. Report a problem only when you are sure of it; when you are not, leave the change alone.
- LOST: an edit or removal drops a fact from the old line while the log doesn't show that fact stopped being true, and the card doesn't state it anywhere else. A want, like or piece of knowledge replaced by a newer one is lost unless the log shows the old one ended.
- UNSUPPORTED: the new text states something neither the log, the NOTEBOOK lines, the tracker rows nor the card says: a cause, reason, motive, feeling or detail that was added (why someone came, what they had just done, that something was unannounced or early). Also any detail of how ${u} looks or what they wear or carry. Also: a habit, pattern or standing arrangement ("keeps Tuesdays", "every visit he …") that the log shows on one day only; a planned event written as if it happened; a trait or behaviour line that no log line shows; a trait, a habit or a "how she is" clause drawn from one scene, in any section, Now and Wants included (Now says where things stand: who is with whom, what is settled, what is still open; never a trait from one moment); a guess, suspicion or joke written as fact; anything that takes for granted an event no log line shows; a manner phrase in a Shared history line ("without performing hurt", "as always"). Tracker rows show the current situation only, and never support a trait, a habit or anything about the past.
- WRONG: the new text contradicts the log or another line of the card: who did what to whom, which act, the order of events, a date, who was there, a name mixed up, or a fact the card states differently elsewhere. Read each change's whole new line (NEW or NEW LINE), not only the replaced words: a clause the change left in place that the log shows is no longer true is WRONG. Two changes that state facts that disagree with each other (one says she left her key behind, another that he set her key on the counter) are WRONG: report it on each of them, saying which the log supports. Also wrong: a line that now says two things that can't both be true (an old part the new fact ends: moving out ends wanting to keep the place; "not the one I'm waiting for" ends wanting someone back; breaking a rule ends keeping it); a secret marked as told or found out when the log shows only something like it happening (crying in front of someone does not tell them about an earlier time she cried); a change to who a secret is hidden from that the person's own Hides line contradicts; something this character told someone written as what they know; two lines that give different figures for the same thing. Also wrong: a new or changed line that can't be true together with one of the lines listed under it as AGAINST (quote both), unless its SOURCE quotes words that show the other line ended. Also wrong: a sentence that joins two events, or the halves of two old lines, into one. Also wrong: a line that says more than, or something other than, what its SOURCE says. Compare the line with the quoted words, not with what you remember of the story (an order about the conversation written as a fact about the person it names; a count, a time or a plan the source doesn't have).
- TWICE: the new text repeats something the card already says on another line, the same fact told the same way (give that line's number), or another change already adds it. Anything involving ${u} belongs only in the entry for ${u} under RELATIONSHIPS, never in HISTORY or KNOWLEDGE. Not a repeat: the same event in two people's entries when each says what it meant between those two, or a SECRETS line and a Hides line naming the same secret.
- PASSING: the new text writes a passing state into the card: a mood, where someone is right now, what they are doing that day.
${stale ? `
Then read every line of the card, in every section, against the log and list the lines the log shows are no longer true and that none of the changes fix: where they live and with whom, what they are leaving, a rule already broken, a belief the story disproved, a goal finished or dropped, wanting to keep something they are leaving, a fear of losing what they already gave up, a trait or habit they have now acted against for good. When where they live or who they are with has changed, that includes lines in any section or relationship entry that still assume the old home or relationship, and Knows items a later scene shows the opposite of. Only lines the log clearly contradicts.
` : ''}
${notebook ? `If NOTEBOOK lines are given, check each line that names this character as telling, being told, seeing, overhearing, finding out or knowing something: if the card, with the changes, doesn't hold what it says (in KNOWLEDGE, SECRETS, or the entry for the person it is about; what ${u} told them in the Knows list of the entry for ${u}), report it. A line that only mentions this character as what others talk about is not theirs to hold.
` : ''}
Quote words exactly. One tag per problem:
<problem change="3" kind="lost">the words, then -> what is wrong</problem>${stale ? `
<stale line="19">the words that are no longer true -> what the log shows now, with the date</stale>` : ''}${notebook ? `
<missing>the notebook line, as it reads</missing>` : ''}
kind is one of: lost, unsupported, wrong, twice, passing.
If there are no problems${stale ? ' and no stale lines' : ''}${notebook ? ' and no missing notebook lines' : ''}, reply with exactly: <ok/>`;
}

export function opsCheckUserPrompt({ card, title, ops, log, trackers = '', only = null, notebook = [], related = null, brief = [] }) {
    const ids = only ? only.map(o => `#${o.id}`) : [];
    return [
        `CHARACTER CARD AS IT IS NOW: ${title} (each line starts with its number)\n<card>\n${card}\n</card>`,
        `WHAT HAPPENED (the log the changes were written from, oldest first):\n<log>\n${(log || []).join('\n')}\n</log>`,
        ...(trackers ? [`THE GAME'S TRACKER ROWS ABOUT ${title} FROM THE LATEST TURN:\n<trackers>\n${trackers}\n</trackers>`] : []),
        ...(notebook.length ? [notebookBlock(title, notebook, { must: !only })] : []),
        `PROPOSED CHANGES:\n${ops.map((o) => {
            const r = related && related.get(o.id);
            return r && r.length && o.type !== 'remove' ? `${describeOp(o)}\nAGAINST (read the new line against each):\n${r.map(x => `line ${x.index + 1}: ${x.text.trim()}`).join('\n')}` : describeOp(o);
        }).join('\n\n')}`,
        ...(brief.length ? [`THE CARD'S OTHER CHANGES, IN SHORT (for seeing what else the card gets; not to check):\n${brief.map(briefOp).join('\n')}`] : []),
        only ? `Check only ${ids.length === 1 ? `change ${ids[0]}` : `changes ${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`}; the others are listed so you can see what else the card gets. Report every problem in ${ids.length === 1 ? 'it' : 'them'}, or <ok/>.` : 'Report every problem, or <ok/>.',
    ].join('\n\n');
}

/** @returns {{problems: {id: number|null, kind: string, text: string}[], stale: {line: number, text: string}[]} | null} null when the reply has nothing readable */
export function parseOpsCheck(reply) {
    const text = stripThinking(reply);
    const problems = [];
    const stale = [];
    for (const m of text.matchAll(/<problem\b([^>]*)>([\s\S]*?)<\/problem>/gi)) {
        const a = attrs(m[1]);
        const t = m[2].trim();
        if (!t) continue;
        problems.push({ id: num(a.change ?? a.op ?? a.id), kind: KIND_ALIASES[String(a.kind || '').toLowerCase()] || 'wrong', text: t });
    }
    for (const m of text.matchAll(/<stale\b([^>]*)>([\s\S]*?)<\/stale>/gi)) {
        const line = num(attrs(m[1]).line);
        const t = m[2].trim();
        if (line !== null && t) stale.push({ line, text: t });
    }
    const missing = [...text.matchAll(/<missing\b[^>]*>([\s\S]*?)<\/missing>/gi)].map(m => m[1].trim()).filter(Boolean);
    if (!problems.length && !stale.length && !missing.length && !/<ok\s*\/?>/i.test(text)) return null;
    return { problems, stale, missing };
}

// ---------------------------------------------------------------- whole-card checks (0.12.3)

const TRAIT_KINDS = new Set(['personality', 'intimacy', 'habits', 'ordinary', 'likes', 'coping', 'speech']);
const ONCE_RE = /(?<!\bat )(?<!\bat least )\bonce\b(?!\s+(?:more|again|or twice|and for all|upon|in a while|a|an|the|she|he|they|it|you|we|i|his|her|their|that|this|someone|something)\b)/gi;

/** The day a Knows item is from: its one-day source tag, or else the one day it names (0.13.0). */
export function knowsDay(line, { ranges = false } = {}) {
    const t = tagDay(line);
    if (t !== null) return t;
    // For placing a new item: a source tag with a range ("(him, Days 30-31)") counts from where the range starts.
    // The order check leaves such items alone: an item learned over several days has no one place.
    const tag = ranges ? String(line ?? '').trim().match(/\(([^()]{2,140})\)\s*[.;]?$/) : null;
    const range = tag && tag[1].match(/\bDays\s+(\d+)\s*(?:[-–]|and)\s*\d+/);
    if (range) return Number(range[1]);
    const days = [...new Set([...String(line ?? '').matchAll(/\bDay\s+(\d+)\b/g)].map(m => Number(m[1])))];
    return days.length === 1 && !/\bDays\s+\d/.test(line) ? days[0] : null;
}

const V13_QUOTE_RE = /["“][^"”\n]{12,}["”]/;
const V13_ALWAYS_RE = /\b(?:always|every time|whenever|each time|without fail)\b/i;
const V13_CLEVER_RE = /\b(?:cutting|witty|one-liners?|quips?|zingers?|clever (?:line|remark|comeback|words?)s?)\b|\b(?:line|remark|words?|comeback)s?\s+that\s+lands?\b/i;
const V13_DASH_RE = /\p{L}\s?[—–]\s?\p{L}|\s--\s|\p{L}--\p{L}/u;
const SECTION_TITLE = { limits: 'LIMITS', personality: 'PERSONALITY', intimacy: 'INTIMACY' };

const LINT_STOP = new Set('a an the and or but of to in on at for with from by as is was were be been it its she he her him his they them their this that these those who what when where which not no so if then than into onto out up down over off about'.split(' '));
const LINT_DATE_TOK = /^(?:day|days|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|\d+)$/;

/**
 * The code checks run on every line of a card, not only on the lines a change writes: message counts, running
 * verdicts, words that count from a day, clock times, stand-ins for body parts, two lines of one section or entry
 * (lists aside) that share four words in a row, and dated lists out of order (Shared history by its lead date,
 * Knows by a one-day source tag).
 * @returns {{index: number, kind: string, problem: string, other?: number}[]} sorted by line
 */
export function cardLint(content, { dates = null } = {}) {
    const lines = String(content ?? '').split(/\r?\n/);
    const ranges = sectionRanges(content);
    const labels = lineLabels(content);
    const kindAt = new Array(lines.length).fill('');
    for (const r of ranges) for (let i = r.start; i < r.end; i++) kindAt[i] = r.kind;
    const of = listBlocks(lines);
    const listOf = i => (of[i] >= 0 && of[i] !== i ? fieldLabel(lines[of[i]]) : '');
    const out = [];
    const add = (index, kind, problem, extra = {}) => out.push({ index, kind, problem, ...extra });
    const skip = (l, i) => !l.trim() || !kindAt[i] || kindAt[i] === 'canon' || kindAt[i] === 'preamble' || headingInfo(l) || (kindAt[i] === 'speech' && SAMPLE_LINE_RE.test(l)) || (of[i] === i);
    lines.forEach((l, i) => {
        if (skip(l, i)) return;
        const c = l.match(COUNT_RE);
        if (c) add(i, 'count', `Counts messages: "${c[0]}". Count by occasion and write the days ("texted him on Day 32 and Day 33").`);
        if (listOf(i) !== 'shared history') {
            const v = l.match(VERDICT_RE);
            if (v) add(i, 'verdict', `Running verdict: "${v[0]}". Write what happened, dated, in Shared history.`);
        }
        const rel = relativeTimeWords(l);
        if (rel.length) add(i, 'relative', `Counts from a day: ${rel.join(', ')}. Use the named date instead.`);
        const clock = clockTimes(l);
        if (clock.length) add(i, 'clock', `Clock time: ${clock.join(', ')}. The date is enough.`);
        // Stand-ins where the body is described; elsewhere the same words mean something else ("her womanhood").
        const si = ['body', 'intimacy', 'appearance'].includes(kindAt[i]) ? standInWords(l) : [];
        if (si.length) add(i, 'standin', standInWarning(si));
        // (0.13.0) Now says how things stand, without dates; a trait or habit built from one occasion is history.
        const lab = fieldLabel(l);
        if (lab === 'now' && !listOf(i) && DATE_IN_LINE_RE.test(l)) add(i, 'nowdate', 'Now has a date. Now says how things stand; what happened, and when, goes in Shared history.');
        const behaviour = TRAIT_KINDS.has(kindAt[i]) || (kindAt[i] === 'relationships' && !listOf(i) && ['speech', 'wants', 'now', 'hides'].includes(lab));
        const once = behaviour ? [...l.matchAll(ONCE_RE)].find(m => !/\b(?:said|says|say|asks?|asked)\s+$/i.test(l.slice(0, m.index)) || !/^once\s*[,;.]/i.test(l.slice(m.index))) : null;
        if (once) add(i, 'once', 'Built from one occasion ("once"). A trait or a habit needs the story to show it more than once; one occasion goes in Shared history, dated.');
        // (0.16.0) The template's v13 checks 36, 39 and 40.
        const quotedHere = ['limits', 'personality', 'intimacy'].includes(kindAt[i]) || (kindAt[i] === 'relationships' && !listOf(i) && ['now', 'wants', 'hides', 'speech'].includes(lab));
        if (quotedHere && V13_QUOTE_RE.test(l)) add(i, 'quoted', `Quoted words in ${kindAt[i] === 'relationships' ? `a ${lab.charAt(0).toUpperCase()}${lab.slice(1)} line` : SECTION_TITLE[kindAt[i]]}. Describe what they do and how they say it; quoted lines belong in the sample lines.`);
        if (kindAt[i] === 'habits') {
            const al = l.match(V13_ALWAYS_RE);
            if (al) add(i, 'always', `Written as always ("${al[0]}"). Write it as something done now and then, or it shows in every reply.`);
        }
        if (kindAt[i] !== 'speech') {
            const cl = l.match(V13_CLEVER_RE);
            if (cl) add(i, 'clever', `Says their words are clever or cutting ("${cl[0]}"). Say plainly what they talk about, how much, and how it sounds.`);
        }
    });
    // (0.16.0) v13 check 27: dashes in the voice paragraph, the sample lines and LIMITS (sample lines included).
    lines.forEach((l, i) => {
        if (!l.trim() || headingInfo(l) || !['speech', 'limits'].includes(kindAt[i])) return;
        const d = l.match(V13_DASH_RE);
        if (d) add(i, 'dash', `A dash in their speech ("${d[0].trim()}"). Where they hesitate, trail off, stop or restart, write an ellipsis; keep a dash only where someone or something cuts them off.`);
    });
    // One event once per section: four words in a row shared by two non-list lines of one section or entry.
    // Names don't count as words of substance (two lines about the same person aren't the same line): entry
    // headings, the card's first line, and any word the card writes with a capital inside a sentence.
    const names = new Set();
    lines.forEach((l) => {
        const h = headingInfo(l);
        if (h) for (const w of String(h.core).toLowerCase().match(/\p{L}+/gu) || []) names.add(w);
        for (const m of l.matchAll(/(?<=[\p{Ll},;:] )(\p{Lu}[\p{L}'’-]+)/gu)) names.add(m[1].toLowerCase().replace(/['’]s$/, ''));
    });
    for (const w of String(lines[0] ?? '').toLowerCase().match(/\p{L}+/gu) || []) names.add(w);
    const words = l => (l.toLowerCase().replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) || []).filter(w => !LINT_DATE_TOK.test(w));
    const groups = new Map();
    lines.forEach((l, i) => {
        if (skip(l, i) || listOf(i) || !labels[i]) return;
        if (!groups.has(labels[i])) groups.set(labels[i], []);
        groups.get(labels[i]).push(i);
    });
    for (const [, idx] of groups) {
        const seen = new Map();
        for (const i of idx) {
            const w = words(lines[i]);
            for (let k = 0; k + 4 <= w.length; k++) {
                const sh = w.slice(k, k + 4);
                if (sh.filter(x => !LINT_STOP.has(x) && !names.has(x) && x.length > 2).length < 2) continue;
                const key = sh.join(' ');
                const j = seen.get(key);
                if (j === undefined) {
                    seen.set(key, i);
                } else if (j !== i) {
                    add(i, 'repeat', `Says the same thing as line ${j + 1} ("${key}"). One event goes in one line per section: keep it in the first line, and say the rest of this one without it.`, { other: j });
                    break;
                }
            }
        }
    }
    // Dated lists in date order.
    let run = null;
    lines.forEach((l, i) => {
        const list = listOf(i);
        if (!list) {
            run = null;
            return;
        }
        if (!run || run.head !== of[i]) run = { head: of[i], max: null, at: null };
        const kd = list === 'knows' ? knowsDay(l) : null;
        const key = list === 'knows' ? (kd === null ? null : { day: kd, cal: null, rank: null }) : dateKey(l, dates);
        if (!key || (key.day === null && key.cal === null)) return;
        if (run.max && compareKeys(key, run.max) < 0) {
            const label = x => (x.match(/\bDay\s+\d+\b/) || [''])[0] || 'its date';
            add(i, 'order', `Out of date order: ${list === 'knows' ? `Day ${key.day}` : label(l)} comes after ${list === 'knows' ? `Day ${run.max.day}` : label(lines[run.at])} (line ${run.at + 1}).`, { other: run.at });
        }
        if (!run.max || compareKeys(key, run.max) >= 0) {
            run.max = key;
            run.at = i;
        }
    });
    return out.sort((a, b) => a.index - b.index);
}

/**
 * Whether a quote is in a text, forgiving punctuation, case, an ellipsis or a stutter left out ("I didn't... I
 * didn't have" quoted as "I didn't have"): four in five of its four-word runs are in the text, the first and the
 * last among them. A quote of three words or fewer must be there as it is.
 */
export function quoteInText(quote, text) {
    const norm = t => ` ${String(t ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
    const q = norm(quote).trim().split(' ').filter(Boolean);
    // A text already in this form can be passed as {norm}.
    const hay = text && typeof text === 'object' && typeof text.norm === 'string' ? text.norm : norm(text);
    if (!q.length) return true;
    if (q.length < 4) return hay.includes(` ${q.join(' ')} `);
    const runs = [];
    for (let k = 0; k + 4 <= q.length; k++) runs.push(hay.includes(` ${q.slice(k, k + 4).join(' ')} `));
    return runs[0] && runs[runs.length - 1] && runs.filter(Boolean).length / runs.length >= 0.8;
}

// ---------------------------------------------------------------- sources quoted from the chat (0.13.0)

const KEPT_TEXT = new WeakMap();

/** A message as it was kept: the story prose of its chosen reply (not its other swipes, not its state block). */
export function keptText(m) {
    if (!m || typeof m !== 'object') return '';
    const hit = KEPT_TEXT.get(m);
    if (hit !== undefined && hit.mes === m.mes) return hit.text;
    const text = messageText(m);
    KEPT_TEXT.set(m, { mes: m.mes, text });
    return text;
}

/** The quoted words of a source line, or for a scene line ("[#412] Name: text") its text, cut to whole words. */
function sourceQuotes(line) {
    const qs = quotesIn(line);
    const scene = String(line).match(/^\[#\d+\]\s*[^:\n]{0,80}:\s*(.+)$/);
    if (scene) {
        const body = scene[1].replace(/\s*\[(?:quote not found|no source|no quote)\]\s*$/, '');
        const w = body.split(/\s+/).filter(Boolean);
        if (w.length >= 2) qs.push(w.slice(0, 24).join(' '));
    }
    return qs;
}

/**
 * (0.18.1) Whether a quote is in message n of the chat or one of the two either side of it, as kept: a model often
 * names the message beside the one that holds the words (#246 for a line of #244).
 */
export function quoteNear(quote, chat, n) {
    const msgs = Array.isArray(chat) ? chat : [];
    for (const k of [n, n - 1, n + 1, n - 2, n + 2]) if (k >= 0 && k < msgs.length && quoteInText(quote, keptText(msgs[k]))) return true;
    return false;
}

/**
 * Which lines of a change's source quote the chat: a line counts when one of its quotes (for a scene line, its
 * text) is in a message it names, or one of the two either side of it (0.18.1; until then one either side), as that message was kept.
 * @returns {{quoted: string[], unquoted: string[], summaryOnly: boolean}}
 */
export function chatQuotes(sourceText, chat) {
    const msgs = Array.isArray(chat) ? chat : [];
    const out = { quoted: [], unquoted: [], summaryOnly: false };
    let summary = 0;
    for (const raw of String(sourceText ?? '').split('\n')) {
        const line = raw.trim().replace(/^[-*•]\s*/, '');
        if (!line) continue;
        const nums = [...line.matchAll(/#(\d+)/g)].map(m => Number(m[1]));
        if (!nums.length && /\(summary\)/i.test(line)) summary++;
        const qs = sourceQuotes(line);
        const ok = qs.some(q => nums.some(n => quoteNear(q, msgs, n)));
        (ok ? out.quoted : out.unquoted).push(line);
    }
    out.summaryOnly = !out.quoted.length && summary > 0 && summary === out.unquoted.length;
    return out;
}

/**
 * Whether a quote is in a kept message of the chat. Looks in the messages from `from` on first, then in the whole
 * chat; the answers are kept on `cache` (a per-run object) since the review asks again on every tick.
 */
export function quoteInChat(quote, chat, cache = null, from = 0) {
    const msgs = Array.isArray(chat) ? chat : [];
    const memo = cache ? (cache.quotes ||= new Map()) : null;
    if (memo && memo.has(quote)) return memo.get(quote);
    const norm = t => ` ${String(t ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
    const corpus = (start) => {
        const key = `corpus${start}`;
        if (cache && cache[key] !== undefined) return cache[key];
        const text = norm(msgs.slice(start).map(keptText).join('\n'));
        if (cache) cache[key] = text;
        return text;
    };
    const start = Math.max(0, Math.min(Number(from) || 0, msgs.length));
    const found = quoteInText(quote, { norm: corpus(start) }) || (start > 0 && quoteInText(quote, { norm: corpus(0) }));
    if (memo) memo.set(quote, found);
    return found;
}

/** Words a rewrite may bring without bringing anything new: "texted him on Day 32" for "seven texts" (not "not", "no", "out"). */
const NEUTRAL_WORDS = new Set('a an the and or but of to in on at for with from by as it its she he her him his hers they them their this that then so was were is are be been has had have who which when where while'.split(' '));

const PAST = { was: ['is', 'am'], were: ['are'], had: ['has', 'have'], did: ['does', 'do'], said: ['says', 'say'], kept: ['keeps', 'keep'], took: ['takes', 'take'], gave: ['gives', 'give'], led: ['leads', 'lead'], held: ['holds', 'hold'], bound: ['binds', 'bind'], got: ['gets', 'get'], made: ['makes', 'make'], went: ['goes', 'go'], came: ['comes', 'come'], knew: ['knows', 'know'], thought: ['thinks', 'think'], felt: ['feels', 'feel'], left: ['leaves', 'leave'], told: ['tells', 'tell'], found: ['finds', 'find'], wore: ['wears', 'wear'], ate: ['eats', 'eat'], saw: ['sees', 'see'], sat: ['sits', 'sit'], stood: ['stands', 'stand'], broke: ['breaks', 'break'], began: ['begins', 'begin'], spoke: ['speaks', 'speak'], ran: ['runs', 'run'], brought: ['brings', 'bring'], bought: ['buys', 'buy'], paid: ['pays', 'pay'], would: ['will'], could: ['can'], slept: ['sleeps', 'sleep'], meant: ['means', 'mean'], sent: ['sends', 'send'], spent: ['spends', 'spend'], lived: ['lives', 'live'] };

/**
 * The words of a new text that the old one doesn't have, any length (0.13.0): what a change brings that a cut or a
 * change of tense doesn't ("answers" → "answered", "is" → "was" count as the same word; "only" → "main" doesn't).
 */
export function newWordsIn(oldText, newText) {
    const toks = t => (String(t ?? '').toLowerCase().replace(/['’]s\b/g, '').match(/[\p{L}\p{N}']+/gu) || []).map(w => w.replace(/'/g, ''));
    const old = new Set(toks(oldText));
    const same = (w) => {
        if (old.has(w) || NEUTRAL_WORDS.has(w)) return true;
        if (['s', 'es', 'ed', 'd'].some(x => old.has(w + x))) return true;
        if ((PAST[w] || []).some(x => old.has(x))) return true;
        if (w.length >= 4) for (const v of old) if (v.length >= 3 && v.slice(0, 3) === w.slice(0, 3) && Math.abs(v.length - w.length) <= 3 && (v.startsWith(w.slice(0, -2)) || w.startsWith(v.slice(0, -2)))) return true;
        return false;
    };
    return [...new Set(toks(newText).filter(w => !same(w)))];
}

/** Words of substance a new text has that the old one doesn't (stems that start alike count as the same word). */
export function freshWords(oldText, newText) {
    const was = [...sigWords(String(oldText ?? ''))].map(w => w.slice(0, 4));
    return [...sigWords(String(newText ?? ''))].filter(w => !DATE_WORDS.has(w) && !was.includes(w.slice(0, 4)));
}

/**
 * The lines a change is checked against: the other lines of its section or entry (lists aside), and, for a change
 * in a relationship entry, lines elsewhere that name that person in FEARS, SECRETS, GOALS, CONTRADICTIONS and the
 * Wants, Hides and Now lines of other entries. At most `max`.
 * @returns {{index: number, text: string}[]}
 */
export function relatedLines(content, index, { max = 12 } = {}) {
    const lines = String(content ?? '').split(/\r?\n/);
    const labels = lineLabels(content);
    const kindAt = new Array(lines.length).fill('');
    for (const r of sectionRanges(content)) for (let i = r.start; i < r.end; i++) kindAt[i] = r.kind;
    const of = listBlocks(lines);
    const label = labels[index] || '';
    const person = label.includes(' / ') ? String(label.split(' / ')[1]).split(/[\s(,]+/)[0] : '';
    const personRe = person && person.length > 1 ? new RegExp(`(^|[^\\p{L}])${person.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu') : null;
    const same = [];
    const elsewhere = [];
    lines.forEach((l, i) => {
        if (i === index || !l.trim() || headingInfo(l) || of[i] >= 0 || kindAt[i] === 'canon' || kindAt[i] === 'history') return;
        if (SAMPLE_LINE_RE.test(l) || dateKey(l, null) || /^\s*[-*•]\s*Shared history\b/i.test(l)) return;
        if (labels[i] === label) same.push({ index: i, text: l });
        else if (personRe && personRe.test(l) && (['fears', 'secrets', 'goals', 'contradictions', 'knowledge', 'standing'].includes(kindAt[i]) || (kindAt[i] === 'relationships' && ['wants', 'hides', 'now'].includes(fieldLabel(l))))) elsewhere.push({ index: i, text: l });
    });
    return [...same, ...elsewhere].slice(0, max);
}

// ---------------------------------------------------------------- cuts when a size warning fires (0.12.3)

/**
 * Lines that may be cut when the card is over its size: lines already on the card (not written in this run), not
 * from the original card, not Knows items, headings or sample lines, that are either
 * - a history beat (a Shared history item, or a HISTORY line) that no other line of the card refers to and that no
 *   later log line calls back to (its quoted words, or three words of substance of its event), or
 * - a line nearly all of whose words of substance (four in five, at least four) are in one line of another section or entry.
 * @param {{text: string, origin: object[]}} after from cardAfter
 * @returns {{index: number, orig: number, kind: 'history'|'repeat', kept?: number, text: string}[]} index in `after`
 */
export function sizeCandidates(after, { original = null, logAll = [], ignoreNames = [], dates = null } = {}) {
    const lines = String(after?.text ?? '').split('\n');
    const labels = lineLabels(after?.text ?? '');
    const kindAt = new Array(lines.length).fill('');
    for (const r of sectionRanges(after?.text ?? '')) for (let i = r.start; i < r.end; i++) kindAt[i] = r.kind;
    const of = listBlocks(lines);
    const exclude = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const stems = t => new Set([...sigWords(t, exclude)].map(w => w.slice(0, 5)));
    const listOf = i => (of[i] >= 0 && of[i] !== i ? fieldLabel(lines[of[i]]) : '');
    const st = lines.map(l => stems(l));
    // Names (entry headings, words written with a capital inside a sentence) don't make two lines about the same event.
    const nameStems = new Set();
    for (const l of lines) {
        const h = headingInfo(l);
        if (h) for (const w of String(h.core).toLowerCase().match(/\p{L}+/gu) || []) nameStems.add(w.slice(0, 5));
        for (const m of l.matchAll(/(?<=[\p{Ll},;:] )(\p{Lu}[\p{L}'’-]+)/gu)) nameStems.add(m[1].toLowerCase().replace(/['’]s$/, '').slice(0, 5));
    }
    const out = [];
    lines.forEach((l, i) => {
        const o = after?.origin?.[i];
        if (!o || !('orig' in o)) return; // written in this run
        if (!l.trim() || headingInfo(l) || of[i] === i || kindAt[i] === 'canon' || kindAt[i] === 'preamble') return;
        if (original && original.has(l.trim())) return;
        if (listOf(i) === 'knows') return;
        if (SAMPLE_LINE_RE.test(l)) return;
        const w = st[i];
        if (!w.size) return;
        const isHistory = listOf(i) === 'shared history' || kindAt[i] === 'history';
        // SECRETS and CONTRADICTIONS name a fact from another angle on purpose (who it is hidden from, what it clashes with).
        if (!isHistory && (kindAt[i] === 'secrets' || kindAt[i] === 'contradictions')) return;
        if (isHistory) {
            const day = itemKey(l, dates)?.day ?? null;
            const quotes = quotesIn(l);
            // Another line of the card refers to it when it names its day, quotes its words, or shares two words of
            // substance with it (names don't count), outside the beat's own list.
            const dayRe = day !== null ? new RegExp(`\\bDays?\\s+(?:\\d+\\s*[-–]\\s*)?${day}\\b|\\bDays?\\s+${day}\\b`) : null;
            const wn = new Set([...w].filter(x => !nameStems.has(x)));
            const referred = lines.some((x, k) => {
                if (k === i || !x.trim() || (of[k] >= 0 && of[k] === of[i])) return false;
                if (dayRe && dayRe.test(x)) return true;
                if (quotes.some(q => quoteInText(q, x))) return true;
                return [...wn].filter(s => st[k].has(s)).length >= 2;
            });
            const calledBack = (logAll || []).some((lg) => {
                const d = itemKey(lg, dates)?.day ?? (String(lg).match(/\bDay\s+(\d+)/) ? Number(String(lg).match(/\bDay\s+(\d+)/)[1]) : null);
                if (day !== null && (d === null || d <= day)) return false;
                if (quotes.some(q => quoteInText(q, lg))) return true;
                const lw = stems(lg);
                return [...w].filter(s => lw.has(s)).length >= 2;
            });
            if (!referred && !calledBack) out.push({ index: i, orig: o.orig, kind: 'history', text: l });
            return;
        }
        let best = null;
        lines.forEach((x, k) => {
            if (k === i || !x.trim() || labels[k] === labels[i]) return;
            // Another line that holds nearly all of it (four in five of its words of substance, at least four words).
            const share = [...w].filter(s => st[k].has(s)).length / w.size;
            if (share >= 0.8 && w.size >= 4 && (!best || share > best.share)) best = { k, share };
        });
        if (best) out.push({ index: i, orig: o.orig, kind: 'repeat', kept: best.k, text: l });
    });
    return out;
}

export function cutSystemPrompt(userName) {
    const u = userName || 'the player character';
    return `A character card for a long-running roleplay is over its size. You choose which of the listed lines to cut. The roleplay model reads the whole card on every turn, so a line that says nothing new costs on every reply.

CUT A LINE ONLY WHEN
- it is a history beat that nothing later refers to: code has already checked the card and the later scenes for call-backs, so don't search them; or
- the one line it is listed as much like already holds its fact: quote that line. Compare it with that line only.
Never cut a line that holds something no other line has: a fact, a stance of ${u}'s, a want, a fear, a secret, words someone said that the card keeps nowhere else. When in doubt, keep it.

WHAT TO RETURN
For each line you cut, one block, numbered as in the card:
<cut line="57"><kept>the other line that holds the same fact, quoted</kept></cut>
or, for a history beat nothing later refers to:
<cut line="57"/>
If no listed line should go, return only <none/>.`;
}

export function cutUserPrompt({ card, title, candidates, tokens, limit, entryTokens = 0, entryCap = 0 }) {
    return [
        `CHARACTER CARD AS IT WILL READ: ${title} (each line starts with its number)\n<card>\n${card}\n</card>`,
        `SIZE: about ${tokens.toLocaleString('en-US')} tokens; warning at ${limit.toLocaleString('en-US')}.${entryCap ? ` The entry for the player character: about ${entryTokens.toLocaleString('en-US')} tokens; warning at ${entryCap.toLocaleString('en-US')}.` : ''}`,
        `LINES THAT MAY BE CUT:\n${candidates.map(c => `line ${c.index + 1} (${c.kind === 'history' ? 'a history beat nothing on the card refers to' : `much like line ${c.kept + 1}`}): ${c.text.trim()}`).join('\n')}`,
        'Return only <cut> blocks, or <none/>.',
    ].join('\n\n');
}

/** @returns {{line: number, kept: string}[]} */
export function parseCuts(reply) {
    const out = [];
    for (const m of stripThinking(reply).matchAll(/<cut\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cut>)/gi)) {
        const line = num(attrs(m[1]).line);
        if (line !== null) out.push({ line, kept: ((m[2] && inner(m[2], 'kept')) || '').trim() });
    }
    return out;
}

/**
 * The cuts that hold up: a listed candidate; for a repeat, the quoted line is another line of the card that holds
 * most of the cut line's words of substance; a history beat needs no quote.
 * @returns {{index: number, orig: number, kind: string, kept: string}[]}
 */
export function verifyCuts(cuts, candidates, afterText, ignoreNames = []) {
    const lines = String(afterText ?? '').split('\n');
    const exclude = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const stems = t => new Set([...sigWords(t, exclude)].map(w => w.slice(0, 5)));
    const out = [];
    const seen = new Set();
    for (const c of cuts) {
        const cand = candidates.find(x => x.index === c.line - 1);
        if (!cand || seen.has(cand.index)) continue;
        if (cand.kind === 'repeat') {
            if (!c.kept) continue;
            const k = lines.findIndex((l, n) => n !== cand.index && l.trim() && findLoose(l, c.kept.replace(/^\s*\d{1,4}\s*\|\s?/, '').trim().slice(0, 80)));
            if (k < 0 || seen.has(k)) continue;
            const w = stems(cand.text);
            const kw = stems(lines[k]);
            if (!w.size || [...w].filter(s => kw.has(s)).length / w.size < 0.8) continue;
            out.push({ index: cand.index, orig: cand.orig, kind: 'repeat', kept: lines[k].trim() });
        } else {
            out.push({ index: cand.index, orig: cand.orig, kind: 'history', kept: '' });
        }
        seen.add(cand.index);
    }
    return out;
}

// ---------------------------------------------------------------- warnings for one change

const CLOCK_RE = /~?\s?\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:[AaPp]\.[Mm]\.|[AaPp][Mm]\b))?(?!\d)|\b(?:1[0-2]|0?[1-9])\s*(?:[AaPp]\.[Mm]\.|[AaPp][Mm]\b)/g;

/** Clock times outside quoted speech. */
export function clockTimes(text) {
    const found = new Set();
    for (const line of String(text ?? '').split('\n')) {
        const unquoted = line.replace(/"[^"]*"|“[^”]*”/g, ' ');
        for (const m of unquoted.matchAll(CLOCK_RE)) found.add(m[0].replace(/^~?\s?/, '').trim());
    }
    return [...found];
}

const TERM_STOP = new Set(['the', 'she', 'he', 'they', 'her', 'his', 'hers', 'him', 'it', 'its', 'a', 'an', 'and', 'but', 'since', 'after', 'before', 'when', 'then', 'now', 'wants', 'hides', 'speech', 'knows', 'shared', 'history', 'does', 'not', 'that', 'this', 'there', 'what', 'who', 'with', 'in', 'on', 'at', 'for', 'from', 'of', 'to', 'as', 'by', 'i', 'if', 'or', 'so', 'yes', 'no', 'believes', 'suspects', 'learned', 'told', 'day', 'as it grows', 'underneath', 'holds', 'until', 'only', 'once', 'all', 'both', 'one', 'some', 'each', 'every', 'how', 'why', 'where', 'you', 'we', 'my', 'me', 'our', 'your', 'okay', 'yeah']);

/** Names and numbers an edited line had that its new text no longer has. */
export function droppedTerms(oldLine, newText) {
    const terms = [];
    const seen = new Set();
    for (const m of String(oldLine ?? '').matchAll(/\b\p{Lu}[\p{L}'’-]*|\b\d+(?:[.,:]\d+)?\b/gu)) {
        const t = m[0].replace(/['’]s$/, '');
        if (t.length < 2 && !/\d/.test(t)) continue;
        if (TERM_STOP.has(t.toLowerCase()) || seen.has(t.toLowerCase())) continue;
        seen.add(t.toLowerCase());
        const re = new RegExp(`(^|[^\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu');
        if (!re.test(String(newText ?? ''))) terms.push(t);
    }
    return terms;
}

const words = t => String(t ?? '').split(/\s+/).filter(Boolean).length;

/**
 * What an edit takes out of its line: the removed stretches whose words don't come back anywhere in the new text.
 * @returns {{words: number, phrases: string[]}}
 */
export function cutPhrases(oldLine, newText) {
    const norm = w => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/['’]s$/, '');
    const left = new Map();
    for (const w of String(newText ?? '').split(/\s+/)) {
        const k = norm(w);
        if (k) left.set(k, (left.get(k) || 0) + 1);
    }
    for (const p of wordDiff(oldLine, newText)) {
        if (p.type !== 'same') continue;
        for (const w of p.text.split(/\s+/)) {
            const k = norm(w);
            if (k && left.get(k)) left.set(k, left.get(k) - 1);
        }
    }
    let count = 0;
    const phrases = [];
    for (const p of wordDiff(oldLine, newText)) {
        if (p.type !== 'del') continue;
        const gone = p.text.split(/\s+/).filter((w) => {
            const k = norm(w);
            if (!k) return false;
            if (left.get(k)) {
                left.set(k, left.get(k) - 1);
                return false;
            }
            return true;
        });
        if (gone.length) {
            count += gone.length;
            phrases.push(p.text.trim());
        }
    }
    return { words: count, phrases };
}

/** The sentence of a line that shares the most words with another text, for showing where a repeat is. */
function closestSentence(line, text) {
    const target = sigWords(text);
    let best = '';
    let bestN = -1;
    for (const s of String(line).split(/(?<=[.!?;])\s+/)) {
        const n = overlap(sigWords(s), target);
        if (n > bestN) {
            best = s;
            bestN = n;
        }
    }
    return best.trim();
}

/**
 * New lines of a change that say much the same as another line of the card (after the ticked changes).
 * Similarity the old line already had is not counted: that repeat was there before.
 * @returns {{where: string, excerpt: string}[]}
 */
export function opRepeats(op, cardAfter, ignoreNames = []) {
    if (op.type === 'remove' || op.invalid) return [];
    const exclude = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const lines = String(cardAfter ?? '').split(/\r?\n/);
    const labels = lineLabels(cardAfter);
    const sigs = lines.map(l => sigWords(l, exclude));
    const own = new Set(op.result.map(l => l.trim()));
    const oldSig = op.type === 'edit' ? sigWords(op.oldLine, exclude) : new Set();
    const out = [];
    for (const added of op.result) {
        const a = sigWords(added, exclude);
        if (a.size < 4) continue;
        let best = null;
        lines.forEach((l, i) => {
            if (!l.trim() || own.has(l.trim())) return;
            const b = sigs[i];
            if (b.size < 4) return;
            const shared = overlap(a, b);
            const ratio = shared / Math.min(a.size, b.size);
            if (shared < 4 || ratio < 0.6) return;
            if (oldSig.size && overlap(oldSig, b) / Math.min(oldSig.size, b.size) >= 0.6) return;
            if (!best || ratio > best.ratio) best = { ratio, i };
        });
        if (best) out.push({ where: labels[best.i], excerpt: closestSentence(lines[best.i], added) });
    }
    return out;
}

/** The sentences of a line, without its bullet and field label. */
function sentencesOf(line) {
    return String(line ?? '').replace(/^\s*(?:[-*•]|\d+[.)])?\s*(?:[A-Z][A-Za-z' ]{0,40}?:\s+)?/, '')
        .split(/(?<=[.!?]["”']?)\s+(?=["“(]?\p{Lu})/u).map(x => x.trim()).filter(Boolean);
}

/**
 * Where an edit kept a sentence of the old line and put a new sentence next to it that shares no word of substance
 * with it (a half of an old line stuck onto a new one). A new sentence that starts "With <name>" is the per-person
 * sentence the prompts ask for, so it doesn't count.
 * @returns {[string, string] | null} the two sentences, in their order
 */
export function joinedSentences(oldLine, newText) {
    const norm = x => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const old = new Set(sentencesOf(oldLine).map(norm));
    const now = String(newText ?? '').split('\n').flatMap(sentencesOf);
    for (let k = 0; k + 1 < now.length; k++) {
        const [a, b] = [now[k], now[k + 1]];
        const keptA = old.has(norm(a));
        const keptB = old.has(norm(b));
        if (keptA === keptB) continue;
        const fresh = keptA ? b : a;
        if (/^With\s+\p{Lu}/u.test(fresh)) continue;
        // A kept sentence with words cut from it isn't new (0.13.0): the new one brings words the old line didn't have.
        if (!freshWords(oldLine, fresh).length) continue;
        const x = [...sigWords(a)];
        const y = [...sigWords(b)];
        // Words count as shared when they start the same (paints, painting).
        if (!x.length || !y.length || x.some(w => y.some(v => w.slice(0, 5) === v.slice(0, 5)))) continue;
        return [a, b];
    }
    return null;
}

/**
 * Lines in one section or relationship entry, after the changes, that say much the same (five or more words of
 * substance, 70% of the shorter line's), and field labels that appear twice in one entry ("Knows:" twice). Only
 * pairs where a change wrote at least one of the two lines.
 * @param {{text: string, origin: object[]}} after from cardAfter
 * @returns {{ops: number[], where: string, kind: 'repeat'|'label', label: string, lines: [number, number], excerpt: string}[]}
 */
export function nearRepeats(after, ignoreNames = []) {
    const lines = String(after?.text ?? '').split('\n');
    const labels = lineLabels(after?.text ?? '');
    const exclude = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const sigs = lines.map(l => sigWords(l, exclude));
    const opOf = (n) => {
        const o = after?.origin?.[n];
        return o && 'op' in o ? o.op : null;
    };
    const indent = l => l.match(/^\s*/)[0].length;
    const groups = new Map();
    lines.forEach((l, n) => {
        if (!l.trim() || headingInfo(l) || !labels[n]) return;
        if (!groups.has(labels[n])) groups.set(labels[n], []);
        groups.get(labels[n]).push(n);
    });
    const out = [];
    for (const [where, idx] of groups) {
        if (where.includes(' / ')) {
            const base = Math.min(...idx.map(n => indent(lines[n])));
            const seen = new Map();
            for (const n of idx) {
                const lab = indent(lines[n]) === base ? fieldLabel(lines[n]) : '';
                if (!lab) continue;
                const m = seen.get(lab);
                if (m === undefined) {
                    seen.set(lab, n);
                    continue;
                }
                const ops = [...new Set([opOf(m), opOf(n)].filter(x => x != null))];
                if (ops.length) out.push({ ops, where, kind: 'label', label: lines[n].trim().match(/^(?:[-*•]\s*)?([^:]+):/)?.[1] || lab, lines: [m, n], excerpt: lines[n].trim() });
            }
        }
        for (let a = 0; a < idx.length; a++) {
            for (let b = a + 1; b < idx.length; b++) {
                const [i, j] = [idx[a], idx[b]];
                const ops = [...new Set([opOf(i), opOf(j)].filter(x => x != null))];
                if (!ops.length) continue;
                const shared = overlap(sigs[i], sigs[j]);
                if (shared < 5 || shared / Math.min(sigs[i].size, sigs[j].size) < 0.7) continue;
                out.push({ ops, where, kind: 'repeat', label: '', lines: [i, j], excerpt: closestSentence(lines[opOf(i) != null ? j : i], lines[opOf(i) != null ? i : j]) });
            }
        }
    }
    return out;
}

/** Tier sizes from the card template, in tokens. A lead's warning size is a setting: its template size is a minimum. */
export const TIER_SIZES = Object.freeze({ minor: 700, supporting: 1800 });

const cardTokens = text => Math.round(String(text ?? '').length / 3.8);

/**
 * The card's tier and the size it gets a warning at. The tier is the one its first lines name ("— Lead
 * character"), or else comes from the size of the card before its first update: up to about 900 tokens minor, up
 * to about 2,300 supporting, anything larger lead.
 * @returns {{tier: 'minor'|'supporting'|'lead', limit: number, named: boolean}} limit 0: no warning
 */
export function cardTier(original, lead = 7000) {
    const text = String(original ?? '');
    const named = text.split(/\r?\n/).slice(0, 3).join(' ').match(/\b(minor|supporting|lead)\s+character\b/i);
    const t = cardTokens(text);
    const tier = named ? named[1].toLowerCase() : t <= 900 ? 'minor' : t <= 2300 ? 'supporting' : 'lead';
    return { tier, limit: tier === 'lead' ? Math.max(0, Number(lead) || 0) : TIER_SIZES[tier], named: !!named };
}

/**
 * Size warnings for a card as it will be saved: over its tier's limit, or the entry for the player character over
 * a share of that limit. Warnings only; nothing is cut.
 * @returns {{tokens: number, entryTokens: number, warnings: string[]}}
 */
export function sizeWarnings(text, { tier = 'lead', limit = 0, personaNames = [], share = 30 } = {}) {
    const tokens = cardTokens(text);
    const lines = String(text ?? '').split(/\r?\n/);
    const entry = [...personaEntryLines(text, personaNames)].map(i => lines[i]).join('\n');
    const entryTokens = entry ? cardTokens(entry) : 0;
    const warnings = [];
    if (limit && tokens > limit) warnings.push(`Over the ${tier} card warning of ${limit.toLocaleString('en-US')} tokens (≈${tokens.toLocaleString('en-US')}).`);
    const cap = limit && share ? Math.round(limit * share / 100) : 0;
    const found = !!entry;
    if (cap && personaNames.length && !found) warnings.push(`Couldn't find the entry for ${personaNames[0]} under RELATIONSHIPS, so its size wasn't checked.`);
    if (cap && entryTokens > cap) warnings.push(`The entry for ${personaNames[0] || 'the player character'} is ≈${entryTokens.toLocaleString('en-US')} tokens, over ${share}% of the card's limit (${cap.toLocaleString('en-US')}).`);
    return { tokens, entryTokens, entryFound: found, entryCap: cap, warnings };
}

// ---------------------------------------------------------------- sources and line checks (0.12.0)

/** Changes that must quote what they rest on. */
const NEEDS_SOURCE = new Set(['update', 'sweep', 'portrait', 'stale', 'missing', 'stance', 'before', 'fill']);

/** Removals written from the story: each needs a quoted message, or the line that already says it (0.13.0). */
const STORY_REMOVE = new Set(['update', 'sweep', 'stale', 'before']);

/** A behaviour line: how the character acts or talks, which one scene doesn't make. */
function isBehaviourLine(op) {
    if (['personality', 'intimacy', 'habits', 'ordinary', 'likes'].includes(op.kind)) return true;
    if (op.kind === 'speech') return !SAMPLE_LINE_RE.test(op.result?.[0] || '');
    if (op.kind === 'relationships') return ['speech', 'wants'].includes(fieldLabel(op.result?.[0] || ''));
    return false;
}

const SELF_RE = /\b(?:i|i'm|i’m|i've|i’ve|me|my)\b[\s\S]*\b(?:always|never|every time|whenever|want|wanna|like|love|hate|that's how|that’s how|that's me|that’s me|i don't|i don’t|i do)\b|\b(?:always|never|every time|whenever)\b[\s\S]*\b(?:i|i'm|i’m|me)\b/i;

/** The day numbers a source names: "Day 39" in log lines, or the chat header day of each [#n] it cites. */
function sourceDays(sourceText, chat) {
    const days = new Set();
    for (const m of String(sourceText ?? '').matchAll(/\bDay\s+(\d+)\b/g)) days.add(Number(m[1]));
    if (Array.isArray(chat)) {
        for (const m of String(sourceText ?? '').matchAll(/#(\d+)/g)) {
            const d = storyDateFrom(chat, Number(m[1])).match(/\bDay\s+(\d+)\b/);
            if (d) days.add(Number(d[1]));
        }
    }
    return days;
}

function messageText(m) {
    return tagless(storyProse(m?.mes ?? ''));
}

/**
 * What the code can check about a change's <source>: whether it has one, whether it is in the log (or, for the
 * rewrite from the scenes, in the chat), and whose words its quotes are.
 * @param {{log?: string[], extra?: string[], chat?: object[]}} src
 */
export function sourceCheck(op, src = {}) {
    const text = String(op.sourceText ?? '').trim();
    const out = { has: !!text, missing: [], marked: [], userQuote: false, ownQuote: false, days: new Set() };
    if (!text) return out;
    const chat = Array.isArray(src.chat) ? src.chat : [];
    const userText = chat.filter(m => m?.is_user).map(messageText).join('\n');
    const otherText = chat.filter(m => m && !m.is_user).map(messageText).join('\n');
    const corpus = [...(src.log || []), ...(src.extra || [])].join('\n');
    const bodies = [...(src.log || []), ...(src.extra || [])].map(sourceBody);
    const fromScenes = op.source === 'portrait';
    for (const raw of text.split('\n')) {
        const line = raw.trim().replace(/^[-*•]\s*/, '');
        if (!line) continue;
        if (LOG_MARK_RE.test(line)) out.marked.push(line);
        // (0.16.1) A sample line the fill step copied from the story names its message (#2210): its quoted words are
        // looked for in that message (or the one beside it), not in the log. They are the character's own words.
        const own = op.source === 'fill' && line.match(/^#(\d+)\s+([\s\S]*)$/);
        if (own) {
            const n = Number(own[1]);
            const near = [n, n - 1, n + 1].filter(k => k >= 0 && k < chat.length).map(k => keptText(chat[k])).join('\n');
            const qs = quotesIn(own[2]);
            const ok = qs.length > 0 && qs.every(q => quoteInText(q, near) || findLoose(near, q));
            if (ok) out.ownQuote = true;
            else out.missing.push(line);
            continue;
        }
        if (fromScenes) {
            const body = line.replace(/^\[#\d+\]\s*[^:\n]{0,80}:\s*/, '');
            const qs = quotesIn(body);
            const ok = qs.length ? qs.every(q => findLoose(userText, q) || findLoose(otherText, q)) : !!findLoose(`${userText}\n${otherText}`, body.slice(0, 80));
            if (!ok) out.missing.push(line);
        } else {
            if (quotedSourceLine(line, chat, corpus)) continue;
            // Copied word for word: the line's text (without its date label and message numbers) is in a log line,
            // or nine in ten of its words are in one.
            const body = sourceBody(line);
            const sw = wordsOf(body);
            const ok = !body || findLoose(corpus, body) || bodies.some((b) => {
                const lw = new Set(wordsOf(b));
                return sw.length > 0 && sw.filter(w => lw.has(w)).length / sw.length >= 0.9;
            });
            if (!ok) out.missing.push(line);
        }
    }
    for (const q of quotesIn(text)) {
        if (findLoose(userText, q)) out.userQuote = true;
        else if (SELF_RE.test(q) && (!chat.length || findLoose(otherText, q))) out.ownQuote = true;
    }
    out.days = sourceDays(text, chat);
    return out;
}

/**
 * (0.18.1) A source line that points at what it rests on by quoting it, whatever it calls it ("#230 (shared
 * context): Leon: "…"", "GM's notebook 19: "…"", "Scene #232: Sable: "…""): it holds when one of its quotes of three
 * words or more is in a message it names (or two either side), or is in the log, the notebook or the tracker rows.
 */
export function quotedSourceLine(line, chat, corpus) {
    const qs = quotesIn(line).filter(q => q.split(/\s+/).filter(Boolean).length >= 3);
    if (!qs.length) return false;
    const nums = [...String(line).matchAll(/#(\d+)/g)].map(m => Number(m[1]));
    if (nums.length && Array.isArray(chat) && chat.length && qs.some(q => nums.some(n => quoteNear(q, chat, n)))) return true;
    return !!corpus && qs.some(q => q.split(/\s+/).length >= 4 && (quoteInText(q, corpus) || findLoose(corpus, q)));
}

/** A log line's text without its bullet, date label, message numbers and marks. */
function sourceBody(line) {
    return String(line ?? '').trim().replace(/^[-*•]\s*/, '')
        .replace(new RegExp(`^(?:Day\\s+\\d+[^:\\n]{0,60}|undated|(?:${WEEKDAYS})[^:\\n]{0,40}):\\s*`, 'i'), '')
        .replace(/\s*\[(?:quote not found|no source|no quote)\]/g, '')
        .replace(/\s*\(\s*(?:#\d+|summary)[^()]*\)\s*\.?\s*$/i, '')
        .trim();
}

function wordsOf(text) {
    return (normChars(String(text ?? '')).text.match(/[\p{L}\p{N}']{3,}/gu) || []).filter(w => !DATE_WORDS.has(w));
}

const NUM_WORDS = 'two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|noon|midnight';
const NUM_RE = new RegExp(`\\b(?:\\d[\\d,.]*\\d|\\d|${NUM_WORDS})\\b`, 'gi');

/**
 * (0.18.1) The years a story runs through: from the first to the last year its dates name (the log's day labels, the
 * story days, the story date). Four-digit numbers next to a month or a day label only, so a sum of money isn't one.
 */
export function storyYears(...texts) {
    const ys = [];
    const re = new RegExp(`\\b(?:${MONTHS})\\s+(\\d{4})\\b|\\bDay\\s+\\d+[^\\n:]{0,40}?\\b(\\d{4})\\b`, 'g');
    for (const t of texts.flat()) for (const m of String(t ?? '').matchAll(re)) ys.push(Number(m[1] || m[2]));
    const out = new Set();
    if (!ys.length) return out;
    const lo = Math.min(...ys);
    const hi = Math.max(...ys);
    if (hi - lo <= 50) for (let y = lo; y <= hi; y++) out.add(String(y));
    return out;
}

/** Whether a number is a year the story runs through. */
function storyYear(n, years) {
    return /^\d{4}$/.test(String(n)) && !!years && typeof years.has === 'function' && years.has(String(n));
}

/** Numbers, counts and times in a line, without the ones inside its date labels. */
export function numbersIn(text) {
    const t = String(text ?? '')
        .replace(/^\s*(?:[-*•]\s*)?\d{1,2}[.)]\s/gm, ' ') // (0.17.1) a numbered list item's own number
        .replace(new RegExp(`\\bDay\\s+\\d+(?:\\s*[-–—]\\s*(?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS})(?:\\s+\\d{3,4})?)?`, 'g'), ' ') // (0.17.4) with a year
        .replace(new RegExp(`\\b(?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS})(?:\\s+\\d{4})?`, 'g'), ' ')
        .replace(new RegExp(`\\b\\d{1,2}\\s+(?:${MONTHS})(?:\\s+\\d{4})?`, 'g'), ' ')
        .replace(/\btwo of\b/gi, ' ');
    return [...new Set((t.match(NUM_RE) || []).map(x => x.toLowerCase()))];
}

const SPEECH_RE = /\b(?:said|says|told|tells|asked|asks|answered|answers|admitted|admits|promised|promises|explained|explains|gave (?:her|him|them) (?:why|the reason)|swore)\b/i;
const COUNT_RE = new RegExp(`\\b(?:\\d+|${NUM_WORDS}|several|a dozen|dozens of|a string of)\\s+(?:more\\s+)?(?:texts?|messages?|calls?|voicemails?|dms?|bubbles?)\\b`, 'gi');
const VERDICT_RE = /\b(?:kept|keeps|keep)\s+(?:on\s+)?(?:writing|texting|calling|messaging|reaching out|chasing|coming back|showing up|asking|knocking)\b|\bhas(?:n't| not) stopped\b|\bnever stopped\b|\bwon't stop\b|\bwill not stop\b/gi;
const DATE_IN_LINE_RE = new RegExp(`\\bDay\\s+\\d+\\b|\\b(?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS})\\b|\\b\\d{1,2}\\s+(?:${MONTHS})\\b|\\b(?:${MONTHS})\\s+\\d{1,2}\\b`);
const EVENT_SENTENCE_RE = /^(?:she|he|they|it|\p{Lu}\p{Ll}+)\s+(?:has\s+|had\s+|have\s+)?(?:\p{L}{2,}ed|said|told|went|came|left|took|gave|kept|wrote|sent|saw|met|got|made|found|brought|bought|lost|won|chose|spent|stood)\b/iu;

/**
 * Lines that retell an event a Shared history line of this update records: they name its date, or share three or
 * more words of substance with it. When one event is retold in more than two places, each retelling gets a problem.
 * @returns {Map<number, string>} op id -> the problem
 */
export function retellings(ops, ignoreNames = []) {
    const exclude = new Set([...DATE_WORDS, ...ignoreNames.flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const stems = t => new Set([...sigWords(t, exclude)].map(w => w.slice(0, 5)));
    const live = (ops || []).filter(o => !o.invalid && !o.dropped && o.type !== 'remove' && Array.isArray(o.result) && o.result.length);
    const place = (o) => {
        const parts = String(o.label || '').split(' / ');
        const lab = fieldLabel(o.result.find(l => l.trim()) || '');
        return parts.length > 1 ? `${parts[1]}${lab ? ` ${lab.charAt(0).toUpperCase()}${lab.slice(1)}` : ''}` : (parts[0] || 'the card');
    };
    const out = new Map();
    for (const ev of live.filter(o => o.list === 'shared history')) {
        for (const line of ev.result) {
            if (!line.trim() || /:\s*$/.test(line)) continue;
            const day = line.match(/\bDay\s+(\d+)\b/)?.[1] || null;
            const words = stems(line);
            const dayRe = day ? new RegExp(`\\bDay\\s+${day}\\b`) : null;
            const hits = live.filter((o) => {
                if (o === ev || o.list === 'shared history' || o.source === 'coherence' || o.source === 'dates') return false;
                const text = o.result.join(' ');
                const old = o.type === 'edit' ? String(o.oldLine ?? '') : '';
                if (dayRe && dayRe.test(text) && !dayRe.test(old)) return true;
                const w = stems(text);
                const was = stems(old);
                const shared = [...words].filter(x => w.has(x)).length;
                const before = [...words].filter(x => was.has(x)).length;
                return shared >= 3 && shared > before;
            });
            const places = [...new Set(hits.map(place))];
            if (places.length <= 2) continue;
            for (const o of hits) {
                if (out.has(o.id)) continue;
                const others = places.filter(p => p !== place(o));
                out.set(o.id, `Retells the ${day ? `Day ${day}` : 'newest'} event, also in ${others.join(', ')}. Say it once in Shared history, and in at most one behaviour line.`);
            }
        }
    }
    // One event once per section: two changed lines of one section or entry (not its lists) with the same new day.
    const seen = new Map(); // `${label}|${day}` -> op
    const byLine = live.filter(o => o.list !== 'shared history' && o.list !== 'knows' && o.source !== 'dates' && Number.isInteger(o.index))
        .sort((a, b) => a.index - b.index || a.id - b.id);
    for (const o of byLine) {
        const text = o.result.join(' ');
        const old = o.type === 'edit' ? String(o.oldLine ?? '') : '';
        const days = [...new Set([...text.matchAll(/\bDay\s+(\d+)\b/g)].map(m => m[1]))].filter(d => !new RegExp(`\\bDay\\s+${d}\\b`).test(old));
        for (const d of days) {
            const k = `${o.label}|${d}`;
            if (!seen.has(k)) {
                seen.set(k, o);
                continue;
            }
            if (!out.has(o.id)) out.set(o.id, `Says the Day ${d} event twice in ${String(o.label || 'this section')}; once is enough.`);
        }
    }
    return out;
}

/**
 * Shared history lines in the entry for the player character that share no word of substance with any other line of
 * the card: candidates to remove when the entry is over its size.
 * @returns {number[]} line indices
 */
export function unreferencedHistory(content, personaNames = [], ignoreNames = []) {
    const lines = String(content ?? '').split(/\r?\n/);
    const entry = personaEntryLines(content, personaNames);
    const of = listBlocks(lines);
    const exclude = new Set([...DATE_WORDS, ...[...personaNames, ...ignoreNames].flatMap(n => String(n).toLowerCase().split(/\s+/))]);
    const stems = t => new Set([...sigWords(t, exclude)].map(w => w.slice(0, 5)));
    const isHist = i => of[i] >= 0 && of[i] !== i && fieldLabel(lines[of[i]]) === 'shared history';
    const others = lines.map((l, i) => (l.trim() && !isHist(i) ? stems(l) : null)).filter(Boolean);
    const out = [];
    for (const i of entry) {
        if (!isHist(i)) continue;
        const w = stems(lines[i]);
        if (!w.size) continue;
        if (!others.some(o => [...w].some(x => o.has(x)))) out.push(i);
    }
    return out;
}

/**
 * Warnings for one change, and whether it should come unticked.
 * @param {object} op a resolved op
 * @param {{personaNames?: string[], dates?: Map, original?: Set<string>}} opts original: the trimmed lines of the
 *   card before its first update in this chat (without the entry for the player character, which is written in play)
 * @returns {{warnings: string[], untick: boolean}}
 */
export function opWarnings(op, { personaNames = [], dates = null, original = null, src = null, retold = null } = {}) {
    const warnings = [];
    const problems = []; // rule breaks: sent to the fix step, and unticked if they are still there
    let untick = false;
    const problem = (t) => {
        warnings.push(t);
        problems.push(t);
    };
    if (op.invalid) return { warnings: [op.invalid], problems: [], untick: true };
    // The gate's own changes (0.13.0) move or remove a line of the card word for word; there is nothing in them to check.
    if (op.source === 'gate') return { warnings, problems, untick };
    if (op.moved) warnings.push(`The model said line ${op.moved.from}; it fits line ${op.moved.to}, so it was moved there.`);
    if (op.reordered) warnings.push(`Put in date order: after line ${op.reordered.to} (the model said after line ${op.reordered.from}).`);
    if (op.source === 'dates') {
        if (op.dateFix === 'mismatch') {
            warnings.push('Check which is right, the day number or the date; this takes the date.');
            untick = true;
        }
        return { warnings, problems, untick };
    }
    // The rewrite of how they are with the player character and the final read touch these lines by design.
    const byDesign = op.source === 'portrait' || op.source === 'coherence' || op.source === 'size' || op.source === 'fill';
    // (0.13.0) A change that only cuts words or puts them in the past tense (or removes the line) adds nothing to
    // check by hand: outside the ticked sections, or in PERSONALITY, it comes ticked. Its checks still apply.
    const cutsOnly = op.type === 'remove' || (op.type === 'edit' && Array.isArray(op.result) && !newWordsIn(op.oldLine, op.result.join('\n')).length);
    if (op.outside) {
        warnings.push(cutsOnly
            ? `${String(op.label || 'This section').split(' / ')[0]} isn't one of the sections you ticked; this only cuts or puts words in the past tense, so it comes ticked.`
            : `${String(op.label || 'This section').split(' / ')[0]} isn't one of the sections you ticked: check before accepting.`);
        if (!byDesign && !cutsOnly) untick = true;
    }
    if (op.kind === 'personality' && op.type !== 'remove') {
        warnings.push(byDesign ? 'Personality line: check the change before accepting.' : cutsOnly ? 'Personality line: only cuts or puts words in the past tense.' : 'Personality change: check the reason before accepting.');
        if (!byDesign && !cutsOnly) untick = true;
    }
    if (op.source === 'history') {
        warnings.push('Suggested because the entry is over its size: nothing else on the card refers to this history line.');
        return { warnings, problems, untick: true };
    }
    if (op.type === 'remove') {
        // (0.13.0) A line comes off for what the story shows: its source quotes the message that shows it is no
        // longer true, or names the line that already says it.
        if (src && (src.chat || []).length && STORY_REMOVE.has(op.source)) {
            const cq = chatQuotes(op.sourceText, src.chat);
            const ref = `${op.sourceText || ''} ${op.reason || ''}`.match(/\bline\s+(\d+)\b/i);
            const other = ref && Array.isArray(src.lines) ? src.lines[Number(ref[1]) - 1] : null;
            const w = sigWords(op.oldLine);
            const holds = other && Number(ref[1]) - 1 !== op.index && w.size && overlap(w, sigWords(other)) / w.size >= 0.5;
            if (!cq.quoted.length && !holds) problem('Removes a line without a source: quote the message that shows it is no longer true (its log line, with the message number and quote), or name the line that already says it.');
        }
        return { warnings, problems, untick: untick || problems.length > 0 };
    }
    const newText = op.result.join('\n');
    const oldText = op.type === 'edit' ? op.oldLine : '';
    if (op.bulletFit) warnings.push('Put back the "- " the lines around it have.');
    // What the change rests on (0.12.0): checked only where the change was written from the story. Text the user
    // typed in the review is theirs: only the rules below apply to it (0.13.0).
    if (op.userEdited) src = null;
    // (0.15.14) A rewrite that only keeps or cuts words of the old line, or puts them in the past tense, brings
    // nothing new to back.
    const onlyKept = op.source === 'portrait' && op.type === 'edit' && !!oldText && newWordsIn(oldText, newText).length === 0;
    // (0.16.0) A line the fill step made up has no source by design; every other check still runs on it.
    if (src && NEEDS_SOURCE.has(op.source) && !onlyKept && !op.madeUp) {
        const sc = sourceCheck(op, src);
        const where = op.source === 'portrait' ? 'the scenes' : 'the log';
        if (!sc.has) problem(`No source quoted. Copy the ${op.source === 'portrait' ? 'scene' : 'log'} lines this change rests on into <source>, or drop the change.`);
        else {
            for (const m of sc.missing.slice(0, 2)) problem(`Source not in ${where}: "${m.slice(0, 120)}${m.length > 120 ? '…' : ''}"`);
            if (sc.marked.length) problem(`Its source is a log line marked ${sc.marked[0].includes('no source') ? '[no source]' : '[quote not found]'}, which can't back a change.`);
            const fromHim = op.kind === 'relationships' && op.result.some((l) => {
                const t = sourceTag(l);
                return t && t.who && (/^(?:him|he|his)\b/i.test(t.text) || mentionsAny(t.text.split(/\s*,\s*/)[0], personaNames));
            });
            // (0.17.4) A line of the game's notebook is its own record of what was heard or told: it backs a change
            // without a message quote.
            // (0.18.1) Or quotes one, four words or more, whatever it calls it ("GM's notebook 19: "…"").
            const nbText = (src.notebook || []).join('\n');
            const fromNotebook = (src.notebook || []).some(n => String(op.sourceText || '').includes(n.trim()))
                || (!!nbText && quotesIn(op.sourceText).some(q => q.split(/\s+/).length >= 4 && quoteInText(q, nbText)));
            if (fromHim && !sc.userQuote && !fromNotebook) problem('A Knows line from his words needs his words quoted in the source, as he said them, and must say what they say.');
            // (0.17.1) Not on a new card, whose story often has one day with them, nor for the fill step, which
            // writes where the story is silent.
            if (isBehaviourLine(op) && !src.newCard && op.source !== 'fill') {
                const added = freshWords(oldText, newText).length; // a tense change adds no behaviour (0.13.0)
                if (added >= 3 && sc.days.size < 2 && !sc.ownQuote) {
                    const day = sc.days.size ? `Day ${[...sc.days][0]}` : 'one day';
                    problem(`From ${day === 'one day' ? 'one day' : `one day only (${day})`}. A behaviour line needs a second day in its source, or the character's own words saying it's theirs.`);
                }
            }
            // (0.13.0) What a change adds rests on the chat itself: a source line whose quoted words are in the
            // message it names.
            if ((src.chat || []).length && !fromNotebook && (op.type === 'add' || newWordsIn(oldText, newText).length)) {
                const cq = chatQuotes(op.sourceText, src.chat);
                if (!cq.quoted.length) {
                    problem(cq.summaryOnly
                        ? 'Its source is a summary line, which no message backs. Give a log line with a message number and that message\'s words in quotes, or drop the change.'
                        : 'No line of its source quotes a message: give the log line with its message number and the words from that message in quotes ("(#412: "…")"), as the message has them, or drop the change.');
                }
            }
            const have = `${op.sourceText}\n${oldText}`.toLowerCase();
            // (0.18.1) A year the story's days run through ("January 1148" for a winter from December 1147 to March
            // 1148) is the calendar, not a detail of the source.
            const extraNums = numbersIn(newText).filter(n => !new RegExp(`\\b${n.replace(/[.,]/g, '[.,]?')}\\b`, 'i').test(have) && !storyYear(n, src.years));
            if (extraNums.length) problem(`${extraNums.slice(0, 3).map(n => `"${n}"`).join(', ')} ${extraNums.length === 1 ? "isn't" : "aren't"} in its source.`);
        }
    }
    // A change no step asked to quote (a line rewritten to the rules, the final read) needs a quoted message only
    // when it adds words the line didn't have (0.13.0).
    if (src && (src.chat || []).length && !NEEDS_SOURCE.has(op.source) && !['dates', 'size', 'history'].includes(op.source) && op.kind !== 'canon') {
        const fresh = op.type === 'add' ? [...sigWords(newText)] : newWordsIn(oldText, newText);
        if (fresh.length && !chatQuotes(op.sourceText, src.chat).quoted.length) {
            problem(`Adds words the line didn't have (${fresh.slice(0, 4).join(', ')}) with no message quoted for them. Keep to the line's own words, or give the log line with its message number and quote.`);
        }
    }
    // What someone said is quoted (0.12.3), and a quote must be in the story: every change, whatever wrote it, except
    // a line made up where the story is silent (0.16.0): its new sample lines are made up by design.
    if (op.source !== 'dates' && !op.madeUp) {
        const newOnly = op.result.filter(l => !String(oldText).includes(l.trim())).join('\n');
        if ((op.list === 'shared history' || op.kind === 'history') && !SPEECH_RE.test(oldText) && newOnly.split('\n').some(l => SPEECH_RE.test(l) && !quotesIn(l).length && !/["“”]/.test(l))) {
            problem('Records what was said without their words. Quote their key words exactly, from the log.');
        }
        // (0.13.0) In a message as it was kept: not the log, not another swipe.
        const oldQuotes = quotesIn(oldText);
        for (const q of quotesIn(newOnly)) {
            if (oldQuotes.some(o => quoteInText(q, o))) continue;
            if (src && (src.chat || []).length && !quoteInChat(q, src.chat, src, src.from || 0)) {
                problem(`Quote not in the chat: "${q.slice(0, 120)}". Quote the words as the message has them, or leave the quote out.`);
                break;
            }
        }
    }
    // (0.14.0) What someone said goes in their words: Shared history gives no "saying … that …" in other words.
    if ((op.list === 'shared history' || op.kind === 'history') && op.source !== 'dates') {
        const newLines = op.result.filter(l => !String(oldText).includes(l.trim()));
        const said = newLines.find(l => reportedSpeech(l));
        if (said) problem(`Gives what was said in other words: "${reportedSpeech(said).slice(0, 120)}". Their words go in quotes, as the message has them.`);
    }
    // (0.14.0) A Knows item from his words holds his words, quoted, and the date: no reading of ours mixed in,
    // and one of his lines per item.
    if (op.list === 'knows' && op.source !== 'dates') {
        for (const l of op.result) {
            if (!l.trim() || /:\s*$/.test(l) || String(oldText).includes(l.trim())) continue;
            const spans = l.match(/["“][^"“”\n]+["”]/g) || [];
            if (!spans.length) continue;
            const tag = sourceTag(l);
            if (tag && !/^(?:him|he)\b/i.test(String(tag.who || tag.text || '')) && !/\(him\b/i.test(l)) continue;
            const outside = l.replace(/["“][^"“”\n]+["”]/g, ' ').replace(/\([^()]*\)\s*\.?\s*$/, ' ').replace(/^\s*[-*•]\s*/, '');
            const extra = words(outside.replace(/[^\p{L}\p{N}\s']/gu, ' '));
            if (spans.length > 1) problem('Holds more than one of his lines. Each line he said goes in its own Knows item: his words, quoted, and the date.');
            else if (extra > 2) problem(`Mixes our reading into his words: "${outside.trim().slice(0, 100)}". A Knows item from his words holds only his words, quoted, and the date.`);
        }
    }
    // (0.14.0) A rule fix changes only the words that break the rule; every other word of the line stays.
    if (op.type === 'edit' && Array.isArray(op.lintKinds) && op.lintKinds.length && !op.userEdited) {
        const kept = unflaggedParts(oldText, op.lintKinds, op.lintKey || '');
        const nn = normWords(newText);
        const gone = kept.filter(part => !nn.includes(normWords(part)));
        if (gone.length) problem(`Changes words that don't break the rule: "${gone[0].slice(0, 120)}". A rule fix changes only the words that break it; every other word stays.`);
    }
    if (op.source !== 'dates') {
        if (fieldLabel(op.result[0] || '') === 'now' && op.list !== 'knows') {
            const chained = (newText.match(/\bsince\b|\bDay \d+\b/g) || []).length >= 3; // the chain-of-dates problem below says it
            if (!chained && DATE_IN_LINE_RE.test(newText) && !DATE_IN_LINE_RE.test(oldText)) problem('Now has a date. Now says how things stand; what happened, and when, goes in Shared history.');
            const events = sentencesOf(newText).filter(x => EVENT_SENTENCE_RE.test(x)).length;
            const was = sentencesOf(oldText).filter(x => EVENT_SENTENCE_RE.test(x)).length;
            if (events >= 2 && events > was) problem('Now reads as a chain of events. Say how things stand now; what happened goes in Shared history, dated.');
        }
        if (op.list !== 'shared history') {
            const oldV = new Set((oldText.match(VERDICT_RE) || []).map(x => x.toLowerCase()));
            const v = (newText.match(VERDICT_RE) || []).filter(x => !oldV.has(x.toLowerCase()));
            if (v.length) problem(`Running verdict: "${v[0]}". Write what happened, dated, in Shared history.`);
        }
        const oldC = new Set((oldText.match(COUNT_RE) || []).map(x => x.toLowerCase()));
        const cnt = (newText.match(COUNT_RE) || []).filter(x => !oldC.has(x.toLowerCase()));
        if (cnt.length) problem(`Counts messages: "${cnt[0]}". Count by occasion and write the days ("texted him on Day 32 and Day 33").`);
        if (retold && retold.has(op.id)) problem(retold.get(op.id));
    }
    const who = (op.kind === 'history' || op.kind === 'knowledge') && !mentionsAny(oldText, personaNames) ? personaNames.find(n => mentionsAny(newText, [n])) : null;
    if (who) problem(`Mentions ${who} in ${op.kind === 'history' ? 'HISTORY' : 'KNOWLEDGE'}; anything involving ${who} belongs in their entry under RELATIONSHIPS.`);
    const oldClock = new Set(clockTimes(oldText));
    const clock = clockTimes(newText).filter(t => !oldClock.has(t));
    if (clock.length) problem(`Clock time: ${clock.join(', ')}. The date is enough.`);
    const oldRel = new Set(relativeTimeWords(oldText));
    const rel = relativeTimeWords(newText).filter(t => !oldRel.has(t));
    if (rel.length) problem(`Counts from a day: ${rel.join(', ')}. Use the named date instead.`);
    const check = newText.match(/\[check:([^\]]*)\]/i);
    if (check && !/\[check:/i.test(oldText)) problem(`Unsure who did it, check before saving: "${check[1].trim()}"`);
    const oldBad = new Set(checkDayLabels(oldText, dates).mismatches.map(m => m.found));
    for (const mm of checkDayLabels(newText, dates).mismatches) {
        if (!oldBad.has(mm.found)) problem(`"${mm.found}" doesn't match the chat headers, which have "${mm.want}".`);
    }
    if (op.tagNote) warnings.push(op.tagNote);
    if (op.type === 'edit') {
        const cut = cutPhrases(oldText, newText);
        const gone = droppedTerms(oldText, newText);
        const shownCut = () => cut.phrases.map(x => `"${x.length > 120 ? `${x.slice(0, 120)}…` : x}"`).slice(0, 3).join(', ') + (cut.phrases.length > 3 ? ' …' : '');
        if (original && original.has(String(oldText).trim()) && cut.words >= 3) {
            // (0.18.1) A change that only cuts a clause, with a source in the story, goes to the review unticked: the
            // player decides whether the story shows it is no longer true. Anything it adds still counts as a rewrite.
            const onlyCuts = newWordsIn(oldText, newText).length === 0 && newText.trim().length > 0;
            const sc = onlyCuts && src && STORY_REMOVE.has(op.source) ? sourceCheck(op, src) : null;
            if (sc && sc.has && !sc.missing.length && !sc.marked.length) {
                warnings.push(`Cuts the author's words: ${shownCut()}. Tick it only if the story shows they are no longer true.`);
                untick = true;
            } else problem(`Cuts words from the original card: ${shownCut()}. Keep the author's words unless the log shows they are no longer true.`);
        } else if (cut.words >= 4) {
            warnings.push(`Cuts from the line: ${shownCut()}`);
        } else if (gone.length) warnings.push(`No longer says: ${gone.slice(0, 8).join(', ')}${gone.length > 8 ? '…' : ''}`);
        const joined = joinedSentences(oldText, newText);
        if (joined) problem(`Joins a sentence onto one it has nothing to do with: "${joined[0].slice(0, 100)}" + "${joined[1].slice(0, 100)}". Each thing goes in its own place.`);
    }
    const chain = t => (String(t).match(/\bsince\b|\bDay \d+\b/g) || []).length;
    if (['now', 'wants'].includes(fieldLabel(op.result[0] || '')) && chain(newText) >= 3 && chain(newText) > chain(oldText)) {
        problem('Reads as a chain of dates. Now and Wants say how things stand today; the dated story goes in Shared history.');
    }
    const nw = words(newText);
    const ow = words(oldText);
    // (0.13.0) Line by line, and quoted words don't count up to a point: a Knows item is often his words, whole.
    if (op.type === 'add') {
        for (const l of op.result) {
            if (!l.trim() || headingInfo(l)) continue;
            const own = words(l.replace(/["“][^"“”\n]*["”]/g, ' '));
            const all = words(l);
            if (own > 50 || all > 100) {
                problem(`The new line is ${all} words long${all > own ? ` (${own} outside quotes)` : ''}.`);
                break;
            }
        }
    }
    if (op.source === 'portrait') {
        if (nw > 150) problem(`The line is ${nw} words long; two to five sentences is enough.`);
    } else if (op.type === 'edit' && ((nw > 70 && ow <= 70) || nw - ow > 40)) problem(`The line grows from ${ow} to ${nw} words.`);
    return { warnings, problems, untick: untick || problems.length > 0 };
}

const SPEECH_VERBS = 'said|saying|says|told \\w+|telling \\w+|tells \\w+|answered|answering|answers|explained|explaining|explains|admitted|admitting|admits|replied|replying|replies|insisted|insisting|claimed|claiming';
const REPORTED_RE = new RegExp(`\\b(?:${SPEECH_VERBS})\\b[^.;]*?\\b(?:and )?that (?!day\\b|night\\b|morning\\b|evening\\b|afternoon\\b|week\\b|time\\b|one\\b|(?:${WEEKDAYS})\\b)(?:a|an|the|she|he|they|it|I|you|we|his|her|their|no|nothing|every|[A-Z][a-z]+)\\b[^.;]*|\\bgave (?:him|her|them) (?:why|the reason)\\b[:,]?\\s+(?!Q\\b)[^.;]*`);

/** The part of a line that gives someone's words in other words ("saying … that a no would…"), quotes aside; or null. */
export function reportedSpeech(line) {
    const t = String(line ?? '').replace(/["“][^"“”\n]*["”]/g, 'Q');
    const m = t.match(REPORTED_RE);
    return m ? m[0].trim() : null;
}

function normWords(t) {
    return ` ${String(t ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

/** A line's parts between commas, semicolons, colons and full stops, with the separator each ends in. */
function lineParts(line) {
    const out = [];
    const re = /[^,;:.]+(?:[,;:]|\.(?=\s|$)|$)/g;
    let m;
    const body = String(line ?? '');
    while ((m = re.exec(body)) !== null) {
        if (!m[0]) {
            re.lastIndex++;
            continue;
        }
        out.push(m[0]);
    }
    return out;
}

const DATE_PHRASE_RE = new RegExp(`(?:,?\\s*\\b(?:on|since|from|until|by|before|after|that)\\s+)?\\bDays?\\s+\\d+(?:\\s*[-–]\\s*\\d+)?(?:\\s*[-–—]\\s*(?:${WEEKDAYS})\\s+\\d{1,2}(?:\\s+and\\s+(?:${WEEKDAYS})\\s+\\d{1,2})?\\s+(?:${MONTHS}))?|(?:,?\\s*\\b(?:on|since|from|until|by)\\s+)?\\b(?:${WEEKDAYS})\\s+\\d{1,2}\\s+(?:${MONTHS})`, 'g');

/** Whether a part of a line holds what a whole-card check flags. */
function partFlagged(part, kinds, key) {
    for (const k of kinds) {
        if (k === 'count' && part.match(COUNT_RE)) return true;
        if (k === 'verdict' && part.match(VERDICT_RE)) return true;
        if (k === 'relative' && relativeTimeWords(part).length) return true;
        if (k === 'clock' && clockTimes(part).length) return true;
        if (k === 'standin' && standInWords(part).length) return true;
        if (k === 'once' && /\bonce\b/i.test(part) && part.match(ONCE_RE)) return true;
        if (k === 'nowdate' && DATE_IN_LINE_RE.test(part)) return true;
        if (k === 'repeat' && key && normWords(part).includes(normWords(key))) return true;
        if (k === 'quoted' && V13_QUOTE_RE.test(part)) return true;
        if (k === 'always' && V13_ALWAYS_RE.test(part)) return true;
        if (k === 'clever' && V13_CLEVER_RE.test(part)) return true;
    }
    return false;
}

/** The parts of a line a rule fix must keep word for word: every part the check didn't flag (the label too). */
export function unflaggedParts(line, kinds, key = '') {
    const lead = String(line ?? '').match(/^\s*(?:[-*•]\s*)?(?:\d+[.)]\s*)?/)[0];
    return lineParts(String(line ?? '').slice(lead.length))
        .filter(p => !partFlagged(p, kinds, key))
        .map(p => p.replace(/[,;:.]$/, '').trim())
        .filter(p => p.split(/\s+/).length >= 2);
}

/**
 * The line with what a whole-card check flags cut out (0.14.0): dates and clock times as phrases, other flagged
 * words with the part of the line they sit in. null when nothing is left to keep.
 */
export function cutFlagged(line, kinds, key = '') {
    const l = String(line ?? '');
    const lead = l.match(/^\s*(?:[-*•]\s*)?(?:\d+[.)]\s*)?(?:[A-Z][A-Za-z ]{0,30}?:\s+)?/)[0];
    let body = l.slice(lead.length);
    if (kinds.includes('nowdate')) body = body.replace(DATE_PHRASE_RE, '');
    if (kinds.includes('clock')) body = body.replace(CLOCK_RE, '');
    const rest = kinds.filter(k => k !== 'nowdate' && k !== 'clock');
    if (rest.length) {
        const parts = lineParts(body);
        const keep = [];
        let cutLast = false;
        parts.forEach((p, k) => {
            // A part that hangs on the one just cut ("which he read…") goes with it.
            const hangs = cutLast && /^\s*(?:which|who|whom|whose)\b/i.test(p);
            cutLast = false;
            if (!hangs && !partFlagged(p, rest, key)) {
                keep.push(p);
                return;
            }
            cutLast = true;
            // A cut part that ended a sentence gives its full stop to the part before it.
            if (/\.\s*$/.test(p) && keep.length) keep[keep.length - 1] = keep[keep.length - 1].replace(/[,;:]\s*$/, '.');
            void k;
        });
        body = keep.join('');
    }
    body = body.replace(/\s{2,}/g, ' ').replace(/\s+([,;:.])/g, '$1').replace(/([,;:])\s*([,;:.])/g, '$2').replace(/^[\s,;:.]+/, '').replace(/[,;:]\s*$/, '.').trim();
    if (!body || body.split(/\s+/).length < 3) return null;
    body = body.charAt(0).toUpperCase() === body.charAt(0) || /^[a-z]/.test(body) && !lead.trim() ? body : body;
    if (lead.trim() && /^[a-z]/.test(body) && /^\s*(?:[-*•]\s*)?$/.test(lead)) body = body.charAt(0).toUpperCase() + body.slice(1);
    return `${lead}${body}`;
}

/** Word-level diff. @returns {{type: 'same'|'add'|'del', text: string}[]} */
export function wordDiff(oldText, newText) {
    const a = String(oldText ?? '').split(/(\s+)/).filter(Boolean);
    const b = String(newText ?? '').split(/(\s+)/).filter(Boolean);
    const n = a.length;
    const m = b.length;
    if (n * m > 2_000_000) return [{ type: 'del', text: oldText }, { type: 'add', text: newText }];
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    const out = [];
    const push = (type, text) => {
        const last = out[out.length - 1];
        if (last && last.type === type) last.text += text;
        else out.push({ type, text });
    };
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            push('same', a[i]);
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) push('del', a[i++]);
        else push('add', b[j++]);
    }
    while (i < n) push('del', a[i++]);
    while (j < m) push('add', b[j++]);
    // A space between two changed words belongs to the change, so "him at all" reads as one struck phrase.
    const merged = [];
    out.forEach((p, k) => {
        if (p.type === 'same' && !p.text.trim() && k > 0 && k < out.length - 1 && out[k - 1].type !== 'same' && out[k + 1].type !== 'same') {
            merged.push({ type: 'del', text: p.text }, { type: 'add', text: p.text });
        } else merged.push({ ...p });
    });
    // Old words first, then new words, for each changed stretch.
    const result = [];
    let dels = '';
    let adds = '';
    const flush = () => {
        if (dels) result.push({ type: 'del', text: dels });
        if (adds) result.push({ type: 'add', text: adds });
        dels = '';
        adds = '';
    };
    for (const p of merged) {
        if (p.type === 'same') {
            flush();
            result.push(p);
        } else if (p.type === 'del') dels += p.text;
        else adds += p.text;
    }
    flush();
    return result;
}


// ---------------------------------------------------------------- new cards

const NOT_PEOPLE = new Set(['narrator', 'gm', 'game master', 'system', 'you', 'everyone', 'everybody', 'all', 'both', 'crowd', 'group',
    'group chat', 'chat', 'text', 'texts', 'phone', 'news', 'tv', 'radio', 'voice', 'voices', 'someone', 'unknown', 'others', 'other', 'r', 't']);

/**
 * People the story shows on screen (speaker labels in replies, rows of the NPC agendas) who have no card yet.
 * Forms of one name ("Simon", "Simon Aldridge") count as one person, shown by the longest form.
 * @param {object[]} chat
 * @param {{known?: string[], persona?: string[]}} opts names that already have a card, and the player's names
 * @returns {{name: string, forms: string[], count: number, first: number, last: number}[]} most seen first
 */
export function uncardedPeople(chat, { known = [], persona = [] } = {}) {
    const taken = new Set();
    for (const n of [...known, ...persona]) {
        const low = String(n ?? '').toLowerCase().trim();
        if (!low) continue;
        taken.add(low);
        taken.add(low.split(/\s+/)[0]);
    }
    const groups = new Map();
    (Array.isArray(chat) ? chat : []).forEach((m, i) => {
        if (!m || m.is_user) return;
        const mes = String(m.mes ?? '');
        const seen = new Set([...speakerLabels(cleanProse(mes)), ...agendaRows(stateBlock(mes)).map(r => r.owner)]);
        for (const raw of seen) {
            const name = String(raw).replace(/[*_"“”]/g, '').replace(/\s+/g, ' ').trim();
            if (!name || name.length > 40 || !/^\p{Lu}/u.test(name) || /\d/.test(name)) continue;
            const low = name.toLowerCase();
            const first = low.split(' ')[0];
            if (NOT_PEOPLE.has(low) || taken.has(low) || taken.has(first)) continue;
            if (!groups.has(first)) groups.set(first, { forms: new Map(), msgs: new Set(), first: i, last: i });
            const g = groups.get(first);
            g.forms.set(name, (g.forms.get(name) || 0) + 1);
            g.msgs.add(i);
            g.last = i;
        }
    });
    return [...groups.values()].map((g) => {
        const forms = [...g.forms.keys()].sort((a, b) => b.length - a.length);
        return { name: forms[0], forms, count: g.msgs.size, first: g.first, last: g.last };
    }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The person's own lines in the story, from their speaker labels: "(State) what they said", newest last.
 * Tags (dialogue colours, markup) are taken out; the words stay.
 */
export function spokenLines(chat, names, max = 60, { numbers = false } = {}) {
    const out = [];
    const seen = new Set();
    (Array.isArray(chat) ? chat : []).forEach((m, at) => {
        if (!m || m.is_user) return;
        const lines = cleanProse(m.mes).split(/\r?\n/);
        lines.forEach((line, k) => {
            const lab = line.match(/\[([^\]\n]{1,40})\]\s*\(([^)\n]{0,80})\)\s*:?\s*(.*)$/);
            if (!lab || !mentionsAny(lab[1], names)) return;
            let said = lab[3];
            if (!said.trim()) said = (lines.slice(k + 1).find(l => l.trim()) || '');
            said = said.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
            if (!said) return;
            const text = `(${lab[2].trim()}) ${said.length > 300 ? `${said.slice(0, 300)}…` : said}`;
            if (seen.has(text)) return;
            seen.add(text);
            out.push(numbers ? `#${at} ${text}` : text);
        });
    });
    return out.slice(-max);
}

const AGE_WORDS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
    eighteen: 18, nineteen: 19, twenty: 20 };
const AGE_NUM = String.raw`(\d{1,3}|${Object.keys(AGE_WORDS).join('|')})`;
/** Someone else's age ("a 5-year-old daughter"), which is never the character's own. */
const OTHER_PERSON = String.raw`(?!\s+(?:[a-z]+\s+)?(?:daughter|son|child|children|kid|baby|brother|sister|sibling|niece|nephew|cousin|boy|girl|stepson|stepdaughter|dog|cat)s?\b)`;
const AGE_RES = [
    new RegExp(String.raw`\bage(?:d)?\b[^\d\n]{0,6}?${AGE_NUM}\b`, 'i'), // Age: 17, aged 17
    new RegExp(String.raw`^\s*(?:[-*•]\s*)?(?:[^,\n\d]{1,40},\s*)?${AGE_NUM}\s*[,.;(]`, 'im'), // Rue Bennett, 17, ... / 17. Junior ...
    new RegExp(String.raw`\b${AGE_NUM}(?:\s*|-)(?:years?(?:\s*|-)old|yrs?\b|y\.?o\b)${OTHER_PERSON}`, 'i'), // 17 years old, 17-year-old
];

/** The age IDENTITY gives, or null when it gives none. */
export function identityAge(card) {
    const lines = String(card ?? '').split(/\r?\n/);
    const r = sectionRanges(card).find(x => x.kind === 'identity');
    if (!r) return null;
    // (0.17.3) A numbered line's own number is not an age ("1. Nineteen years old" is nineteen, not one).
    // It is a list when two or more lines are numbered and the first number is 1; a lone "17. Lives with her mother." is an age.
    let body = lines.slice(r.start, r.end);
    const nums = body.map(l => (l.match(/^\s*(\d{1,2})[.)]\s/) || [])[1]).filter(Boolean);
    const list = nums.length >= 2 && nums[0] === '1';
    // A leading 1 to 4 is never a character's age either: it is the list's number.
    body = body.map(l => (list || /^\s*[1-4][.)]\s/.test(l) ? l.replace(/^(\s*)\d{1,2}[.)]\s+/, '$1- ') : l));
    const text = body.join('\n');
    for (const re of AGE_RES) {
        const m = text.match(re);
        if (!m) continue;
        const v = m[1].toLowerCase();
        return AGE_WORDS[v] ?? Number(v);
    }
    return null;
}

// ---------------------------------------------------------------- new cards, and sections a card lacks (0.16.0)

/** The template's lead layout, in its order. {P} is the card's pronoun. */
export const LEAD_LAYOUT = [
    ['canon', 'CANON POINT'], ['identity', 'IDENTITY'], ['personality', 'PERSONALITY'], ['speech', 'SPEECH AND VOICE'],
    ['history', 'HISTORY'], ['knowledge', 'KNOWLEDGE'], ['likes', 'WHAT {P} LIKE AND WANT'], ['fears', 'WHAT {P} FEAR AND RESENT'],
    ['goals', 'GOALS'], ['secrets', 'SECRETS'], ['coping', 'COPING MECHANISMS'], ['relationships', 'RELATIONSHIPS'],
    ['limits', 'LIMITS'], ['habits', 'SMALL HABITS'], ['standing', 'STANDING'], ['ordinary', 'ORDINARY DAY'],
    ['social', 'SOCIAL WORLD'], ['inner', 'INNER LIFE'], ['appearance', 'APPEARANCE'], ['body', 'BODY'],
    ['contradictions', 'CONTRADICTIONS'], ['boundaries', 'BOUNDARIES'], ['intimacy', 'INTIMACY'],
];
const LAYOUT_ORDER = LEAD_LAYOUT.map(([k]) => k);
/** Every section a lead card has (CANON POINT aside, which the update stamps). */
export const LEAD_KINDS = LAYOUT_ORDER.filter(k => k !== 'canon');
/** The sections each tier has, from the template's tiers. BODY and INTIMACY go only to an adult. */
const TIER_KINDS = {
    lead: LEAD_KINDS,
    supporting: ['identity', 'personality', 'speech', 'history', 'knowledge', 'likes', 'fears', 'relationships', 'habits', 'appearance', 'body', 'intimacy'],
    minor: ['identity', 'personality', 'speech', 'history', 'relationships', 'appearance', 'body', 'intimacy'],
};
const ADULT_ONLY = new Set(['body', 'intimacy']);

/** SHE, HE or THEY, from the card's own "WHAT SHE LIKES…" heading or else from its pronouns. */
function pronounOf(content) {
    const t = String(content ?? '');
    const m = t.match(/^\W*WHAT\s+(SHE|HE|THEY)\b/im);
    if (m) return m[1].toUpperCase();
    const count = re => (t.match(re) || []).length;
    const she = count(/\b(?:she|her|hers|herself)\b/gi);
    const he = count(/\b(?:he|him|his|himself)\b/gi);
    return she > he * 1.5 ? 'SHE' : he > she * 1.5 ? 'HE' : 'THEY';
}

/** A section's heading in the template's words, for this card's pronoun. */
export function sectionHeading(kind, pronoun = 'THEY') {
    const P = String(pronoun || 'THEY').toUpperCase();
    if (kind === 'likes') return P === 'THEY' ? 'WHAT THEY LIKE AND WANT' : `WHAT ${P} LIKES AND WANTS`;
    if (kind === 'fears') return P === 'THEY' ? 'WHAT THEY FEAR AND RESENT' : `WHAT ${P} FEARS AND RESENTS`;
    return (LEAD_LAYOUT.find(([k]) => k === kind) || [null, String(kind).toUpperCase()])[1];
}

/** How the card writes a heading ("IDENTITY", "## IDENTITY", "**IDENTITY**"), as a function of the heading text. */
function headingStyle(content) {
    for (const l of String(content ?? '').split(/\r?\n/)) {
        const h = headingInfo(l);
        if (!h || !classifyHeading(h.core) || classifyHeading(h.core) === 'relationships') continue;
        const at = l.indexOf(h.core);
        if (at < 0) break;
        const pre = l.slice(0, at);
        const post = l.slice(at + h.core.length).replace(/\s*\([^)]*\)\s*$/, '');
        return t => `${pre}${t}${/^[\s:*#_]*$/.test(post) ? post : ''}`;
    }
    return t => t;
}

/** The sections this card's tier has and the card lacks. An IDENTITY age under 18 leaves BODY and INTIMACY out. */
export function missingKinds(content, tier = 'lead') {
    const have = new Set(sectionRanges(content).map(r => r.kind));
    const age = identityAge(content);
    const young = age !== null && age < 18;
    return (TIER_KINDS[tier] || TIER_KINDS.lead).filter(k => !have.has(k) && !(young && ADULT_ONLY.has(k)));
}

/**
 * The card with an empty heading for each section in kinds, each where the template's order puts it: before the
 * first section the template lists after it, or at the end. The card's own heading style and pronoun are kept.
 * @returns {{text: string, created: string[]}}
 */
export function addSections(content, kinds) {
    const want = LAYOUT_ORDER.filter(k => (kinds || []).includes(k));
    if (!want.length) return { text: String(content ?? ''), created: [] };
    let lines = String(content ?? '').split(/\r?\n/);
    const P = pronounOf(content);
    const style = headingStyle(content);
    for (const k of want) {
        const pos = LAYOUT_ORDER.indexOf(k);
        const later = sectionRanges(lines.join('\n'))
            .filter(r => LAYOUT_ORDER.indexOf(r.kind) > pos)
            .sort((a, b) => a.start - b.start)[0];
        const heading = style(sectionHeading(k, P));
        if (later) {
            const block = [heading, ''];
            if (later.start > 0 && lines[later.start - 1].trim()) block.unshift('');
            lines.splice(later.start, 0, ...block);
        } else {
            let end = lines.length;
            while (end > 0 && !lines[end - 1].trim()) end--;
            lines = [...lines.slice(0, end), '', heading];
        }
    }
    return { text: lines.join('\n'), created: want };
}

/**
 * The card a new character's update starts from, built in code: the name as a lead, every lead heading of the
 * template in its order, and the entry for the player character with its field labels. Nothing in it is written
 * by a model.
 */
export function skeletonCard(name, personaName = '') {
    const n = String(name ?? '').trim();
    const out = [`${n.toUpperCase()} — Lead character`, ''];
    for (const [k] of LEAD_LAYOUT) {
        out.push(sectionHeading(k, 'THEY'));
        if (k === 'canon') out.push(`Written from the story as ${n} was first met in it. Nothing after this has happened.`);
        if (k === 'relationships' && String(personaName).trim()) {
            out.push(String(personaName).trim().toUpperCase(), '- Now:', '- Wants:', '- Hides:', '- Speech:', '- Knows:', '- Shared history:');
        }
        out.push('');
    }
    return out.join('\n').replace(/\n+$/, '');
}

const EMPTY_FIELD_RE = /^\s*(?:[-*•]\s*)?[A-Z][A-Za-z' ]{0,30}:\s*$/;

/**
 * The card as it is saved: a created section that got nothing is left out, and on a new card so is a field line
 * with nothing after its label and no items under it ("- Hides:"). Runs of blank lines become one.
 */
export function finishCard(text, { created = [], all = false } = {}) {
    const lines = String(text ?? '').split(/\r?\n/);
    const drop = new Set();
    for (const r of sectionRanges(text)) {
        if (r.kind === 'preamble' || r.kind === 'canon' || r.inline) continue;
        if (!all && !created.includes(r.kind)) continue;
        if (!lines.slice(r.start + 1, r.end).some(l => l.trim())) for (let i = r.start; i < r.end; i++) drop.add(i);
    }
    if (all) {
        const indent = l => (l.match(/^\s*/) || [''])[0].length;
        lines.forEach((l, i) => {
            if (drop.has(i) || !EMPTY_FIELD_RE.test(l) || headingInfo(l)) return;
            let j = i + 1;
            while (j < lines.length && !lines[j].trim()) j++;
            if (j >= lines.length || indent(lines[j]) <= indent(l) || headingInfo(lines[j])) drop.add(i);
        });
    }
    const kept = lines.filter((l, i) => !drop.has(i));
    const out = [];
    for (const l of kept) if (l.trim() || (out.length && out[out.length - 1].trim())) out.push(l);
    while (out.length && !out[out.length - 1].trim()) out.pop();
    return out.join('\n');
}

// What the fill step leaves out of the template, word for word, and why (shown in the README):
// the menu of sections for other tiers, trimming advice, the other tiers' sizes, and the two lines about sections
// the lead layout doesn't have (MANNERISMS is SMALL HABITS; a character-specific section is the author's to add).
const FILL_LEFT_OUT = [
    "Sections are chosen per character, except for a lead, who gets every section. For everyone else the list below is a menu. Add sections a character needs that aren't listed.\n\n",
    'When trimming a card, cut lines, never whole sections.\n\n',
    'MANNERISMS — now part of SMALL HABITS above.\n',
    'Character-specific sections — addiction, faith, class, ambition, self-image, a craft, a job.\n',
];
const TIER_PARAS = {
    lead: 'Lead — carries plot',
    supporting: 'Supporting — recurring',
    minor: 'Minor — appears occasionally',
};

/**
 * The v13 template as the fill step gets it: word for word, without the parts listed above or the other tiers.
 * (0.17.6) Given the sections one request writes, it keeps the general rules, those sections' own paragraphs and the
 * final checks, and leaves the other sections' paragraphs to the requests that write them.
 */
export function fillTemplate(tier = 'lead', kinds = null) {
    let t = CARD_TEMPLATE;
    for (const x of FILL_LEFT_OUT) t = t.replace(x, '');
    for (const [k, head] of Object.entries(TIER_PARAS)) {
        if (k === tier) continue;
        const at = t.indexOf(head);
        if (at < 0) continue;
        const end = t.indexOf('\n\n', at);
        t = t.slice(0, at) + t.slice(end + 2);
    }
    if (!kinds || !kinds.length) return t;
    const lines = t.split('\n');
    const start = lines.findIndex(l => /^SECTIONS\s*$/.test(l));
    const end = lines.findIndex(l => /^FINAL CHECKS\b/.test(l));
    if (start < 0 || end < start) return t;
    let keep = true;
    const mid = [];
    for (const l of lines.slice(start + 1, end)) {
        const h = l.match(/^([A-Z][A-Z ]{2,}?)\s+—/);
        const kind = h ? classifyHeading(h[1].trim()) : null;
        if (kind) keep = kinds.includes(kind);
        if (keep) mid.push(l);
    }
    return [...lines.slice(0, start + 1), ...mid, ...lines.slice(end)].join('\n');
}

/** The fill step's waves: the facts first, then the rest side by side, each reading the facts. */
export const FILL_WAVES = [
    [['identity', 'history', 'knowledge', 'relationships']],
    // (0.18.0) Who they are, in one request: one writer sees every section, so nothing is told twice.
    [['personality', 'speech', 'likes', 'fears', 'goals', 'secrets', 'coping', 'limits', 'habits', 'standing', 'ordinary', 'social', 'inner', 'contradictions', 'boundaries', 'intimacy'], ['appearance', 'body']],
];

/** The requests of the fill step for these sections: waves of parts, empty ones left out. */
export function fillPlan(kinds) {
    return FILL_WAVES.map(w => w.map(part => part.filter(k => kinds.includes(k))).filter(p => p.length)).filter(w => w.length);
}

/** Rough tokens a lead section gets in a 4,500-token card, from the template's lead counts. */
const FILL_WEIGHT = {
    identity: 150, personality: 700, speech: 750, history: 500, knowledge: 200, likes: 220, fears: 220, goals: 100,
    secrets: 120, coping: 100, relationships: 350, limits: 200, habits: 250, standing: 100, ordinary: 100, social: 100,
    inner: 100, appearance: 250, body: 350, contradictions: 80, boundaries: 100, intimacy: 200,
};

/** About how many tokens a part of the fill step writes: the share of what the card still needs. */
export function fillBudget(part, kinds, { cardTokens: now = 0, target = 4500, tier = 'lead' } = {}) {
    const w = k => FILL_WEIGHT[k] || 120;
    const scale = tier === 'lead' ? 1 : tier === 'supporting' ? 0.4 : 0.2;
    const mine = part.reduce((a, k) => a + w(k), 0) * scale;
    if (!target) return Math.round(mine);
    const all = kinds.reduce((a, k) => a + w(k), 0) * scale;
    const left = Math.max(target - now, all * 0.5);
    return Math.max(60, Math.round(mine * Math.min(1.3, left / all)));
}

export function fillSystemPrompt(name, userName, { newCard = true, tier = 'lead', adult = true, kinds = null } = {}) {
    const u = userName || 'the player character';
    return `You write sections of the character card for ${name}, someone in a long-running roleplay. ${newCard
        ? `${name} has no card yet. Write as if the player had asked for a new ${tier} character to be made for them: a complete card, every section filled.`
        : `The card already exists and lacks these sections; write them to fit the rest of the card.`}

WHAT GOES IN
1. The story first. Everything the log and their own lines show about ${name} that belongs in these sections goes in, as it happened, with the numbers of the log lines it rests on. Nothing you make up may contradict the log, the card or the lines already on it.
2. Where the story is silent, make it up: history, family, personality, habits, goals, fears, looks and the rest, so each section is complete. What you make up fits the world: places, groups, people and dates agree with THE WORLD and OTHER CARDS, and anything before the story happened before its first day (STORY DAYS).
3. Nothing about ${u}. Never write a line that names ${u} or is about him: no past with him, no interest in him. Their wants and goals are their own life. What there is between them is written by another step, from the story only: the scenes with him, what he said and what they learned about him go in his entry, never in HISTORY, KNOWLEDGE or any other section, whatever name or description stands in for him there ("the stranger", "the guest", the role he came in). Never write an entry for him.
4. KNOWLEDGE holds only what they had a way to know.
5. Sample lines: their real lines first, copied exactly from THEIR LINES IN THE STORY, each with its message number as its source. The rest are new lines in the same voice, by the template's rules for sample lines.${adult ? `
6. BODY and INTIMACY are written for this adult, from the story where it has shown something and made up to fit them where it hasn't, by the template's rules for those sections: every item the template lists for BODY, between the legs as fully as the chest; every part named by its plain word, no stand-in words; INTIMACY described, never quoted.` : ''}
7. Looks (APPEARANCE, BODY): what the scenes show of them goes in first, as the story has it. Where the story is silent, their looks follow why the story brought them in: brought in as a match, a rival or a temptation, they are as striking as that role needs beside the others in it (HOW THE OTHER LEADS LOOK), and APPEARANCE says plainly what makes them good to look at, never only what is plain about them or hedged ("handsome rather than pretty"); otherwise whatever fits who they are. APPEARANCE gives their face, hair, eyes, height and build, then how they dress; BODY gives everything the template lists for it.
- Where the template asks for a show, a transcript or an episode summary, use the story instead.
- Dates: the story's day and date in full, the way the chat headers write them (STORY DAYS); for what happened before the story, a month and year or an age. Never words that count from a day.
- Write each section at about the size given, in the template's layout for it (numbered PERSONALITY points, a dated HISTORY list, KNOWLEDGE in its format, a paragraph then labelled sample lines in SPEECH AND VOICE, one plain line each elsewhere).

WHAT TO RETURN
For each section you write, in the order given:
<section name="PERSONALITY">
<line source="L12, L15">1. Alone: ...</line>
<line source="made up">2. With their closest person: ...</line>
</section>
One <line> per line of the card, written exactly as it goes on the card (its dash, number or label as the template lays it out). Its source: the numbers of the log lines it rests on (L12), the message number of a sample line copied from the story (#1046), or "made up". A line with any part from the story names its log lines; a line with nothing from the story is "made up".
For a RELATIONSHIPS entry: its first <line> is the person's name in capitals, then its field lines.

THE TEMPLATE (how every card in this lorebook is written${kinds && kinds.length ? '; the sections other requests write are left out' : ''})
${fillTemplate(tier, kinds)}`;
}

export function fillUserPrompt({ name, card, kinds = [], others = [], log = [], lines = [], world = '', otherCards = [], days = '', storyDate = '', size = 0, scenes = '', looks = [], missing = [], trackers = '', notebook = [] }) {
    const parts = [];
    parts.push(`THE CARD FOR ${name} AS IT STANDS (what the story already gave it):\n<card>\n${card}\n</card>`);
    parts.push(`THE SECTIONS THIS REQUEST WRITES: ${kinds.map(k => sectionHeading(k)).join(', ')}.${others.length ? ` Other requests write ${others.map(k => sectionHeading(k)).join(', ')} at the same time; leave those to them.` : ''}`);
    parts.push(`WHAT THE STORY SHOWS ABOUT ${name} (oldest first; cite the L numbers):\n<log>\n${numberLog(log) || '(nothing logged)'}\n</log>`);
    if (lines.length) parts.push(`THEIR LINES IN THE STORY (message number, the story's state, their words):\n<lines>\n${lines.join('\n')}\n</lines>`);
    // (0.17.3) The game's own rows about them: what they look like now, why they are in the story, who knows what.
    if (trackers) parts.push(`THE GAME'S TRACKER ROWS ABOUT ${name} FROM THE LATEST TURN:\n<trackers>\n${trackers}\n</trackers>`);
    if (notebook.length) parts.push(`THE GAME'S NOTEBOOK LINES NAMING ${name}:\n<notebook>\n${notebook.join('\n')}\n</notebook>`);
    if (world) parts.push(`THE WORLD (the lorebook's entries that aren't character cards):\n<world>\n${world}\n</world>`);
    if (otherCards.length) parts.push(`OTHER CARDS ON ${name} (lines of other characters' cards that name them):\n<cards>\n${otherCards.join('\n')}\n</cards>`);
    if (scenes) parts.push(`THE SCENES ${name} IS IN (what the story shows of their looks goes in as it is):\n<scenes>\n${scenes}\n</scenes>`);
    if (looks.length) parts.push(`HOW THE OTHER LEADS LOOK (their APPEARANCE lines, to measure against):\n<looks>\n${looks.join('\n')}\n</looks>`);
    if (storyDate) parts.push(`CURRENT STORY DATE: ${storyDate}`);
    if (days) parts.push(days);
    if (size) parts.push(`SIZE: these sections together about ${size.toLocaleString('en-US')} tokens.`);
    if (missing.length) parts.push(`YOUR LAST ANSWER LEFT OUT WHAT THE TEMPLATE ASKS FOR: ${missing.join('; ')}. Write these sections again whole, with it.`);
    parts.push('Write the sections. Return only <section> blocks.');
    return parts.join('\n\n');
}

/**
 * The fill step's lines as changes: each an add after the last line of its section (its heading when the section
 * is empty), in order. Its source is log lines, a message number for a sample line, or "made up" (op.madeUp). A
 * line that names the player character is dropped: only the story writes about him.
 * @returns {{ops: object[], dropped: object[]}}
 */
export function parseFill(reply, content, { kinds = [], personaNames = [] } = {}) {
    const text = stripThinking(reply);
    const lines = String(content ?? '').split(/\r?\n/);
    const ranges = sectionRanges(content);
    const ops = [];
    const dropped = [];
    // (0.16.1) A reply cut off at the length limit keeps its last, unclosed section's complete lines.
    // (0.17.4) A block written as <PERSONALITY>…</PERSONALITY> instead of <section name="PERSONALITY"> counts too.
    const blocks = [...text.matchAll(/<section\b([^>]*)>([\s\S]*?)(?:<\/section>|(?=<section\b)|$)/gi)].map(m => [String(attrs(m[1]).name || ''), m[2]]);
    for (const m of text.matchAll(/<([A-Z][A-Z ]{2,40})>([\s\S]*?)(?:<\/\1>|<\/section>|(?=<(?:section\b|[A-Z][A-Z ]{2,40}>))|$)/g)) {
        if (/^(?:SECTION|LINE)$/i.test(m[1])) continue;
        blocks.push([m[1], m[2]]);
    }
    for (const m of blocks.map(([name, body]) => [null, ` name="${name.replace(/"/g, '')}"`, body])) {
        const kind = classifyHeading(String(attrs(m[1]).name || '').toUpperCase());
        if (!kind || !kinds.includes(kind)) continue;
        const r = ranges.find(x => x.kind === kind && !x.inline);
        if (!r) continue;
        let anchor = r.start;
        for (let i = r.end - 1; i > r.start; i--) {
            if (lines[i].trim()) {
                anchor = i;
                break;
            }
        }
        let entry = null; // a new RELATIONSHIPS entry: its heading and field lines go in as one change
        for (const l of m[2].matchAll(/<line\b([^>]*)>([\s\S]*?)<\/line>/gi)) {
            const src = String(attrs(l[1]).source || '').trim();
            let body = l[2].replace(/^\n+|\s+$/g, '');
            if (!body.trim()) continue;
            const madeUp = !src || /\bmade\s*up\b|\binvented\b|^none$/i.test(src);
            const sourceText = madeUp ? '' : /^#\d+/.test(src) ? `${src.match(/^#\d+/)[0]} ${body.trim()}` : src;
            // (0.17.1) A sample line copied from the story keeps its words; "To Leon" leaves its tag. The check
            // for his name ignores case, so an entry heading in capitals is caught too.
            if (/^#\d+/.test(src) && personaNames.length) {
                for (const n of personaNames) body = body.replace(new RegExp(`\\(\\s*(?:to|with|at)\\s+${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*,\\s*`, 'i'), '(').replace(new RegExp(`\\(\\s*(?:to|with|at)\\s+${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\)\\s*`, 'i'), '');
            }
            if (/^#\d+/.test(src)) body = body.replace(/^(\s*\()(\p{Ll})/u, (m, a, b) => a + b.toUpperCase());
            const named = personaNames.length && (mentionsAny(body, personaNames) || mentionsAny(body.toLowerCase(), personaNames.map(n => n.toLowerCase())));
            if (named) {
                const op = { type: 'add', line: anchor + 1, text: body, find: null, sourceText, reason: '', source: 'fill', madeUp, fillKind: kind };
                dropped.push({ ...op, dropped: `Names ${personaNames[0]}: only the story writes about him.` });
                if (kind === 'relationships' && headingInfo(body.split('\n')[0])) entry = { skip: true };
                continue;
            }
            if (kind === 'relationships' && headingInfo(body.split('\n')[0])) {
                entry = { type: 'add', line: anchor + 1, text: body, find: null, sourceText, reason: '', source: 'fill', madeUp, fillKind: kind };
                ops.push(entry);
                continue;
            }
            if (entry && entry.skip) continue;
            if (entry) {
                entry.text += `\n${body}`;
                entry.madeUp = entry.madeUp && madeUp;
                if (sourceText) entry.sourceText = [entry.sourceText, sourceText].filter(Boolean).join(', ');
                continue;
            }
            ops.push({ type: 'add', line: anchor + 1, text: body, find: null, sourceText, reason: '', source: 'fill', madeUp, fillKind: kind });
        }
    }
    return { ops, dropped };
}

/**
 * (0.16.0) Whole-card check results for lines already on the card, split by who wrote them: a line from the stored
 * original (the author's) is only listed in the review; a line an update wrote goes to the fix step. Same rule as
 * issue 48: the checks fix or remove only lines the Updater wrote.
 * @param {{index: number}[]} entries from cardLint, by line of the card
 * @returns {{listed: object[], carried: object[]}}
 */
export function splitByAuthor(entries, lines, original) {
    const listed = [];
    const carried = [];
    for (const e of entries) (original && original.has(String(lines[e.index] ?? '').trim()) ? listed : carried).push(e);
    return { listed, carried };
}

// ---------------------------------------------------------------- (0.17.0) smaller requests

/**
 * The lines a request needs around the given card lines: the whole section each sits in, or for a line under
 * RELATIONSHIPS its own entry (heading to the next entry). Line numbers stay those of the whole card.
 */
export function spanAround(content, indices) {
    const lines = String(content ?? '').split(/\r?\n/);
    const keep = new Set();
    const ranges = sectionRanges(content).filter(r => r.kind !== 'preamble');
    for (const i0 of indices) {
        if (!Number.isInteger(i0) || i0 < 0 || i0 >= lines.length) continue;
        const r = ranges.find(x => i0 >= x.start && i0 < x.end);
        if (!r) {
            keep.add(i0);
            continue;
        }
        let from = r.start + 1;
        let to = r.end;
        if (r.kind === 'relationships') {
            for (let k = i0; k > r.start; k--) if (headingInfo(lines[k])) { from = k; break; }
            for (let k = Math.max(i0, from) + 1; k < r.end; k++) if (headingInfo(lines[k])) { to = k; break; }
        }
        for (let k = from; k < to; k++) if (lines[k].trim()) keep.add(k);
        if (i0 === r.start) keep.add(i0);
    }
    return keep;
}

/** The numbered card cut to the sections (and relationship entries) around the given lines. */
export function cardSlice(content, indices) {
    return numberSome(content, spanAround(content, indices));
}

/** A change in one line, for requests that only need to see what else the card gets. */
export function briefOp(op) {
    const what = op.type === 'remove' ? `REMOVE line ${op.line}` : op.type === 'add' ? `ADD after line ${op.line}` : `CHANGE line ${op.line}`;
    const text = op.type === 'remove' ? String(op.oldLine ?? '').trim() : (op.result || [String(op.text ?? '')]).join(' / ').trim();
    return `#${op.id} ${what}${op.label ? ` (${op.label})` : ''}: ${text.slice(0, 220)}${text.length > 220 ? '…' : ''}`;
}

/**
 * (0.17.2) What a fill step's APPEARANCE or BODY leaves out of what the template asks for, by plain words. BODY:
 * breasts or chest, nipples, between the legs, skin. APPEARANCE: face, hair, eyes, height or build.
 */
export function looksMissing(kind, text) {
    const t = String(text ?? '');
    const C = '(?:pink|rosy|rose|red|brown|dark|pale|light|tan|mauve|peach|coral|dusky|black|blonde?|ginger|auburn|golden|copper|chestnut|grey|gray|white)';
    // A colour counts for a part only in the same clause, and not when it is the colour of hair.
    const near = (a, b) => ({ test: x => String(x).split(/[,.;:\n]/).some(cl => new RegExp(`\\b${b}\\b`, 'i').test(cl) && new RegExp(`\\b${a}\\b(?!\\W+(?:[\\w'-]+\\W+)?hair)`, 'i').test(cl)) });
    // (0.17.4) Every item the template's BODY lists, between the legs as fully as the chest.
    const need = kind === 'body' ? [
        ['breasts or chest (size and shape)', /\b(?:breast\w*|chest\w*|tits|bust\w*)\b/i],
        ['nipple colour', near(C, 'nipples?')],
        ['pubic hair (bare, trimmed or natural) and its colour', /\b(?:pubic|bush|shaved|waxed|bare between|trimmed)\b/i],
        ['between the legs itself (for a woman the shape and colour of her lips; for a man his cock, cut or uncut, and his balls)', { test: x => near(C, '(?:lips|labia|pussy|vulva|folds)').test(x) || (/\bcock\b/i.test(x) && /\b(?:cut|uncut|circumcised|foreskin)\b/i.test(x)) }],
        ['ass', /\b(?:ass|arse|butt\w*|backside)\b/i],
        ['skin', /\bskin\b/i],
        ['how arousal shows (wetness, swelling, a flush and where it spreads)', /\b(?:wet\w*|slick|swell\w*|swollen)\b/i],
        ['how marks from a mouth, teeth or a grip show and how long they last', /\b(?:marks?|bruis\w*|hickey\w*|bites?)\b/i],
    ] : kind === 'appearance' ? [
        ['face', /\b(?:face|features|jaw|cheek(?:bone)?s?|mouth|lips|nose|brows?)\b/i],
        ['hair', /\bhair\b/i],
        ['eyes', /\beyes?\b/i],
        ['height or build', /\b(?:tall|short|height|build|frame|figure|slim|slender|lean|curv\w*|stocky|petite|willowy|athletic|broad)\b/i],
    ] : [];
    return need.filter(([, re]) => !re.test(t)).map(([label]) => label);
}

/**
 * (0.18.0) The shared context of one card's run: what every request about the card reads, the same text each time,
 * so the provider's prompt cache serves it after the first request. Each block is also what a request's own text
 * holds in the same words, which sendWithRetry turns into a pointer to it.
 */
export function sharedContext(title, job, { scenes = '', template = '' } = {}) {
    const blocks = [];
    if (template) blocks.push(['THE CARD TEMPLATE', template]);
    if ((job.log || []).length) blocks.push([`THE LOG OF ${title}`, numberLog(job.log)]);
    if (job.days) blocks.push(['STORY DAYS', job.days]);
    if ((job.notebook || []).length) blocks.push([`THE NOTEBOOK LINES NAMING ${title}`, job.notebook.join('\n')]);
    if (job.trackers) blocks.push([`THE TRACKER ROWS ABOUT ${title}`, job.trackers]);
    if (scenes) blocks.push([`THE SCENES ${title} IS IN`, scenes]);
    const text = [
        `SHARED CONTEXT FOR THIS CARD (${title}). Every request about this card starts with it; what to do with it comes after it, and when a part of the request says it is "in the shared context at the top", it is the block of that name here. In a <source>, cite what is here as you would anywhere: log lines by their numbers (L12, L15); a scene's message by its number with its words in quotes (#230: "…"); a notebook line or a tracker row by its words in quotes. Never as "the shared context".`,
        ...blocks.map(([label, t]) => `=== ${label} ===\n${t}`),
        '=== END OF THE SHARED CONTEXT ===',
    ].join('\n\n');
    return { text, blocks, scenes, template };
}

/**
 * (0.18.0) The fix prompt for a request that only mends flagged changes: each problem already names the rule it
 * breaks and what to do, so the rule book is left out and a short core stays. Stale lines, notebook lines, stances
 * and rule-breaking card lines keep the whole prompt.
 */
function compactFixPrompt(full, u) {
    const head = full.slice(0, full.indexOf('\n\n'));
    const ret = full.slice(full.indexOf('WHAT TO RETURN'), full.indexOf('For the notebook lines the checker found missing'));
    const tail = full.slice(full.indexOf('Fix only what the checker found.'));
    return [
        head,
        `THE RULES THAT MATTER HERE
- Each problem below says which rule the change breaks and what to do about it. Fix that and nothing else; every word the problem doesn't touch stays as it is.
- One fact in one line and in one section; an event goes in Shared history, dated, and the other lines don't retell it.
- Plain words, the way a person would say them; parts of the body by their plain names.
- A change that adds something from the story names the log lines it rests on by their numbers (L12, L15); a line that records what someone said quotes their words from the log.
- Nothing about ${u} outside the entry for ${u}, and nothing there that the log doesn't show.
- No clock times; days as the log gives them ("Day 104 - Thursday 25 March").`,
        'A change marked MADE UP was written on purpose where the story is silent, to fill the card: never drop it or cut parts of it for having no source. Fix only the rule it breaks, in its own words otherwise.',
        ret.trim(),
        tail.trim(),
    ].join('\n\n');
}

