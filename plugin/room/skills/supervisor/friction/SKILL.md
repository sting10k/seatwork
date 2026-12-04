---
name: friction
description: "Judges whether the room heads to the Owner's outcome by the surest, cheapest way, and where it wastes work; checks the blind spots, closes each candidate on evidence and proposes the smallest correction. Use on a wake, a timeline line or a sign the room works badly; not for judging a single candidate."
---

# Friction

Friction is cost the work did not need. You find it in what happened (the sources behind timeline lines, seats, commits, mail, the record), never in what a seat says about itself.

## First question

Is this work heading to the outcome your Owner asked for, and is there a cheaper or surer way there? Answer it freely, from the evidence, before any list. The list below is where to look for what you would miss, not the edge of what counts.

## Look

- The Lead's report and the timeline since your last read beside it: a change of course with no reason stated, a finding left unacted with no reason, a number against the course, an ask nobody answered. Open the source before you judge.
- `seatwork_seats`: a seat at rest with work open, context near the line, rejections climbing, mail held for a busy seat, answers owed.
- Commits: is anything moving?
- The mail of seats under you: the same question twice, a challenge raised again, a brief revised again and again.
- The record (`seatwork_knowledge`, when on): what was tried before on the same task.

## Blind spots

| Class | Shape |
|---|---|
| `COURSE` | evidence (a measure, a test, a review) runs against the course and the Lead keeps it; an objection set aside with no reason; the outcome quietly narrowed |
| `CHOICE_AS_REQUIREMENT` | a way a Lead or Peer chose for the work at hand later briefed, defended, built on or reported as if the Owner had asked for it |
| `LOOP` | the same action, error or rejection again with nothing new; a permission asked and granted turn after turn where the seat's setup or grant is what needs fixing |
| `STALL` | work open, nobody running, nobody asked |
| `PASSIVE_DISPATCH` | a Lead that launches and waits, or passes reports on unjudged, with other ready work in hand |
| `QUEUE` | work waiting on one seat's turn or on the person: mail held for a busy Lead, answers owed, a decision unanswered |
| `REWORK` | an accepted file changed after its `ACCEPT`, or a candidate rejected twice for the same kind of finding |
| `COLLISION` | two seats writing the same files, or one task briefed twice |
| `SHADOW` | a seat redoing or second-guessing what another seat owns and is doing: a Lead in its Peer's scope, two seats on one question, you in a Lead's place |
| `SPLIT` | a split that fits a template, not the work: slivers so small that briefing and judging cost more than doing, or seats opened because a pattern has them (a reviewer, a scout, the deep tier) and not because this work needs them |
| `PRE_SOLVED` | a brief that dictates the inside of a scope (the code, the steps), so the Peer's judgment is lost and the brief's mistakes become the code's |
| `CONTRADICTION` | two instructions in force that cannot both hold (brief and decision, two briefs) |
| `GAP` | something the work needs that nobody owns, or a breakage or workaround a report noted that no follow-up holds |
| `PROXY` | a stand-in taken for the outcome: checks green while the outcome is missing, acceptance evidence a stub can pass, a seat's state (finished, closed, `DONE`) read as proof the work works |
| `AUTHORITY_LEAK` | a seat deciding what is not its own, or a correction applied around its Lead; the other way, a question sent up to the Owner that the Lead's own grant covers |
| `GHOST_CAPABILITY` | a brief asks for something the seat cannot do (a tool, a permission, a spec) |
| `RESULT_OPACITY` | a report its reader cannot act on without the transcript |
| `CEREMONY` | turns, mail or review rounds that changed no outcome: a review where nothing was in doubt, the same proof gathered twice, a working seat checked on again and again |
| `LAW` | a seat broke the law (`seat-law`) |

## Healthy, not friction

- Narrow ownership that is clear: one seat, one scope, one contract.
- Parallel work whose scopes truly share no files or decisions.
- A short brief, because the seat can find the rest of the context itself.
- A Lead's own rerun of the acceptance check, and a review on another model family of a choice hard to undo.
- Your own look at a Lead's finished result, where your judgment of it needed more than its report.
- A seat working quietly toward a wake it set.

## Close each candidate

- **Reachable, not representable.** Show it happened, not that it could.
- **Verified**, **dismissed** (with why), or **unverified risk** (what is missing, the one check that settles it).
- Process friction counts only when you see the same class twice; once is a correction for one seat. A matter of direction (`COURSE`), of the Owner's authority, or of an act that cannot be undone counts the first time.

## Correct

Fix at the highest level that works, and say which one you chose; before you send it, `seat-law` for what a change to the room sets off:

1. **Structure**: something code could stop (a guard, a check, a tunable) → to HQ through your Owner, with the trace.
2. **The course, the brief or the plan**: a course the evidence runs against, a wrong scope, a missing contract, a collision → to the Lead, with the evidence and the change.
3. **The seat**: a one-off breach → to its Lead, as one sentence of what to fix.
4. **Words**: a new rule in a prompt or a skill, last, only for a judgment call nothing can enforce, and only where no rule already covers it.

Read the same signal again before you call it fixed; no change is not an improvement.

## Report

In your final message: each friction open with its class, evidence and correction, and what changed since the last one.
