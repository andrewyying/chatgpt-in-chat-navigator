# ChatGPT Navigator

A Chrome MV3 content script that injects a sidebar listing a conversation's
prompts, jumps to one when you click it, and folds assistant answers.

## Commands

```
npm test        # all nine test files; plain node + jsdom, no framework
```

Load unpacked from the repo root. `<html data-cgx-version>` tells you which
build is actually running — check it before concluding anything about
behaviour in a browser.

## Layout

- `content.js` — sidebar, cumulative prompt index, and the jump machinery.
  Tuning constants sit at the top, each with the measurement that justifies it.
  Leave those measurements in place when you change a value.
- `src/chatgpt-dom.js` — **every selector and all knowledge of ChatGPT's
  markup.** New page shapes go here. Strategies are tried in order and the
  working one is remembered.
- `src/conversation-api.js`, `src/turn-order.js`, `src/title.js`
- `tools/test-*.js` — tests. `tools/diag-appshell.js` — live DOM diagnostic.

## Read this before debugging page behaviour

**[docs/chatgpt-shell-notes.md](docs/chatgpt-shell-notes.md)** — field notes on
how ChatGPT's page actually behaves, how to measure it, and the mistakes already
made against it. It will save you a lot.

Its section 4 is **dated measurement, not specification.** OpenAI rewrites this
page without notice and has already invalidated this project's assumptions
once. If a note disagrees with the page in front of you, the page wins:
re-measure, fix the code, then correct the note. The method in sections 1–3 is
the part meant to last.

## House rules earned the hard way

- **Measure the live page; don't reason about it.** Every root cause found in
  this project came from measurement. Carefully argued theories were repeatedly
  wrong.
- **Sample over time, not at a point.** The page relayouts for a second or more
  after any scroll, and most bugs here were things that happened *after* the
  code stopped looking.
- **Prove a test fails without its fix.** Revert the fix and watch it fail. Two
  fixtures here "covered" a fix and passed with the fix reverted. If you cannot
  make a fixture fail, say so rather than claim the coverage.
- **Selectors belong in `src/chatgpt-dom.js`.** A selector in `content.js` is a
  bug waiting for the next redesign.
- **Choose elements by measuring them, not by document order.** ChatGPT keeps
  more than one element per class, including a retired thread container that
  stays in the document at 0x0. `document.querySelector` picks the dead one
  about half the time.
- **Privacy.** These are the user's private conversations. Probes and
  diagnostics redact message text to lengths and report ids as shapes. Thread
  content never goes into a commit message, an issue, or any external request.
