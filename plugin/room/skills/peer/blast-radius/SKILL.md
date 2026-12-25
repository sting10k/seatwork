---
name: blast-radius
description: "Finds what a change breaks outside its diff and shows by a run what still works. Use before changing code, data or output others rely on, or judging such a change; not for code only the diff uses."
---

# Blast radius

Find the consumers outside the diff and show by a run that they still work. A cited line or static trace is an argument, not proof; a check that cannot fail proves nothing.

- Your task sets what you may edit; this page widens nothing. The same fault in sibling code: fix it inside your paths, report it outside them.
- A reader the change breaks outside them: say so before building on, unless the task names it.
- Judging another's change: edit nothing in the tree; what you would fix is a finding.
- Your own change: before the first edit, run the consumers' tests on the base and keep the result.

## Find the consumers

Name what will differ beyond the signature: values, nulls or empties, errors and their text, exit codes, order, timing, side effects, defaults, parsed output. Read each distinct way callers use it, follow a changed value to where it is stored, compared or shown, then look where symbol search stops:

- names built at run time: reflection, dependency injection, string keys, routes, config keys, templates, generated code;
- overrides, other implementations, every switch, table or schema over a set you add to;
- bytes that outlive or leave the code: stored rows, files, caches, queues, wire formats, scripts, another service or language, the old version still running;
- readers outside the repository or your run: published APIs, CI, another platform, feature flag or build variant;
- what a dependency does with it: read its installed version's source.

## Prove it

- State the fact that makes each changed behaviour safe, in words a run can prove false: "this only drops entries that are already dead", not "backward compatible". Costliest if wrong first, not easiest.
- Try to break it: drive the real code from a consumer's side with the worst case it can really meet.
- Run the consumers: build or type-check dependents and run their tests, not only the changed file's. A new failure is the change's until the base fails the same way; one the task asked for is reported as intended, not coded around.
- An expected value or snapshot you must rewrite is a reader that broke: find the non-test readers too.
- Doubt the green where existing tests, not your probe, hold the fact: break it once on purpose. If none goes red, green said nothing; say so.
- Base runs and deliberate breaks go in an export or clone under `$TMPDIR`, never the tree: no plain copy of a linked worktree, no `git worktree add`, `git stash`, reset or checkout. Check that the copy runs its own source and dependencies: no editable install or linked one leads back to the tree.

## Report

In the report you owe, in its format, with no second severity scale or list of what was fine:

- each fact, the command that tried to break it and its result, or `unproven`, how far you got and why;
- each breakage: the consumer's `path:line` and the case that shows it;
- sibling faults left outside your paths;
- places checked past the search, and consumers no run reached.
