---
name: eve-review
description: Use when reviewing a PR or diagnosing a bug in Eve (Windows dictation app). Calibrated severities and evidence rules.
---

# Reviewing and diagnosing in Eve

Product invariants. A breach of any of these is P1:
- Dictated text is pasted exactly once, only into the window focused at hotkey keydown.
- Text is never lost: History plus the clipboard fallback keeps it.
- The user's own clipboard is never clobbered.
- User data is never deleted without explicit confirmation.

**Severity, used strictly.** Don't inflate it.
- **P1:** an invariant breach, a security hole or data loss.
- **P2:** wrong user-visible behavior or a misleading status, but with no data loss.
- **P3:** robustness, test gaps, docs or minor UX.
- **Nit:** style.

**Evidence.** Give each finding with file:line, a concrete failure scenario (inputs, then state, then wrong outcome) and your confidence. Prefer a few verified findings over many speculative ones. Say explicitly what you checked and found correct.

**Verify.** Follow the root [Windows safety rules](../../../AGENTS.md#windows-safety) and run focused tests. Check [the review pitfalls catalog](../../../docs/development/review-pitfalls.md) for recurring failure modes and their regression tests. Use local-safe scratch probes or mutations to check that new tests fail without the fix. Restore your scratch changes before finishing. Keep reviews read-only on Git and GitHub.

**Diagnosis.** Check timestamp units (ms vs s) before reasoning about timing. State the root cause with file:line, what the user observed, the minimal fix and what must NOT change.

Never push or comment on GitHub unless asked. Write the report where the task says, in under the word limit it gives.
