# Card Updater

A SillyTavern extension that drafts updates to character cards from what has happened in the chat. Updates come
as a list of changes to single lines, each checked against the story; you tick the ones you want before anything is
saved, and the previous version of the card is kept in the chat so it can be restored.

It works on lorebook entries written in the character card template (all-caps section headings such as
`HISTORY`, `RELATIONSHIPS`, `SPEECH AND VOICE`).

## Install

1. In SillyTavern, open Extensions (the blocks icon) and click **Install extension**.
2. Paste `https://github.com/AndreasJepsenNielsen/SillyTavern-CardUpdater` and install.
3. Reload the page. **Card Updater** is in the right-hand column of the Extensions panel.

Updates: Extensions → **Manage extensions** → the update button next to Card Updater, then reload the page. The
version number shows next to the name in the settings and in the update window, so you can see which one runs.

## Connection

Pick one under **Connection source**:

- **OpenAI Compatible (direct)**: endpoint URL, API key, model name, max tokens and temperature, like
  Summaryception. On first load the fields are copied from Summaryception's connection if it has one;
  **Copy from Summaryception** does it again. A stronger model than your summarizer is worth it here, since
  updates are rare and need judgement (for example `z-ai/glm-5.3` instead of `z-ai/glm-5.3-flash`).
- **Connection Profile**: any profile from the Connection Manager.
- **The chat's connection**: the model the chat uses.

None of them sends your chat preset's prompts. Max tokens counts the model's thinking too, so keep it high.

**Thinking** (direct connection): Low, Medium or High, sent as OpenRouter's reasoning effort
(`reasoning: {effort: …}`). The level only sets the effort; thinking is never turned off, Test connection included
(it uses the level for reading the story), so models that can't think "off" (full GLM 5.3 and 5.4) work. Older
settings of Off or Model default become Medium. Medium for reading the story and for the check pass, High for
updating, fixing and tightening a card. Low thinking mixed up who did what.

**Extra body parameters** (direct connection): YAML or JSON added to every request, like SillyTavern's Include
Body Parameters, for whatever a provider or model needs, for example `thinking: {type: enabled}` or a provider
order. It goes in last, so it can add or replace any field; a field set to `null` is left out of the request
(`reasoning: null` for a provider that rejects the effort field). A field that doesn't parse shows under the box,
and requests stop with that message until it's fixed. No model name is built in: the model fields are settings,
and their placeholders are only examples.

**Model for updating and tightening** (also used for fixing): leave empty to use the same model for every step, or put a stronger model
here (for example `z-ai/glm-5.3`) and keep a fast one above for reading the story. Temperature defaults to 0.8;
GLM's reasoning models get stuck in loops more easily at low temperatures.

**Loop guard**: if the model's thinking or reply starts repeating itself, the request is stopped right away and
tried once more. Running out of tokens is retried once too. If it still fails, the window shows the error and
the end of the model's thinking.

## Using it

1. Open the chat and click **Update cards…**.
2. Pick the lorebook (the chat's active lorebooks by default) and tick the cards. **Select everyone in the story**
   ticks the cards whose names appear in the story.
3. Tick the sections to update: Identity, Personality, Appearance, Body, Intimacy, History, Knowledge, Secrets,
   Goals, Relationships, Ordinary Day, Social World, Standing. The other sections (Speech and Voice, Like and Want, Fear
   and Resent, Small Habits, Coping, Limits) only get a change when a line in them is no longer true, and those
   changes always come unticked. Sample lines, CANON POINT (apart from its date) and the lines above the first
   section are never changed.
4. Under the sections, each ticked card shows what it will read ("reads the whole story: 6 parts, about 22,000
   tokens"). Click **Draft updates**.
5. Each change is its own row, grouped by section and relationship entry: the line it changes with the changed
   words marked (red out, green in), the line it adds and where, or the line it removes. Each row says why, and
   what the check found. Untick what you don't want, or open **Edit before saving** to change the text. Then
   **Save ticked changes**. **Mark log lines as done without saving** skips those log lines next time.

## How it reads the story

Each card is done in two steps, so no single request is huge:

1. **The log.** Only the parts of the story that involve the character are read: Summaryception summary lines and
   messages that name them (in the text or in the state block's Physics row), plus your messages right next to
   those. A scene that never names them is something they didn't see. These parts are sent in pieces of about
   6,000 tokens, three at a time, and each comes back as a few dated lines of what the character did, saw, heard
   or was told. Texts in the preset's framed phone inserts (and its paper and TV inserts) are read as part of the
   story; the state block, thinking and styles are not.
2. **The update.** The model gets the card with numbered lines, the new log lines and the tracker rows that name
   the character (not the raw story), and returns a list of changes: change line N (quoting just the words to
   change in a long line), add a line after line N, or remove line N. Every line it doesn't name stays exactly as
   it is. Before the changes it writes **what is true now**: where the character lives and with whom, who they are
   with, what they are leaving, rules broken, goals done or dropped, beliefs the story disproved, how they behave
   differently now. Clock times are taken out of the log lines first (the date is enough), short dates are written
   out in full from the chat headers ("Day 9" → "Day 9 - Sunday 25 May"), and lines the log model ran together are
   split.
3. **Lines no longer true.** One more request goes through the card line by line, every section, against what is
   true now, and writes a change for each line that no longer is: "keep the penthouse" after she moved out,
   "believes the arrangement is safe" after it burned, a habit that changed for good. Turn it off with **Look for
   lines that are no longer true**.

The log is kept in the chat. Next time only the story after the last read is used, and only log lines that aren't
in the card yet go to the update. If reading fails partway, nothing is added to the log, so the next run starts
from the same place.

**Read the story from** sets where the ticked cards' runs start:
- **Where each card's log left off** (the default). A card whose CANON POINT stamp is older than its last saved
  update in this chat (you restored an older version, or put one back by hand) reads again from the first message
  of its stamped day by itself, and the plan line says so: "card stamped Day 34 - Thursday 19 June, but last saved
  at Day 39 - …: reads again from message #640".
- **Each card's stamped day**: from the first message of the day in its CANON POINT stamp ("updated with the story
  up to …"). A card without a stamp the chat headers know continues where its log left off.
- **The start of the story**: the log is built again from the start.
- **Message #…**: from the message number you give.

Reading again keeps the log lines from before that point; only what is read now goes to the update. The choice
goes back to the default after each run. A card's save point (the first message its log hadn't covered, and the
date stamped on the card) is kept in the chat when an update or a new card is saved; Restore and "Mark log lines
as done" don't move it.

**Reset saved progress** (asks first) deletes the ticked cards' logs and save points; Versions and the original
cards are kept. The next run then reads the whole story, unless you pick another start.

**Update from the ticked cards' whole log again** uses every logged line, also the ones already marked as done,
without reading the story again.

Where the chat has been summarised, the first run uses the Summaryception summary; later runs read the messages
themselves (also the hidden ones) or the summary pieces that cover them.

## New cards

For someone who has turned up in the story but has no card yet. Open **New cards** in the update window: it lists
the people who speak on screen (`[Name] (State):` labels) or have an NPC agenda row and have no card in the chosen
lorebook, most seen first. You can also type a name. Tick them and click **Draft new cards**.

(0.16.0) A new card goes through the same pipeline as an update, from a skeleton built in code: the name as a lead,
every lead heading of the built-in template (v13) in its order, and your character's entry with its Now, Wants,
Hides, Speech, Knows and Shared history labels. The whole story is read into their log, the update calls write
what the chat shows (each line with its source, checked like any update), the portrait writes the Now, Wants,
Hides and Speech of your entry, and then a **fill** step writes the rest as if you had asked for a new character:

- What the chat shows goes in as it happened, with its message as the source. What it doesn't show is made up,
  and nothing made up may contradict the chat.
- It fits the world: fill reads the lorebook's other entries (not the cards, up to about 6,000 tokens), the lines on
  other cards that name this person, and the story days.
- Nothing is made up about your character. A fill line naming him is dropped by code; his entry's Now, Wants, Hides
  and Speech come only from the portrait, from the chat.
- KNOWLEDGE holds nothing they had no way to know.
- Sample lines are their own lines from the chat first, quoted; the rest written new in the same voice.
- BODY and INTIMACY are filled for every adult. An IDENTITY age under 18 means neither section.
- Aim: 4,000 to 5,000 tokens, with the lead setting as the ceiling.

Fill runs in waves: IDENTITY, HISTORY, KNOWLEDGE and RELATIONSHIPS first, then the other sections in five parts
side by side. The calls get the v13 rules word for word, except these, which don't apply to a card built in a fixed
layout: the paragraph on choosing sections by tier, "When trimming a card, cut lines, never whole sections.",
"MANNERISMS — now part of SMALL HABITS above.", the line on character-specific sections (those are yours to add),
and the other tiers' size paragraphs.

In the review every fill line has a **made up** badge, or **from the chat** when it names a message. A made-up line
skips only the "needs a quote" checks; the others still run (one event per line, date order, near-repeats, stand-in
words, the v13 checks). The saved card carries no marker. Sections that got nothing, and field labels with nothing
after them, are left out when it is saved. The card gets the normal CANON POINT stamp ("updated with the story up to
Day N - …"). **Save** creates the entry in the first lorebook that holds cards; it copies its lorebook settings from
a card already there, so it triggers like the others, and Card Slicer slices it like any card. Its log is kept, so
later updates continue from there.

(0.16.1) A made-up line the check finds a problem with comes unticked in the review, with the finding: it never
goes to the fix step or the gate, which could only give it a source or drop it. A sample line copied from the chat
is checked against the message it names. A fill request cut off at the length limit goes out again as one request
per section, and a cut-off reply keeps every complete line it wrote. When the fill step writes nothing, or some of
its requests fail, the review says so in a warning.

(0.17.1) Every line the fill step writes is the player's call: a check finding on it (made up or from the chat)
comes to the review with the line unticked, never to the fix step. A behaviour line from one day of story is fine on a
new card and in the fill step. Her own lines to your character keep their words, without "To Leon" in the tag; a made-up
line about him under another name, or an entry for him, is not written.

(0.17.2) APPEARANCE and BODY are written in a request of their own, with the scenes the character is in (what the
story shows of their looks goes in as it is) and the APPEARANCE lines of the other cards to measure against. Where the
story is silent, looks follow why the story brought them in: brought in as a match, a rival or a temptation, they are
as striking as that role needs beside the others in it. Code checks that BODY names breasts or chest, nipples, between
the legs and skin, and APPEARANCE names face, hair, eyes and height or build; what is missing goes back once.

(0.17.3) The review has **Tick all** and **Untick all** (blocked and unplaceable changes stay as they are). A numbered
IDENTITY line ("1. Nineteen years old") no longer reads as an age of one, which had left BODY and INTIMACY out. The
check's "not in the log" is never a finding on a fill line, and the fix step never drops a made-up line for having no
source. The fill step reads the game's tracker rows and notebook lines about the character.

(0.17.4) A fill block written as `<PERSONALITY>` is read. The fix step can no longer turn a new line into an edit of
the heading it goes under. A fill line whose source the fix withdrew is checked as made up. A Knows line from a notebook
line needs no message quote. BODY is checked against every item the template lists for it: nipple colour, pubic hair,
the lips (shape and colour) or the cock (cut or uncut) and balls, ass, skin, how arousal shows, how marks show.

(0.17.5) A fill line whose source names nothing the log has (an L-number past its end, "trackers") is made up. A
notebook source matches its line more loosely. For a character the story brought in as a match, a rival or a
temptation, APPEARANCE says plainly what makes them good to look at. A new card's final read starts one thinking
level lower (it ran out of room at the setting on every run).

(0.17.6) Cheaper, and keeps more. Made-up lines skip the check against the log (code checks still run on them). A
soft problem on a made-up line (too long, retells an event, says the same as another line, from one occasion, speech
not quoted) is shown in the review and the line stays ticked; only hard problems (stand-in words, quotes not in the
chat, clock times, the template's rules) go to the fix step. Each fill request gets the template's general rules, its
own sections' paragraphs and the final checks, word for word, not the other sections' paragraphs. The fix step and the
final read, on updates too, think one level below the update setting.

(0.18.1) Fewer good changes lost on updates. A source may quote what it rests on directly, whatever it calls it: a
scene's message by its number with its words in quotes (the words may be in the message two either side of the one
named), or a notebook line or tracker row by its words. A year the story's dates run through (January 1148 in a
winter from December 1147 to March 1148) no longer counts as a detail the source lacks. A change that only cuts a
clause from one of your original lines, with a source, comes to the review unticked with a warning, instead of being
dropped: you decide whether the story shows the words are no longer true. Days the chat no longer has messages for
(only summary lines in the log) can't back a change: the update calls are told which days they are, a change that
rests only on them is dropped before the check instead of failing two fix rounds, and his stances from those days
aren't asked for (they are listed apart in the review, for adding by hand). The log step has more room for thinking.

### Sections a card lacks

(0.16.0) When an existing card has no heading at all for a section its tier has, the update creates it, in the
template's order and the card's own heading style, and the fill step writes it like on a new card, fitting the rest
of the card (BODY and INTIMACY included for adults). Everything else on an existing card stays as strict as before:
every new or changed line needs its source, and nothing is made up in a section that already has content. A created
section that got nothing is left out when the card is saved.

### The v13 checks

(0.16.0) Whole-card checks for the v13 rules: quotes in LIMITS, PERSONALITY, INTIMACY and the Now, Wants, Hides and
Speech lines; "always", "every time" and the like in SMALL HABITS; "cutting", "witty", "one-liner" and the like outside speech;
dashes in speech and LIMITS lines. Like every whole-card check, they fix only lines the Updater wrote. A line from
your stored original is listed in the review and never changed.

## Cost (0.18.0): the prompt cache

Every request of a card's run (after the log) starts with the same shared context: the log, the story days, the
notebook lines, the tracker rows, the scenes and, when sections are filled, the card template. A request's own text
points to it instead of repeating it. The first request after it is set goes alone and the others follow its first
token, and the whole run stays on the provider that served its first request (any other only if that one fails), so
the provider's prompt cache serves the shared part at its cache price. The run report shows "(N cached)" on each
request. Only the direct endpoint does this; a connection profile or the chat's connection gets each request whole.

A new card's fill is 3 requests: the facts; who they are (personality to intimacy, one writer for all of them, so
nothing is told twice); and looks. A fix request that only mends flagged changes gets a short core of rules (each
problem names its own); stale lines, notebook lines, stances and rule-breaking card lines keep the whole rule book.

## Cost (0.17.0)

Requests send less of the same thing again:
- The rewrite of how they are with your character goes out as one request for the entry's Now, Wants, Hides and
  Speech, and one per four other lines that name him, instead of one per line; the scenes go out once per group. A
  group cut off at the length limit goes out again one line per request. Its fix round is grouped the same way.
- With more than one part, each part of the check, the check of the fixes and the fix sees the card cut to the
  sections (or relationship entries) its own changes touch and the lines they are read against, its own changes in
  full, and every other change in one short line. The check part that also reads the notebook, and the fix parts for
  stale lines, notebook lines and stances, keep the whole card.
- The fill step gets about 3,000 tokens of the lorebook's world entries instead of 6,000.

## The GM's Notebook

If the latest reply has a notebook in its state block, every **[R]** row that names the character goes to the update
as its own list (not as background tracker rows), because a chat preset may delete those rows once the cards they
name are stamped past their day. After that, the card is the only record. [T] rows and rows marked Untrue stay
tracker rows.

Each row where the character tells, is told, sees, overhears, finds out or knows something, and that the card doesn't
hold yet, becomes a change: what your persona told them in the **Knows** list of their entry for you, where you stand
in its **Now** line, what they told you in its Shared history, anything else they learned in KNOWLEDGE or the entry for
the person it's about, and a secret in SECRETS with who knows it and who it's kept from ("she has told no one"). A row
that only mentions the character as what others talk about is left alone.

The notebook counts as a source in every step, like the log, so a change taken from it is never marked "not in the
log". The check lists any row the card still doesn't hold, the fix step adds it, and while one is still missing (or
the check didn't run) the CANON POINT stamp comes unticked, so the preset doesn't delete it. A card without a CANON
POINT section gets one, before its first section, with the "updated with the story up to …" line.

The entry for your persona keeps a **Knows** list of what the character has learned about you: your past, family,
habits, plans and what you told them about others, one short item each, with who told them when it wasn't you.
Items are only removed when the story has made them untrue, and Tighten shortens them but never drops one.

Lists in a relationship entry (Knows, Shared history) keep their label once, as a heading line, with each item under
it as a plain indented line. When an entry has no Knows section yet, the first change creates the "- Knows:" heading.
A new line that repeats the label ("- Knows: …") is put under the entry's block as a plain item, after its last line,
also when the model writes it the other way. Notebook rows the check finds missing come back as one change per block.

## What it writes

- Only lasting changes: relationships, where they live and work, what they now know, secrets that came out,
  goals, people who came into or left their life, lasting changes to how they look. Never a passing mood,
  where they are right now or plans for the day.
- Only what that character knows: events they were there for or were told about.
- Everything between the character and your persona goes in their entry for you under RELATIONSHIPS.
- Existing lines are never rewritten as a whole section; a long line is changed by quoting only the words that
  change, so the rest of the line stays word for word.
- A new fact replaces the old one it ends (moving out ends "keep the apartment"; "not the one I'm waiting for" ends
  "wants her back"), rather than sitting next to it.
- A lasting change in how the character talks, copes or behaves with one person goes in that person's entry. A
  general line it contradicts gets a sentence of its own about that person ("With Leon, since Day 7 - Friday 23
  May, she cries in front of him."), replacing any earlier words about them. Never a clause joined on with a comma
  or a semicolon.
- The latest word wins. Within a scene, a later order or answer replaces an earlier one, and an order given for
  one scene ("no talking" during sex) is not stored as a standing rule unless the story makes it one.
- Now, Wants, Hides and Speech say how things stand today, in two to five plain sentences. To change one, the
  whole line is rewritten from how the newest scene ended: never a clause added to the end, never a chain of
  "since Day 6 …; since Day 7 …". An event goes in Shared history, dated, and in one behaviour line only if it
  changes how they act from now on; those lines never retell it.
- A plan or a date set for later stays a dated plan in Shared history. It becomes an event only where a later scene
  shows it happen, and a habit only where the story shows it on more than one day. One act is history, not
  behaviour, unless the character says it's theirs ("always", "I like it when").
- What a character thinks, guesses, suspects or jokes is not a fact. A suspicion is written as one, or as a
  question in their own words; a joke said once stays that day's words. The game's thought rows are not sent to
  the update at all. Every new trait or behaviour line needs a log line that shows it.
- A Shared history line says what happened and what was said, never how the character took it as a trait
  ("without performing hurt", "as always"). A line that records what someone said quotes their key words exactly,
  from the log, and never rewords their reason or adds to it. A new history line with "said", "told", "gave him
  why" and the like but no quote is flagged, and so is any quote in a new line that isn't in the story (a stutter
  or an ellipsis left out is fine; words added are not). Framed phone texts count as story.
- Contacts are counted by occasion, never by message bubble: "texted him on Day 32 and Day 33", never "five times"
  or "has not stopped since".
- Where your persona stands with the character and the terms he set (what he will and won't do, what he is or
  isn't jealous of, his rules for the two of them) always go in the Knows list of their entry for you, dated, even
  when said in passing, and stay until he takes them back on screen. Knows holds only what they learned about you;
  what they told you about themselves is Shared history. The log writes each one as a "Stance:" line in his own
  words, and the Knows item quotes them: `"his words" (him, Day 39 - …)`. Code checks that every stance in the log
  is on the card: a missing one goes to the fix step, which must add it, and if it's still missing it's listed at
  the top of the review and the canon point comes unticked (stamping lets the chat preset drop it from its
  notebook). The fix step can't drop a stance: one it tries to drop stays in the review, unticked, with its reason.
- Shared history keeps the beats later scenes call back to and the ones that changed where the two stand (about
  five). When one is added, older lines nothing later refers to go, and the reason says so; what was learned from
  them stays under Knows.
- A number (money, a count, an age) for one thing lives on one line; other lines name the thing without it.
- A line rewritten whole keeps every clause the story hasn't contradicted word for word, punctuation included.
- A named person the character now has lasting dealings with gets their own entry under RELATIONSHIPS.
- New dated lines go in date order (by day number, calendar date and time of day); a line the model put in the
  wrong place is moved, and the review says so. New lines that different steps add after the same line are put in
  date order too, and a new line that still sits after a later date is flagged ("Out of date order").
- On a card over its size warning, every lasting fact still goes in, as short as it can be; Tighten makes room.
- When where they live or who they are with changes, the pass for lines no longer true goes through every
  section and every relationship entry for lines that still assume the old home or relationship, and tests the
  Knows lines against later scenes. When something ended or changed, code lists the lines that may rest on it
  (lines naming the person or "the X" involved, every line of GOALS, SECRETS, CONTRADICTIONS, FEARS, STANDING and
  ORDINARY DAY, and the Now, Wants and Hides lines of the relationship entries), and the pass answers each one
  with a change or the words that keep it true. Every listed line the pass didn't change, and didn't keep with a
  log line from the day of the change or later, goes to the fix step as written before the change: it is
  rewritten to how things are now, removed, or kept by quoting such a log line. One left over shows under
  **Lines that may no longer be true**.
- The check reads each new or changed line against the other lines of its entry or section, and the lines about
  that person in FEARS, SECRETS, GOALS, CONTRADICTIONS and other entries (listed under each change as AGAINST). A
  new line that can't be true with one of them is wrong unless its source quotes words showing the other ended.
- Dates are the story's named days as the chat headers write them. Words that count from a day (yesterday,
  tonight, "four days clean") are flagged.
- PERSONALITY only changes when the story shows a lasting change. Those rows are unticked by default and flagged.
- BODY only changes for something lasting on the body (a tattoo, a piercing, a scar), never marks or soreness that
  fade. INTIMACY changes when the story lastingly changes how they are in bed (a first time, something they now like
  or refuse), written as how they act and how their voice changes, never as quoted lines.
- Body parts are named by their plain word, never a stand-in: the roleplay model copies the card's wording.
- CANON POINT gets "updated with the story up to [date]" so the card doesn't claim nothing has happened since.

Warnings in yellow, about what the change itself adds (never about what the line already said). Those marked
**rule** are rule breaks: they go to the fix step with what the check found, and a change that still has one comes
unticked.

- a personality change (unticked);
- **rule:** anything involving your persona added to HISTORY or KNOWLEDGE (it belongs in their entry for you);
- a change outside the sections you ticked (unticked);
- **rule:** a clock time, words that count from a day, `[check: …]`, or a day label whose number and date don't
  match the chat headers;
- what an edit cuts from its line ("Cuts from the line: …"), or names and numbers it no longer has;
- **rule:** three or more words cut from a line of the original card, the card as it was before its first update
  in this chat ("Cuts words from the original card: …"). The entry for your persona is written in play, so it
  doesn't count. A line that ended with a full stop keeps it;
- an edit that keeps a sentence of the old line next to a new sentence with no word in common ("Joins two
  sentences that may not belong together");
- two lines in one section or relationship entry, after the ticked changes, that share most of their words, or a
  field label twice in one entry ("Knows:" twice); the review head counts them;
- a Knows item whose source tag leaves out who told them, where the other items say it. A line added to a Knows or
  Shared history list gets the indentation of the list's first item, with a note;
- **rule:** a new line over 50 words, or a line that grows a lot;
- **rule:** two changed lines of one section or entry with the same new day ("Says the Day 39 event twice in
  IDENTITY; once is enough");
- a new line that is mostly the same words as another line of the card, with that line's closest sentence;
- a line number that was off by one and was moved to the line it plainly fits, or a dated line put in date order;
- **rule:** a Now or Wants line that reads as a chain of dates;
- a stand-in for a body part anywhere in the new section ("the pink of her", "her sex", "down there").

Day labels already on the card are checked against the chat headers on every update. A label broken by 0.7.0's
date bug ("Day 1 - Saturday 17 May0 - Monday 26 May") gets a ticked change back to "Day 10 - Monday 26 May"; a
label whose number and date disagree gets an unticked change to the header label for that date.

## What the updates keep

When lines are written or condensed, props, places and logistics go first. What stays, in order: words either
person said that changed how they stand with each other, in their own words; the character's answer together with
the line it answered (never one without the other); comparisons they draw between your persona and someone else;
their stated stance on what they saw; their own summing-up of the other person or their situation; and anything
another line of the card refers back to. Shortening keeps conditions like "when" and "usually", and explicit facts
are never softened or dropped.

Secrets and knowledge: a secret counts as out only when the story shows that exact fact told or seen (crying in
front of someone doesn't tell them about an earlier time she cried), and a change to who it's hidden from has to
agree with that person's Hides line. A Knows line holds what the character found out; what they told someone is an
event. A line of wants, likes or knowledge grows: the new part is added and the old parts stay unless the story
ended them. How your persona looks or what they wear is never written into a card, since the story may have made
it up. A day gets at most two new Shared history lines of about 40 words.

Names: the log names who did what only when the story says it plainly ("unclear who" otherwise), and the update
writes `[check: …]` instead of guessing. The review flags those.

Contradictions: when the story has the character saying or doing something that contradicts a line on the card,
the update changes that line if its section is ticked, or reports it. Reports show at the top of the review under
**Lines that may no longer be true**, to fix by hand.

## How they are with you

The lines that decide how a character acts with your persona are rewritten whole, in a step of their own, after
the update: their entry for you (Now, Wants, Hides, Speech and any other field line; not the Knows and Shared
history lists), and the lines in Identity, Personality, Speech and Voice (not sample lines) and Intimacy that name
you. The other steps leave those lines alone.

This step reads the chat itself since the card was last saved (the newest 60,000 characters of the scenes the
character is in), not only the log. It writes each entry line as two to five plain sentences of how things stand
at the end of the newest scene: what they do with you, how they talk to you, what they want and hide. A line in
another section keeps every word that isn't about you, and its part about you becomes a sentence of its own.

When the character points to an earlier self ("the real me", "the girl I was at seventeen"), the step describes
that self from the card, the scenes and, for a character from a show, film or book, the source. It doesn't settle
for the label or the few words one scene used ("the soft voice").

These changes skip the check against the log, since they come from the scenes. They are not unticked just for
being longer than a patch or for touching Speech and Voice or Personality; a line over 150 words is. Turn the step
off with **Rewrite how they are with you from the chat**.

## The final read

Last, the updating model reads the whole card as it will be with the ticked changes, the new and changed lines
marked. It fixes:
- splices (two sentences joined by a comma, a clause about one person stuck on);
- lines that clash with each other (the older one changes to agree);
- leftovers from an older version;
- a fact told twice the same way;
- shorthand only someone who saw the scene would understand;
- list items indented differently.

A fix to a line a change wrote revises that change ("Tidied in the final read…"); a fix to a line already on the
card is a change of its own ("From the final read of the whole card"). It adds no facts. The `[changed]` and
`[new]` marks it reads are taken off any line a reply copies them onto, and again on save, so they never reach the
card. Turn it off with **Read the whole card at the end**.

If the model you use for updating isn't up to these two steps, set **Model for updating and tightening** to a
bigger one (GLM 5.3 instead of GLM 5.3 Flash); reading the story keeps the cheaper model.

## Sources

The model never rewrites the card. It returns edits only: add, change or remove, each with a line number and a
source quoted from the chat. Code applies them and copies every other line exactly.

Every log line ends with the message it comes from and a few words from that message, in quotes, copied letter for
letter: `(#412: "she sets the key on the counter")`, or "(summary)". Each quote is looked up in the message it
names (or the one either side), as that message was kept: the chosen reply, not its other swipes and not its state
block. A quote that isn't there gets **[quote not found]**, a line with numbers but no quote from them
**[no quote]**, a line with no number **[no source]**. None of these can back a change, and neither can a summary
line. When a run reads again from a day, it reads the messages themselves, also where a summary covers them, so
every line can quote one. Phone texts are read bubble by bubble, so a text can be quoted without the time above it.

A change that adds anything (a new line, or words the old line didn't have) needs a source line whose quoted words
are in the message it names. A change that only cuts words or puts them in the past tense needs none. A removal
quotes the message that shows the line is no longer true, or names the line that already says it. Every quote in a
new line must be in a kept message of the chat.

Every change opens with its **source**: the log lines it rests on, copied word for word (the rewrite of how they
are with you quotes the scene lines with their numbers). The review shows the source under each change; it is never
saved into the card. The code then checks each change, and anything it finds goes to the fix step and comes unticked
if it is still there:

- no source, or a source that isn't in the log;
- a Knows line from your words without your words quoted in the source;
- a behaviour line (Speech, Wants, Personality, Small Habits, Intimacy, Ordinary Day) whose source shows one day
  only, unless the character's own words say it is theirs ("I always…", "I want…");
- a number, count or time the source doesn't have;
- a Now line with a date, or that reads as a chain of events;
- a running verdict ("kept writing", "has not stopped");
- a count of messages ("seven texts") instead of the days;
- the newest event retold in more than two places outside Shared history.

A list line written without the "- " the lines around it have gets it back, with a note. The rewrite of how they
are with you gets its flagged lines back once, since the fix step works from the log.

The code can check that a quote exists, not that the line means what the quote says: the check pass compares the
line with its source for that, and you see both side by side.

## The check pass and the fix

The check reads every change, also those from the pass for lines no longer true. It reads each change's whole new
line, not only the words that changed, so a clause left standing that is no longer true is caught, and it compares
the changes with each other: two changes that state facts that disagree are both flagged.

After each draft, one more request reads every change next to the numbered card, the log and the tracker rows, and
reports:

- **Lost**: a fact the change drops although the log doesn't show it stopped being true.
- **Not in the log**: something neither the log nor the card supports (an added cause, reason or detail).
- **Wrong**: something the log or another line of the card contradicts (who did what to whom, the act, the order,
  dates, a name mix-up).
- **Said twice**: something the card or another change already says the same way. The same event told from two
  people's entries, or a secret in SECRETS and in a Hides line, is not a repeat.
- **Passing state**: a mood, where someone is right now, what they did that day.

It also reads the whole card against the log and lists lines that are no longer true and that no change covers
(a "she has none" the story has ended, a rule that was broken).

Then the fix step: the flagged changes and the outdated lines in the ticked sections go back to the updating model,
with what the check found, for up to two rounds (see **Nothing that fails is saved** below). For each flagged change it sends a corrected version, drops it, or keeps it and
says why the check is wrong; for each outdated line it sends a change. The corrected and new changes are checked
once more. The review says what happened ("Fix: 3 fixed, 1 dropped, 2 outdated lines changed"), and a change
that still has a problem comes unticked, with the problem shown. Dropped changes are listed at the bottom.
Outdated lines nothing covers, and lines in sections you didn't tick, show at the top under **Lines that may no
longer be true**.

**Checks on the whole card.** The code checks run on every line of the card as it will be saved, not only on the
lines a change writes: message counts, running verdicts ("kept writing", "has not stopped"), words that count
from a day, clock times, stand-ins for body parts (in BODY, INTIMACY and APPEARANCE), two lines of one section or
entry that say the same thing (four words in a row, two of them words of substance; names and dates don't count),
and Shared history and Knows lists out of date order (Knows by a one-day source tag). A line a change wrote gets
the problem itself. A line already on the card that fails goes to the fix step, which rewrites it; a line from the
original card is only listed, never rewritten, so the author's words stay as they are. Whatever is left shows at
the top of the review under **Lines already on the card that break a rule**.

Also checked on the whole card (0.13.0): a Now line with a date, and a trait or habit built from one occasion
("since he pinned her hands once") in PERSONALITY, INTIMACY, SPEECH, SMALL HABITS, ORDINARY DAY, LIKES, COPING and
the Speech, Wants, Now and Hides lines of an entry. A Knows item without a source tag goes in order by the one day
it names. A numbered line keeps its number when a change rewrites it. A sentence a change joins onto a kept one it
has nothing to do with is a problem.

If the card's stored original already carries an update stamp (a card put back by hand used to become the
original), which lines are the author's isn't known, and the whole-card checks fix every line; the review says so.
A card put back by hand as one of its kept versions now counts as a restore, and the original stays the author's.

**Nothing that fails is saved** (0.13.0). After the check, everything that fails a check (the code's or the check
step's) goes to the fix step; what still fails after the fix goes back once more, in a second and last round. Then
the gate: a change that still fails is dropped, so its line stays as it was (listed under "Dropped after the
check"); a line already on the card that still breaks a rule is removed (or moved, if all it breaks is date order);
a stale line the check found that no round fixed or kept is removed. The gate runs again after the final read and
the cuts: a change the final read revised that now fails goes back to its version from before. In the review, a
change that fails is **Blocked** and can't be ticked; a removal by the gate can't be unticked, but you can rewrite
the line in its box, and your version is checked and saved if it passes. Save is blocked while anything ticked
fails. Lines written before a change that the fix step neither rewrote nor showed to still hold are listed, not
removed: they were never shown to fail. A change outside the ticked sections, or in PERSONALITY, comes ticked when
it only cuts or puts words in the past tense.

**0.14.0.** The gate never deletes a whole old line: it cuts the words a check flags (a date, a count, "once" with
the part of the line it sits in) and keeps the rest; if what is left still fails, the line stays as it was and is
listed. A fix of a line that breaks a rule changes only the words that break it. Shared history gives what was said
in quotes, never "saying … that …" in other words. A Knows item from his words holds only his words, quoted, and the
date, one line per item, and his stances count only when they are in Knows. Keeping a line with a log line needs a
log line about that line. A change to a line that rests on something that ended is read clause by clause by the
check.

**Speed (0.14.0).** Each step's thinking is leashed (what it decides, when it is done, what it leaves to the code)
and capped. A reply cut off at the length limit is never sent again unchanged: a part of the story is read in two
halves, any other step thinks one level lower. The pass for lines no longer true and the rewrite of how they are
with you go out side by side, and so do the final read and the cuts; ticked cards are drafted side by side too
(**Cards drafted at the same time**, 3 by default). With OpenRouter, **fastest provider first** sends
`provider.sort: throughput` (on by default; Extra body parameters can add an ignore list).

**0.15.0.** The update goes out as up to three calls side by side (the entry for your persona, the other
relationship entries, the rest of the card), each seeing only the lines it may change; lines the rewrite of how
they are with you owns are left out. It goes through the log once and writes each change as it decides it. The log
lines are numbered and a change names its source by number (L12); code checks the quote. A line made untrue gets
its clause cut or put in the past tense, never the event restated. Size is only the cut step's work. The pass for
lines no longer true gets only the lines that name what ended, nothing else of the card; an "unsure" leaves the line
as it is, listed. **Test mode** caps every request at 8,000 tokens and stops the run at the first cap hit, showing
the end of that step's thinking.

**Save run report** writes the time and tokens of each request, the card as it will be saved, every change with whether it is ticked, blocked or
dropped and why, the log lines used and every model reply to a text file.

Turn these off with **Check each draft** and **Fix what the check finds**. Tighten drafts get the check without
the fix; Tighten rewrites sections whole and isn't part of an update.

## Size and Tighten

Anything involving your persona lives only in their entry for you, even when other people were there; an event
with another person who has an entry goes in that person's entry; HISTORY only gets life changes and events with
nobody who has an entry.

A card's tier is the one its first lines name ("— Lead character"),
or else comes from its size before its first update in this chat: up to about 900 tokens minor (warning at 700),
up to about 2,300 supporting (warning at 1,800), anything larger lead, with the warning at **Lead card warning at**
(7,000 tokens by default; the template's 5,000 for a lead is a minimum, not a ceiling; 0 turns it off). The list
and the review show the card against its warning size, and the review also warns when the entry for your persona
passes **Persona entry warning at** (30% of the card's limit by default). The entry is the RELATIONSHIPS heading
that starts with your persona's name, whatever follows in brackets; when none is found, the review says so.

**Cuts when a warning fires.** When the card with the ticked changes is over its warning, or the entry for your
persona over its share, the update cuts what nothing needs. Code picks the candidates: lines already on the card,
added in play (your persona's entry counts as added in play), never from the original card, never Knows items,
stances, sample lines or lines this run wrote, that are either a history beat no other line of the card refers to
and no later log line calls back to (its quoted words or its event), or a line nearly all of whose words of
substance are in one line of another section (not SECRETS or CONTRADICTIONS, which name facts from another angle
on purpose). One request chooses among them and, for a repeat, quotes the line that keeps the fact; it never cuts a
line that holds something no other line has. Code checks each cut, and the ones that hold up come ticked, marked
"Cut for size", until the card is under. Updates are told the card's size and
that limit: an update may not take a card over it, and a card that is already over still gets every lasting fact,
as short as it can be. They
also say each thing once (anything with your persona only in the entry for you, events in HISTORY, Knowledge only
what isn't already an event) and write one event per line, as one plain sentence.

**Tighten ticked cards** is for a card that has grown too long. It only works on lines that updates added: lines
from the card as it was before its first update in this chat stay word for word. It cuts repeats across sections,
splits crammed lines, rewrites shorthand as plain sentences and keeps each Shared history to the events that
matter most. A change to an original line is flagged and left unticked. Each card's size is shown in the list,
and the review shows the size before and after the ticked changes.

Your persona's own entry under RELATIONSHIPS is written in play, so Tighten always treats all of it as added
lines, even on a card you edited by hand: its Shared history is cut to the turning points (at most eight dated
lines), and its Now and Wants lines to how things stand today.

If a card is changed outside Card Updater after it last saved it (by hand, or in another chat), the next run
notices and takes the current text as the card's original, so Tighten leaves those edits alone. Cards updated
before version 0.4.1 count as changed once.

**Tighten: also condense the original card** lets Tighten work on the original lines too: repeats, and old backstory
down to one line per period of the character's life, cutting episodes with side characters who never come up now.
Every change to an original line still arrives flagged and unticked.

## Versions

Every save keeps the card's previous text in the chat file (the last five per card). **Versions…** lists them;
**Restore** puts one back and keeps the version it replaced too (listed as "Before the restore on …"). The next
update of a restored card reads the story again from its stamped day. If a card was changed after it was drafted,
saving is refused so nothing is overwritten; draft it again.

## Development

`npm test` runs the logic tests (Node 20 or later).
