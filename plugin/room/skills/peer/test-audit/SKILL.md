---
name: test-audit
description: "Judges tests by whether a regression would break them: keeps that proof, rejects tests that restate the code or need a test-only seam. Use when writing, changing or reviewing tests; not for raising coverage numbers."
---

# Test audit

Every test you add or change passes the gate. A review reports findings, not rewrites. Sweep only when asked: one owner area per batch, never a deletion count.

## Gate

1. **Claim.** It actually observes the behaviour, invariant or contract it claims to protect, not a looser proxy.
2. **Two imagined edits.** *Break the behaviour* (wrong value, skipped effect, done twice): it must go red. *Change the internals*, same observable results: it must stay green.
3. **Independent truth.** Expected values and relations come from the contract, never the code under test. A fixture standing in for what the test claims to prove proves only itself.
4. **One owner test per contract**, at the real boundary that owns it; another layer only for a risk that boundary cannot reach (transport, lifecycle, restart). Extend a table case before adding a near-copy.
5. **No test-only seams** in production (exports, flags, branches, wrappers or hooks only tests run through): test at the real boundary instead.

A regression test is seen to fail on pre-fix code for the bug's reason (if that cannot run, say so), then passes. Prefer no new test over a bad one (mostly mocks, timing, heavy setup for a small fix): run and name the closest real check.

## Reject

- Tests that cannot fail, pin source or internal calls, prove their own mocks, pass on an unrelated guard, or overpromise: [full list](references/audit.md#junk-patterns).
- Beside a code change: tests newly focused (`.only`) or skipped where they could run; assertions, expected values or snapshots weakened, dropped or rewritten so a broken contract would now pass, unless the task itself changes that contract.

## Keep

Public API, protocol, config, migration, storage, security, default, prompt-byte, package and release contracts; user-visible order; the cheapest independent, rename-proof source guard of a user-facing key or path.

Slow or static is no reason to cut. Red on the base may be a real bug: reproduce it before touching it. A retired value pinned to prove its rejection is debt: derive the negative case from the current contract.

## Decide

Existing tests: `keep`, `replace`, `demote` (closeout evidence, not proof), `delete` or `escalate` (contract unclear: ask). Before `delete`, record the [evidence](references/audit.md#candidate-evidence); a field missing, it stays.

Change assertions only where asked; report the rest. Run owner and sibling tests, the whole suite only when asked.

## Report

Per test changed: decision, reason, command. Per finding: `path:line`, claim, actual observation, the break missed or coupling, the smallest real proof.
