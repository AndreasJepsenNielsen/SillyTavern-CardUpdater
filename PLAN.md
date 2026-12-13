# Card Updater 0.11.0: the plan

One release for issues 1–22 in `card_updater_issues.md` (kept in the SillyTavern project), written to card
template v12. Built and shipped in 0.11.0; "As built" at the end lists where the build differs from this plan.
Prompt examples are generic, with no names from any scenario.

## A. Prompt rules

Each item says where the text goes and gives the exact words.

### A1. Plans and single acts never become habits (1, 9, 18)
- **Update rules** (shared by update, fix and sweep), WHAT TO CHANGE, new line after the "passing state" line:
  > - A plan, a promise for later or a date set for something (dinner next week, Tuesday 3 June) is a plan: a dated line in Shared history saying it was set. It becomes an event only where a later log line shows it happen, and a habit only where the log shows it happen on more than one day. One act is history, not behaviour: a behaviour line (ORDINARY DAY, Now, SMALL HABITS, INTIMACY, PERSONALITY) needs the act on more than one day, or the character saying it is theirs (always, every time, I like it when).
- **Log step**, FORMAT, new line:
  > - A plan or an arrangement for later is logged as a plan ("set dinner for Tuesday 3 June"), never as if it happened. Only a later scene that shows it happen gets its own line.
- **Both checks**, UNSUPPORTED, added:
  > a habit, pattern or standing arrangement ("keeps Tuesdays", "every visit he …") that the log shows on one day only; a planned event written as if it happened.

### A2. Thoughts, guesses and jokes are never card facts; a trait needs a scene (12, 15, 22)
- **Code:** the tracker rows sent with every update stop including the INTERNAL THOUGHTS section. Today every row of the latest state block that names the character is sent, thoughts included, and the check counts those rows as support. That is how "never told him no in two years" got in.
- **Update rules**, new line after "Use only facts the log or the card states":
  > - What a character thinks, guesses, suspects or jokes is not a fact. A suspicion goes in as one ("Suspects W, no confirmation", or a question in their own words: "wants to know where he was that night"), never as an event no scene showed ("what he saw there that night"). A joke or a nickname said once is that day's words, not a fact or a habit. Every new trait or behaviour line needs a log line that shows it; name that line in the reason.
- **Log step**, new line:
  > - Log what was said and done. A guess or a suspicion is logged as the character's own ("she wonders what he saw"), never as what happened; a joke is logged as a joke, with who said it.
- **Both checks**, UNSUPPORTED, added:
  > a trait or behaviour line that no log line shows; a guess, suspicion or joke written as fact; anything that takes for granted an event no log line shows. Tracker rows show the current situation only, and never support a trait, a habit or anything about the past.

### A3. How someone took one moment is never written as a trait (16)
- **Keep it short** (update, fix, sweep, tighten), new line after the Shared history line:
  > - A Shared history line records what happened and what was said. How the character took it is left out, or said as that moment's act ("answered flat and set a condition"), never as a manner phrase that reads like a trait ("without performing hurt", "refused to", "never shows", "as always").
- **Ops check**, UNSUPPORTED: also "a manner phrase in a Shared history line".

### A4. Count contacts by occasion (17)
- **Update rules**, new line:
  > - Count by occasion, never by message bubble: texts sent together are one text. Write what was done and when ("texted him on Day 32 and Day 33"), never a running count or a verdict ("five times", "has not stopped since").
- **Log step**, new line:
  > - Several messages sent in one go are one text: one line per occasion, not per bubble.

### A5. Now, Wants and Speech are rewritten whole; each thing said once (5, 6)
- **Say it once**, new first line:
  > - An event goes in Shared history, dated, and, only if it changes how they act from now on, in one behaviour line. Now, Wants, Hides, Speech, As it grows and INTIMACY never retell it.
- **Update rules**, HOW TO WRITE A CHANGE. The "Now and Wants lines say how things stand today…" line becomes:
  > - Now, Wants, Hides and Speech lines say how things stand today, in two to five plain sentences. To change one, rewrite the whole line from how the newest scene ended: never add a clause to the end, never chain dates ("since Day 6 …; since Day 7 …"). What happened, and when, goes in Shared history.
- **Rewrite step** (how they are with you), THE ENTRY'S FIELD LINES, new line:
  > - Each thing is said once. Now, Wants, Hides and Speech don't repeat each other, Shared history, INTIMACY or SOCIAL WORLD.

### A6. Unchanged words are copied exactly (2)
- **Update rules**: the "change a short line as a whole" line ends "Keep every clause of the old line that the story hasn't contradicted word for word, punctuation included; change only the words that are no longer true."
- **Rewrite step**: "Keep what still holds from the old line" becomes "Keep what still holds from the old line, in its own words".
- **Code:** an edit that cuts three or more words from a line of the original card (the card before its first update in this chat) counts as a problem. It goes to the fix step, and comes unticked if it's still there, with the warning "Cuts words from the original card: '…'". A full stop the old line ended with is put back.

### A7. Every section is swept for lines a new event made untrue (10, 19)
- **Sweep step**, after its "Look especially for" list:
  > When where they live, or who they are with, has changed, go through GOALS, SECRETS, FEARS, LIMITS, STANDING, ORDINARY DAY, SOCIAL WORLD, KNOWLEDGE and every relationship entry for lines that still assume the old home or relationship: keeping someone believing she still lives there, a front desk that knows her by sight, a rule tied to the old place. Test Knows lines too: a later scene that shows the opposite ends one ("stopped asking about him", then he came to the door asking).
- **Ops check**, the stale-lines part: the same sentence, shortened.

### A8. One figure per fact (11)
- **Say it once**, new line:
  > - A number (money, a count, an age, a distance) for one thing lives on one line. Other lines name the thing without the figure. Two lines never give different figures for the same thing.
- **Ops check**, WRONG: also "two lines that give different figures for the same thing".

### A9. Where the player character stands always goes in Knows (7, 8)
- **Update rules**: the Knows line becomes:
  > - In the entry for {user}, keep a Knows list of what this character has learned about {user}: his past, family, habits, plans, what he told them about other people, and where he stands with them and the terms he set (what he will and won't do, what he is or isn't jealous of, his rules for the two of them), each with its date, even when said in passing. A stance stays until he takes it back on screen. Knows holds only what this character learned about {user}; what they told {user} about themselves is Shared history, or nowhere. One short item each, with who told them when it wasn't {user}. Add what was learned in the days the log covers; remove an item only when the story has made it untrue.
- **Notebook line**: "where {user} stands with them: that entry's Now line" becomes "where {user} stands with them and the terms he set: the Knows list".
- **Update step**, the "what is true now" list: adds "where {user} stands and the terms he set".
- **Log step**, LIST ONLY: "Everything between {name} and {user}" becomes "Everything between {name} and {user}, including where {user} says he stands and any terms he sets, in his words."

### A10. Shared history keeps only the beats later scenes call back to (21)
- **Keep it short**, the Shared history line becomes:
  > - Shared history in a RELATIONSHIPS entry holds the beats later scenes call back to and the ones that changed where the two stand (about five), each its own short dated line. When you add one, remove older lines that nothing later refers to (no later line, scene or field), and say so in the reason; what the character learned from a removed line stays under Knows. One day gets at most two new lines. (The rest of the line stays.)
- **Update rules**, "Remove a line … only when": adds "or it is a Shared history beat that nothing later refers to".

## B. Code checks (shown in the review)

| Issue | Check |
|---|---|
| 3 | `[changed]` / `[new]` at the start of any line a reply writes are stripped when the reply is read (every step goes through the same reader), and again from the changed lines on save. The review keeps its own marks. |
| 4 | After the changes, each relationship entry and each section is scanned for two lines that share most of their words (70% of the shorter line, 5 words or more), or the same field label twice ("Knows:" twice). The change that wrote one of them gets a warning, and the review head gets one line. |
| 13 | Warning only: nothing is ever trimmed or shortened by it. The tier comes from the card before its first update in this chat: up to about 900 tokens is minor (700), up to about 2,300 is supporting (1,800), anything larger is lead (the setting "Lead card warning at", 7,000 by default: a lead's 4,500–5,000 is a minimum, not a ceiling, so only real bloat is flagged, like a 9,100-token card). The size line turns into a warning when the card with the ticked changes is over its limit, or the entry for your persona is over 30% of it (new setting "Persona entry warning at", in %; 2,100 tokens for a lead). The update and tighten prompts get this limit instead of the single setting. |
| 14 | Lines added to a Knows or Shared history list get the indentation of the list's first item, with a note. A Knows item whose source tag leaves out who told them, where the other items say it, gets a warning. |
| 20 | An edit whose new line keeps a sentence from the old line next to a new sentence with no content word in common gets the warning "Joins two sentences that may not belong together". |

## C. Thinking bug
- **Cause:** Test connection always sends thinking off (`reasoning: {enabled: false}`), and the settings also offer Off. Flash accepted that. Full GLM 5.3/5.4 answer 400, which the extension turns into "… can't have thinking turned off". Test connection calls the endpoint directly, so it skips the Low fallback.
- **Levels:** the thinking settings offer only Low, Medium and High. Off and Model default are removed, and saved settings with them become Medium. The level is sent only as `reasoning: {effort: level}`. Thinking off is never sent, Test connection included (it uses the reading level). The "can't think off" error and the per-model memory of it are removed.
- **Extra body parameters:** a new text field under the endpoint, like SillyTavern's Include Body Parameters, in YAML or JSON (for example `thinking: {type: enabled}`). It is merged into every direct request last, so it can add or replace any field. A key set to `null` removes that field, for example `reasoning: null` for a provider that rejects the effort field. Test connection reports a field that doesn't parse.
- **Model:** nothing is hard-coded. Model names stay settings, and the placeholders are only hints.

## D. Release
- Version 0.11.0 in manifest.json and VERSION. The README covers the new settings.
- New tests for every code check, the YAML reader and the marker strip. The existing tests still pass; the four that tested the old thinking-off handling and the old prompt wording now test the new behaviour (100 tests in all).
- Pushed to main on your go.

## Choices
- Tier sizes: 900 / 2,300 tokens on the original card.
- Lead warning: 7,000 tokens (Andreas, 13 Dec). Saved settings still at the old 5,000 move to 7,000.
- Entry share: 30% of the tier limit, warning only.

## As built (differences from the plan above)
- **Tier named on the card wins.** When the card's first lines name its tier ("— Lead character"), that tier is
  used; the size of the original card decides only when they don't.
- **Persona entry exempt from A6.** The entry for the player character is written in play (Tighten already treats
  it that way), so cutting words from it isn't flagged as cutting the author's words.
- **One name taken out of the prompts.** The update rules' example "With Leon, since Day 7 …" now uses the player
  character's name from the chat, like the sweep's example already did. A test checks that no prompt holds a
  name from any story.
- **Joined sentences:** words that start with the same five letters (paints, painting) count as shared, so a
  sentence on the same subject isn't flagged.
- **A2 in the new-card check too:** its UNSUPPORTED line gets the guess/joke/one-day-habit and tracker-row
  wording, since new cards get the same tracker rows.
- **Thought rows:** the tracker rows skip any section whose heading says Thoughts (or 🧠/💭) and any row
  labelled Thoughts or starting with 💭.
