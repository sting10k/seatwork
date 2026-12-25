---
name: test-audit
description: "Judges tests by whether a regression would break them: keeps that proof, rejects tests that restate the code or need a test-only seam. Use when writing, changing or reviewing tests; not for raising coverage numbers."
---

# Test audit

Every test you add or change passes the gate. A review reports findings, not rewrites. Sweep only when asked: one owner area per batch, never a deletion count.

## Gate

1. **Claim.** What behaviour, invariant or contract does it claim to protect, and what does it actually observe?
2. **Two imagined edits.** *Break the behaviour* (wrong value, skipped effect, done twice): it must go red. *Change the internals*, same observable results: it must stay green.
3. **Independent truth.** Expected values never come from the code under test. A fixture that models the subject or its runtime in parallel proves only itself.
4. **One owner test** at the strongest real boundary; another layer only for a risk it cannot reach (transport, lifecycle, restart). Extend a table case before adding a near-copy.
5. **No test-only seams** in production (exports, flags, branches, wrappers or hooks with no production caller): test at the real boundary instead.

A regression test is seen to fail on pre-fix code for the bug's reason; if that cannot run, say so. Prefer no new test over a bad one (mostly mocks, timing, heavy setup): run and name the closest real check.

## Reject

- Tests that cannot fail, pin source or calls, prove their own mocks, or overpromise: [full list](references/audit.md#junk-patterns).
- Beside a code change: skipped or focused (`.only`) tests, weakened or dropped assertions, unless an explicit contract change justifies them. Report each in a review; never use one to turn a run green.

## Keep

Public API, protocol, config, migration, storage, security, default, prompt-byte, package and release contracts; observable order; the cheapest independent source guard of a user-facing key or path that survives renames.

Slow or static is no reason to cut. Red on the base may be a real bug: reproduce it before touching it. A value only history explains is debt: derive the negative case from the current contract.

## Decide

`keep`, `replace`, `demote` (closeout evidence, not proof), `delete` or `escalate` (contract unclear: ask). Before `delete`, record the [evidence](references/audit.md#candidate-evidence); a field missing, it stays.

Change assertions only where asked; report the rest. Run owner and sibling tests, the whole suite only when asked.

## Report

Per test changed: decision, reason, command. Per finding: `path:line`, claim, actual observation, the break missed or coupling, the smallest real proof.
