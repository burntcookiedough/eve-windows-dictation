---
name: eve-implement
description: Use when implementing a feature or fix in Eve (Windows dictation app). Rules that past reviews of agent PRs kept flagging.
---

# Implementing in Eve

1. **Find the real cause first.** Reproduce the bug or prove the mechanism from the code (file:line) before changing anything.
2. **Make the smallest correct change.** Stay inside the issue. Don't change behavior the issue didn't ask for. If you think something else should change, say so in your reply.
3. **Test behavior, not text.** A test must call the code and assert what a user would observe. Never assert that source text contains a string. Prove each test by mutation: remove or break your fix, watch the test fail, then restore it. Report which mutations failed.
4. **Get the dangerous defaults right.**
   - Anything that deletes data, opens a URL or makes a network call needs a safe default, a main-process check (never trust a renderer-sent flag) and fail-closed error handling.
   - Ask what happens when the system clock is wrong, the DB is locked, the network stalls or a write fails.
5. **Test what touches shared code.** If you add a dependency to `index.ts` or `App.svelte`, update the stubs in the tests that load those files. GEMINI.md shows how to find them.
6. **Server changes.** Run the focused pytest files, and the full `uv run pytest` if you changed `server/src`. Keep `docs/protocol.md` in sync with any protocol change.
7. **Documentation.** When asked to restructure, move text without rewording facts. Before pushing, compare every factual sentence with the original.
8. **Feedback rounds.** Fix every review finding in one push, update the PR body, and reply to and resolve each review thread.
