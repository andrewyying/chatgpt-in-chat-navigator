# Field notes: working against ChatGPT's page

Written for whoever picks this up next, human or model. It is the part that was
expensive to learn and is nowhere in the code.

## 0. Read this before trusting anything below

There are two kinds of knowledge in this file.

**Sections 1–3 are method.** How to find out what the page is doing. They should
keep working regardless of what OpenAI ships.

**Section 4 is measurement.** What the page looked like on a particular day. It
has a date on it for a reason: OpenAI rewrites this page without notice and has
already invalidated this project's assumptions wholesale once — the entire
logged-in path stopped working and had to be rebuilt around different
attributes. Every number and attribute name in section 4 is a reading taken on
**2026-12-06**, not a contract.

So: if section 4 disagrees with the page in front of you, **the page wins.**
Re-measure first, then fix the code, then correct section 4. Do not spend any
time reconciling the two in your head, and do not treat a stale note as a bug
report.

Quick signs the notes have expired:

- `CGXDom.currentStrategy()` returns something other than `conversation-role`
- the selectors in `src/chatgpt-dom.js` match nothing on a logged-in thread
- `document.querySelectorAll('[data-turn-key]').length` is 0 on a long thread

Any of those means section 4 is archaeology. Section 1–3 is how you write the
replacement.

## 1. Measure the live page; do not reason about it

Every root cause this project has found came from measuring the real page. None
came from reading the DOM and thinking about it. Several plausible, carefully
argued theories were wrong, and the cost of each was one measurement.

The page is a virtualized React app whose layout is *in motion* for a second or
more after any scroll. Three properties follow, and they are the source of most
bugs here:

1. **A single observation is nearly worthless.** Sample over time. Almost every
   bug in this extension was something that happened *after* the code stopped
   looking.
2. **Nothing is a stable coordinate system.** Not `scrollHeight`, not element
   offsets. See section 4.
3. **An API that looks synchronous may not be.** Measure *pairs* of statements,
   not statements alone — one bug here existed only in the interaction between
   two adjacent lines.

## 2. How to measure

### The extension runs in an isolated world

Content scripts share the DOM with the page but nothing else. From a page-world
console (which is what browser automation gives you) you **cannot** see
`apiOrder`, `indexById`, `CGXDom`, or any extension state, and a prototype patch
you install in the page world is **not** seen by the content script. Plan around
it:

- Observe the extension through the DOM artifacts it leaves: `data-cgx-version`
  on `<html>`, `data-cgx-id` on sidebar cards and on message elements,
  `.cgx-highlight`, `.cgx-collapsed` / `.cgx-expanded`,
  `html[data-cgx-fold-default]`.
- To test a change in logic before building it, **replicate the logic in the
  page world** and run it against the real page. This works well and was how
  every fix here was validated first.
- Then confirm against the real build. A replica passing is not the installed
  extension passing — read `data-cgx-version` to know what you are actually
  driving. More than once the browser was running the previous version.

### Tools in this repo

- `tools/diag-appshell.js` — paste the whole file into the DevTools console on a
  logged-in conversation, then
  `copy(JSON.stringify(await cgxDiag(), null, 2))`. Reports whether the
  identity bridge still holds, whether stamped ids are unique, and whether the
  elements the extension clicks and folds actually resolve to a visible box.
- `tools/dom-probe.js`, `tools/loading-probe.js` — older, narrower probes.

### Ground truth comes from the API

The conversation API is the only authoritative, non-virtualized view of a
thread:

```js
const id = location.pathname.split("/c/")[1];
const { accessToken } = await fetch("/api/auth/session").then(r => r.json());
const d = await fetch("/backend-api/conversation/" + id, {
  headers: { Authorization: "Bearer " + accessToken }
}).then(r => r.json());
// Active branch: walk `parent` from current_node, then reverse.
```

Use it to answer "is this id real, and where in the thread does it sit" without
depending on what happens to be mounted.

### Privacy discipline, non-negotiable

These threads are the user's private conversations. Any probe or diagnostic you
write **redacts message text to lengths** and reports conversation ids as
shapes (`uuid36`), never verbatim. `tools/diag-appshell.js` does this; match it.
Never paste thread content into a commit message, an issue, or a request to any
external service.

### A trace recipe that works

Record on *change*, not on a timer, or the output drowns you:

```js
const sc = /* the live scroller */;
const rows = []; let last = null;
const snap = (t) => {
  const cur = [Math.round(sc.scrollTop), Math.round(sc.scrollHeight), /* ... */];
  if (!last || cur.some((v, i) => v !== last[i])) { rows.push([t].concat(cur)); last = cur; }
};
```

For write-by-write resolution, listen to the scroller's `scroll` event instead
of polling — that is how the stale-read race in section 5 became visible.

## 3. Method that paid for itself

**Prove the test fails without the fix.** Revert the fix, run the test, watch it
fail. This caught two fixtures in this project that "covered" a fix and passed
with the fix reverted — i.e. coverage that did not exist. `tools/` has a
revert-check pattern worth repeating: back up the file, mutate one thing, run
one test, restore, report. If a fixture cannot be made to fail, say so instead
of claiming the coverage.

**Model the mechanism, not the symptom.** `tools/test-appshell-lazy.js` is the
most valuable test here because it models *how* the shell behaves — reserved
estimated heights with no placeholder element, mounting and measuring as
separate events, heights forgotten on unmount, a burst mount on a far jump,
asynchronous `scrollIntoView`. Fixtures that merely asserted outcomes kept
passing while the extension was broken.

**Be honest about what a fixture does not reach.** Three of the fixes in 1.2.3
are justified by live traces only; the fixture passes with them reverted, and
the file says so. Recording that is more useful than implying coverage.

**Instrument the boundaries before theorizing.** Most of the confusion here was
about identity: sidebar id vs DOM attribute vs API message id. Print all three
side by side first. One early round was spent on a wrong conclusion ("no sidebar
id matches any DOM turn-key") that a single comparison would have refuted.

**Reproduce the user's exact steps.** "Open A, then switch to B" found a bug in
one pass that no amount of staring at the code would have: see section 5.

## 4. What the page looked like on 2026-12-06 — PERISHABLE

All of this is measurement, not specification. Re-verify before relying on it.

### Markup (logged-in "app shell")

| thing | where it lives |
| --- | --- |
| Q+A pair container | `[data-turn-key]`, also `[data-virtualized-turn]` |
| role marker | `[data-conversation-role]` on a visually hidden `<h4 class="sr-only">` — a 1x1 box, **not** the message |
| prompt | `[data-accepted-prompt-id]`, sibling of the role label |
| answer | `[data-final-response]` / `[data-response-body]` |
| scroller | `.thread-scroll-container` |
| dead ends | `[data-message-id]`, `[data-turn-id-container]` — present in older shells, **zero** of them in this one |

**Identity bridge:** `data-turn-key` === `data-accepted-prompt-id` === the API's
user-message id. Sidebar ids are that uuid prefixed `cgx_`. This is what lets
DOM and API entries merge.

### Virtualization

- The shell reserves an **estimated** height for every unmounted turn and keeps
  **no placeholder element**. There is nothing in the DOM to find or scroll to.
- Estimates are badly wrong until a turn is measured: ~128px estimated vs 259px
  real on a text thread, ~1970px vs 3124px on an image-heavy one.
- **Mounting and measuring are separate events.** A turn mounts at its estimate
  and is measured a tick later. The height correction therefore lands *after*
  whoever scrolled to it has finished.
- The shell **forgets** measured heights when a turn unmounts. One thread read
  `scrollHeight` 19013 → 4628 → 22623 inside one second during a single jump.
- A far jump makes it mount far more than its window at once, at estimates,
  then snap back. Every turn of an 8-turn thread appeared together; measuring
  them multiplied the thread from 4628px to 22623px.
- Browser scroll anchoring absorbs *some* of these corrections and not others.
  One jump: +4201px absorbed, the next +916px not — the prompt went from 639px
  down the viewport to 1554px, below the fold.
- Resting ~500ms is what makes it fetch more history. "scrollTop will not move"
  means "this is the end of the loaded slice", **not** the end of the thread.
- No pinned first/last anchors were observed in this shell (an earlier one had
  them, laid out at zero height; the zero-height filter in `mountedNeighbours`
  still guards against their return).

### Geometry

- `scroll-padding-top: 80px` on the scroller, clearing a 52px fixed header.
  That — not zero — is where "the top of the page" is, and it is what
  `scrollIntoView({block:"start"})` aims at. `scrollGoal()` reads it rather
  than hard-coding it.
- `scrollIntoView` resolves asynchronously: `scrollTop` is unchanged on the next
  line and settles ~60ms later.

### Conversation switching

**The shell keeps two `.thread-scroll-container` elements and swaps which one is
live.** The retired one stays in the document for the life of the tab, collapsed
to 0x0, still holding turns from the conversation you left. Which of the two is
first in document order alternates. Consequences:

- `document.querySelector('.thread-scroll-container')` returns the dead one
  about half the time.
- Turns in the retired container are `isConnected === true` forever, so
  "connected" cannot mean "on screen".

### API ordering

`order` is keyed by **every** message id, not just prompts. User-message
positions do not step by a constant: measured steps were 6, 9 and 12 on one
thread, because a single turn emits tool calls, search results and images. Never
assume a stride.

## 5. Pitfalls, as actually fallen into

- **`document.querySelector` on a class the shell uses twice.** Cost: the
  sidebar went completely dead after one conversation switch, in either
  direction, because every scroll went to a 0x0 element. Choose elements by
  measuring them, not by document order.
- **Treating `scrollHeight` as a coordinate system.** Seeking to a fraction of
  it is fine as a *seed* for a walk and ruinous as a *destination*.
- **Deciding "there is nothing left to scroll" from an estimated height.** Both
  the old `atLimit` early return and the `grounded` test did this; the scroller
  was at the limit of a thread that was about to grow fivefold.
- **Repeating a coarse seek on retry.** It re-triggers the burst mount that
  invalidated the previous attempt — an infinite loop that spun 8s and never
  landed. Seed once; afterwards, walk from where you are.
- **Assuming a regular stride in API positions.** See section 4.
- **Aiming at the prompt when you mean the turn.** Stepping past a prompt inside
  a 6274px answer moves nothing. `CGXDom.turnBlock()` exists for this.
- **A span over the mounted set.** The mounted set is not a contiguous run while
  the shell is remounting; a target in a hole inside it read as "already on
  screen" and ended the hunt without a single scroll.
- **Measuring statements in isolation.** `scrollIntoView` followed immediately
  by `scrollTop +=` reads the *pre-alignment* value and discards the alignment:
  aligning from 6030 and then adding -621 landed at 5409, a bare nudge. Each
  line looked correct alone.
- **Verifying against a replica and reporting it as verified.** Check
  `data-cgx-version`.

## 6. Where things live

- `content.js` — the sidebar, the index, and the jump machinery
  (`findScroller`, `mountedNeighbours`, `huntForMessage`, `holdAtTop`,
  `revealEntry`, `quietenThread`). Tuning constants are at the top with the
  measurement that justifies each.
- `src/chatgpt-dom.js` — every selector and all shell-shape knowledge. **New
  markup goes here, not in `content.js`.** Strategies are tried in order and the
  working one is remembered; `CGXDom.currentStrategy()` tells you which.
- `src/conversation-api.js` — the API client and branch walk.
- `src/turn-order.js`, `src/title.js` — ordering and sidebar titles.
- `tools/test-*.js` — plain node + jsdom, no framework. `npm test` runs all nine.
- `tools/test-appshell-lazy.js` — the virtualization model. Start here when the
  shell changes.
