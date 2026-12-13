# Card Updater 0.12.0: the plan

For issues 23–31 in `card_updater_issues.md` (run of 13 Dec 2026, Jules to Day 39). Nothing scenario-specific; examples are generic.

The lesson behind it: prompt rules alone don't hold with GLM. Making it quote the source before it writes is what works, and code checks what can be checked mechanically.

## A. Sources first

### A1. Log lines carry their message numbers and the exact words (23, 31)

**Log step, FORMAT.** The line format becomes:
> - [story date as the story writes it, or "undated"]: what happened. Present: who was there. (#message numbers)

New lines:
> - End every line with the numbers of the messages it comes from, as the story part gives them ("(#412)", "(#412, #415)"). A line taken from a summary, which has no numbers, ends "(summary)".
> - Words someone said go in quotes exactly as the message has them, never reworded inside the quotes. What {user} said is logged as his words, in quotes, not as what they mean. An order or a remark about the conversation ("leave her out of this") is not a fact about the person it names.

**Code, after the log step:**
- Each quote in a log line is looked up in the messages the line cites. Case, punctuation and curly quotes are ignored. A line marked "(summary)" is checked against the summary text instead.
- A quote that isn't found gets " [quote not found]" added to the line. Every later step sees the mark, and the log panel shows it.
- A line with no number and no "(summary)" gets " [no source]".

### A2. Every change quotes its source first (23–27, 31)

**Change format** (update, fix and sweep). Each `<change>` opens with `<source>`, before `<find>` and `<new>`:
> `<source>the log lines this change rests on, copied word for word with their numbers</source>`

`<reason>` stays for removals and for what a source can't show (why a line goes, which line already says it).

**Update rules, HOW TO WRITE A CHANGE.** New first lines:
> - Write the `<source>` first: copy the log lines the change rests on, word for word, with their message numbers. Then write the line from them and nothing else. A change you can't give a source for is not made.
> - A Knows line about {user} that comes from his words quotes his words in the source, and says what his words say: no more, and nothing else.
> - A behaviour line (Speech, Wants, PERSONALITY, SMALL HABITS, INTIMACY, ORDINARY DAY) needs log lines from two different days in its source, or the character's own words saying it is theirs ("I always…", "I want…", "that's how I am").

**Rewrite step** (how they are with {user}). It uses the same `<source>` first, quoting scene lines with their [#numbers] instead of log lines, and the same two rules. Its line "A date only where a change began (…), never a chain of dates" becomes:
> Now carries no date. In the other fields, a date only where a change began ("since Day 9 - Sunday 25 May"), never a chain of dates.

The final read is exempt, since it adds no facts.

**Ops check.** It gets each change's source. WRONG adds:
> a line that says more than, or something other than, what its source says: compare the line with the quoted words, not with what you remember of the story (an order about the conversation written as a fact about the person it names; a count, a time or a plan the source doesn't have).

**Code, after the changes are placed.** Each of these is a problem: it goes to the fix step, and the change comes unticked if it's still there.
1. An add or edit with no `<source>`: "No source quoted."
2. A source line that isn't in the log (in the rewrite step, not in the scenes): "Source not in the log: '…'".
3. A Knows item whose tag names {user} as the teller ("(him, …)" or his name), where the source has no quote found in one of his own messages: "A Knows line from his words needs his words quoted."
4. A behaviour line (labels as above) whose source lines all have one date, with no quote of the character's own words that has I, I'm or me plus always, never, every time, whenever, want, like, love, hate or that's how: "From one day only (Day 39). Needs a second day, or her own words saying it's hers."
5. A number, count or time in the new text (digits, one to twelve, noon, midnight, clock times) that is in neither its source nor the old line: "'eight' isn't in its source."

**Review.** Each change shows its source under it, in grey ("Source: …"). Sources are never written into the card.

## B. Code checks

| # | Check | What happens |
|---|---|---|
| 24 | For each Shared history line this update adds, a line changed outside Shared history counts as retelling it when it names the history line's date, or shares three or more content words with it (names and small words left out; words that start with the same five letters count as one). When one event is retold in more than two sections, each retelling change gets: "Retells the Day 39 event, also in IDENTITY, STANDING, …: say it in Shared history and at most one behaviour line." | Problem: fix step, then unticked |
| 25 | A Now line with a date (Day N, a weekday with a date, a month and a day): "Now has a date; dates go in Shared history." A Now line with two or more sentences whose verb is in the past (…ed, has or had plus a past form, or a list of common past forms): "Now reads as a chain of events." Any changed line outside Shared history with a running verdict ("kept …ing", "keeps …ing", "has not stopped", "never stopped", "won't stop"): "Running verdict: write what happened, dated, in Shared history." | Problem: fix step, then unticked |
| 27 | A count before texts, messages, calls, voicemails or DMs (digits, number words, "several", "a dozen"): "Counts messages; write the days instead ('texted him on Day 32 and Day 33')." | Problem: fix step |
| 29 | A changed, added or final-read line in a block whose other lines at the same indent all start with "- " gets the "- " and that indent put on, with a note. The final read is the likely cause, since it splits joined sentences into separate lines. | Fixed automatically, with a note |
| 30a | When the entry for {user} can't be found by its heading, the size line says so: "Couldn't find the entry for {user}; its size wasn't checked." | Shown |
| 30b | When that entry is over its share, the review lists its Shared history lines that share no content word with any other line of the card, as unticked removals ("nothing else on the card refers to this"). | Unticked suggestions |
| 28 | No reliable code check. Final read, FIND, new item: "A sentence that doesn't read: two phrases run together so it no longer says anything ('she admitted the honest word for it is true'). Rewrite it from the card's other lines, or cut it." | Prompt |

## C. Limits

- Code can check that a quote exists, but not that the line means what the quote means. For 23, that is the check model's comparison, plus the source shown next to the Knows line in the review.
- Replies get longer, since every change carries its source.

## D. Release

- Version 0.12.0. New tests for every check above; the existing tests still pass.
- Test: re-run the same Jules update to Day 39 and go through 23–31.
- Pushed on Andreas's go.

## Open questions

1. Size warnings (30). By the code, the card warning should have shown: about 8,800 tokens by its count, against a 7,000 limit. The entry warning only shows when the entry is found by its heading, and a heading line over 120 characters, or one that isn't capitals before the bracket, isn't found. Did "Over the lead card warning…" show under Card size? And what does Jules's LEON heading line read now?
2. Behaviour lines. Should the rule cover only Speech, Wants and PERSONALITY, or also INTIMACY, SMALL HABITS and ORDINARY DAY? Issue 9 was in INTIMACY.

## As built (differences from the plan above)

- **Answers to the open questions (Andreas, 13 Dec).** The persona entry is matched by the persona's name at the
  start of a RELATIONSHIPS heading, whatever follows in brackets, also when the heading is too long for an ordinary
  heading; when none is found, the size line says so. The one-day rule covers Speech, Wants, PERSONALITY, INTIMACY,
  SMALL HABITS and ORDINARY DAY (and the LIKES AND WANTS section), only for lines written from play: an edit that
  adds fewer than three new words of substance isn't checked, and lines still as the original card wrote them never
  are. The character's own words saying it is theirs still count as enough.
- **The rewrite of how they are with you** works from the scenes, so the fix step (which works from the log) can't
  correct it. Its lines that break a code check go back to the rewrite step once, with what the code found; if that
  call fails, the first rewrite is kept and comes unticked.
- **What a source may quote:** the log, the notebook lines, the tracker rows and the update's own "what is true now"
  lines (the pass for lines no longer true quotes those).
- **Retold events** count lines written by this update only, outside Shared history; the final read and day-label
  fixes don't count.
- **Read the story again since the ticked cards were last saved:** a new option. It reads the story from the message
  where each card was last saved and reads its unsaved log lines again, so an update you didn't save can be redone
  with message numbers and checked quotes. Without it, a re-run would reuse the log lines already read.
- **Bullets:** put back on lines the update and the final read write; the final read is also told to keep a split
  splice on one line.
- Tests: 111 (11 new).
