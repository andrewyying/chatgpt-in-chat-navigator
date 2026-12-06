/**
 * Virtualisation test for the logged-in app shell — run with:
 * node tools/test-appshell-lazy.js
 *
 * Measured from two live signed-in threads, because the two look like
 * different mechanisms until you line them up:
 *
 *   18 text prompts   scrollHeight  2954px,  5 turns mounted at  259px
 *    8 image prompts   scrollHeight 17041px,  1 turn  mounted at 3124px
 *
 * The shell reserves an estimated height for every turn it has not mounted,
 * and the estimate is badly wrong until the turn is measured for real — about
 * 128px against 259px on the text thread, about 1970px against 3124px on the
 * image thread. So there *is* a full coordinate space, but it is elastic: it
 * restates itself every time a turn mounts. That is what makes scrollHeight
 * swing between 2954 and 18064px on the same conversation, and why planning
 * an absolute offset in it lands somewhere arbitrary.
 *
 * Two consequences a jump has to survive, and this fixture exists for both:
 *
 *   - Reserved space holds no element at all. Scroll into it and the viewport
 *     is parked over nothing, with the nearest mounted turn *below* you even
 *     though you are travelling up. Aligning to that turn is an absolute
 *     move, so it pulls you backwards — far enough on a tall turn to cancel
 *     a relative nudge exactly. Traced live: 8460 → 9131 on the alignment,
 *     9131 → 8461 on the nudge, a net gain of one pixel, consecutive passes
 *     byte-identical. The walk deadlocks and the click does nothing.
 *   - Mounting is not synchronous. Resting is what triggers it, so a hunt
 *     that reads "nothing moved this pass" as "end of thread" quits before
 *     the shell has answered.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { JSDOM } = require("jsdom");

let failures = 0;
let checks = 0;
let shapeLabel = "";

function check(label, cond, detail) {
  checks++;
  if (cond) return;
  failures++;
  console.error(`  FAIL  [${shapeLabel}] ${label}${detail ? `\n        ${detail}` : ""}`);
}

function eq(label, actual, expected) {
  check(label, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const ROOT = path.join(__dirname, "..");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const SCRIPTS = MANIFEST.content_scripts[0].js;

const PAIR_COUNT = 9;
const MOUNT_CAP = 3; // turns the shell holds at once
const VIEWPORT_PX = 690; // the live reading
// The shell declares scroll-padding-top on the thread scroller: 80px live,
// clearing its 52px fixed header. That, and not zero, is where the top of the
// page is, and it is where scrollIntoView({ block: "start" }) lands a turn.
const GOAL_PX = 80;
// How far from that the resting place may be before a reader would call it a
// miss. Four pixels is a rounding error; four hundred is the bug.
const SETTLE_SLACK_PX = 4;

// Set per shape. `real` is a turn's height once mounted, `est` the space
// reserved for it before that, `latency` how long mounting takes — longer for
// turns full of images, which is exactly when the deadlock above bites.
let REAL_PX = 300;
let EST_PX = 150;
let MOUNT_LATENCY_MS = 200;

const KEYS = Array.from({ length: PAIR_COUNT }, (_, i) => `turn-${i + 1}`);
const RIDS = Array.from({ length: PAIR_COUNT }, (_, i) => `resp-${i + 1}`);
const question = (i) => `Question number ${i + 1} about the topic`;
const answer = (i) => `Answer number ${i + 1}`;

// The shape measured from a live signed-in session: data-conversation-role
// marks a screen-reader label and the message itself is a sibling.
/**
 * The thread container ChatGPT has just retired.
 *
 * Changing conversation does not reuse one scroll container; the shell keeps
 * two and swaps which of them is live, leaving the other in the document,
 * collapsed to 0x0, still holding a turn from the conversation you came from.
 * Measured live, going one way left the live container first in document order
 * and going the other way left it second — and taking the first match sent
 * every scroll to a dead element. The sidebar stopped responding entirely
 * after a single switch and stayed that way, which is how it was reported.
 *
 * It is first here because that is the case that breaks, and it carries a
 * [data-conversation-role] turn because that is what a scroller is looked for
 * around. Nothing defines geometry for it, so it measures zero, as live.
 */
function retiredBufferHtml() {
  return `
  <div class="thread-scroll-container" id="retired">
   <div data-virtualized-turn data-turn-key="retired-turn-key">
    <div>
     <h4 data-conversation-role="user" class="sr-only">You said:</h4>
     <div data-accepted-prompt-id="retired-turn-key">
      <div data-user-message-bubble="true">
       <div class="whitespace-pre-wrap">A prompt from the conversation just left</div>
      </div>
     </div>
    </div>
   </div>
  </div>`;
}

function pairHtml(i) {
  return `
  <div data-virtualized-turn data-turn-key="${KEYS[i]}">
   <div data-talvt-turn-state="complete">
    <div data-spacing="activity">
     <div>
      <h4 data-conversation-role="user" class="sr-only">You said:</h4>
      <div data-chatgpt-search-unit-key="${KEYS[i]}:0:user" data-accepted-prompt-id="${KEYS[i]}">
       <div data-user-message-bubble="true" data-user-message-has-prompt="true">
        <div class="whitespace-pre-wrap">${question(i)}</div>
       </div>
      </div>
     </div>
     <div data-final-response data-chatgpt-assistant-response>
      <h4 data-conversation-role="assistant" class="sr-only">ChatGPT said:</h4>
      <div data-response-body="${RIDS[i]}">
       <div data-markdown-text-style="assistant-message"><p>${answer(i)}</p></div>
      </div>
     </div>
    </div>
   </div>
  </div>`;
}

// The API is authoritative for the whole thread, as it is live: every prompt
// is listed from the start even though only a handful are in the DOM.
function conversationPayload() {
  const mapping = { root: { id: "root", message: null, parent: null, children: [] } };
  let last = "root";
  for (let i = 0; i < PAIR_COUNT; i++) {
    for (const [id, role, text] of [
      [KEYS[i], "user", question(i)],
      [RIDS[i], "assistant", answer(i)]
    ]) {
      mapping[id] = {
        id,
        parent: last,
        children: [],
        message: { id, author: { role }, content: { content_type: "text", parts: [text] }, metadata: {} }
      };
      mapping[last].children.push(id);
      last = id;
    }
  }
  return { title: "Virtualised app shell thread", current_node: last, mapping };
}

function boot() {
  const dom = new JSDOM(
    `<!doctype html><html class="dark"><body><main>
       ${retiredBufferHtml()}
       <div class="thread-scroll-container" id="live"><div id="slice"></div></div>
       <div data-composer-input><div contenteditable="true" data-placeholder="Ask ChatGPT"></div></div>
     </main></body></html>`,
    { url: "https://chatgpt.com/c/virtual-app-shell-1", runScripts: "outside-only", pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document;
  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 50 });
  Object.defineProperty(window.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 300 });

  // Deliberately not querySelector(".thread-scroll-container"): the retired
  // buffer answers that first, which is the whole point of the fixture below.
  const scroller = doc.getElementById("live");
  const slice = doc.getElementById("slice");
  scroller.style.overflowY = "auto";

  const mounted = new Set();
  // Turns whose real height the shell has taken. Mounting and measuring are
  // separate events: a turn mounts at its estimated height and is measured a
  // tick later, so the content it adds lands *after* whoever scrolled to it
  // has finished. Holding the two apart is the point of this fixture; see
  // measure() below.
  const measured = new Set();
  const state = { scrollWrites: 0, remounts: 0, measures: 0, deepest: PAIR_COUNT };
  let scrollTop = 0;
  let pending = null;
  let pendingMeasure = null;
  let settledAt = 0;

  const heightOf = (i) => (measured.has(i) ? REAL_PX : EST_PX);
  function offsetOf(i) {
    let y = 0;
    for (let k = 0; k < i; k++) y += heightOf(k);
    return y;
  }
  const contentHeight = () => offsetOf(PAIR_COUNT);
  const maxScroll = () => Math.max(0, contentHeight() - VIEWPORT_PX);
  function indexAtOffset(y) {
    let acc = 0;
    for (let i = 0; i < PAIR_COUNT; i++) {
      const h = heightOf(i);
      if (y < acc + h) return i;
      acc += h;
    }
    return PAIR_COUNT - 1;
  }

  function render() {
    // Only mounted turns get an element. Unmounted ones are reserved space
    // and nothing else — there is no placeholder to find, as live.
    let html = "";
    for (let i = 0; i < PAIR_COUNT; i++) if (mounted.has(i)) html += pairHtml(i);
    slice.innerHTML = html;
  }

  function remount() {
    // A jump of any distance makes the shell mount far more than its usual
    // window at once, at estimated heights — measured live as every turn of an
    // eight-turn thread appearing together the instant a seek landed, the
    // thread's height reading 4628px for content that measured 22623px once
    // those turns were taken. The window then snaps back to three turns
    // somewhere else entirely, and the turn that had just been found is no
    // longer mounted. That sequence is what no amount of re-seeking gets past,
    // and modelling it is the only way a fixture sees it.
    const jumped = Math.abs(scrollTop - settledAt) > VIEWPORT_PX * 2;
    const reach = jumped ? VIEWPORT_PX * 3 : VIEWPORT_PX;
    const cap = jumped ? PAIR_COUNT : MOUNT_CAP;
    const first = indexAtOffset(scrollTop);
    const last = indexAtOffset(scrollTop + reach);
    const want = new Set();
    for (let i = first; i <= last && want.size < cap; i++) want.add(i);
    if (!want.size) want.add(first);
    if (want.size === mounted.size && [...want].every((i) => mounted.has(i))) return;

    // Scroll anchoring, as a browser does it: whichever turn was at the top
    // of the viewport keeps its place, so the reader is not thrown about when
    // heights are restated.
    const anchor = first;
    const before = offsetOf(anchor) - scrollTop;
    mounted.clear();
    for (const i of want) mounted.add(i);
    // A turn that leaves the window takes its measured height with it, which
    // is what makes the thread shrink under a jump: scrollHeight read 19013px
    // at the top of one thread live, 4628px the moment a seek made the shell
    // remount the middle at estimates, and 22623px once those were measured.
    // The shrink is the dangerous half — the scroll clamps to a thread that is
    // briefly far shorter than it really is, so a turn stranded halfway down
    // the viewport looks like a turn with nothing left to scroll.
    for (const i of [...measured]) if (!mounted.has(i)) measured.delete(i);
    state.remounts++;
    state.deepest = Math.min(state.deepest, ...want);
    render();
    scrollTop = Math.max(0, Math.min(maxScroll(), offsetOf(anchor) - before));
    settledAt = scrollTop;
    scheduleMeasure();
  }

  function scheduleRemount() {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      remount();
    }, MOUNT_LATENCY_MS);
  }

  /**
   * Replace the estimates of mounted turns with their real heights.
   *
   * Deliberately without scroll compensation, which is what was measured
   * live: jumping into the keyboard thread, one correction of +4201px was
   * absorbed by the browser's scroll anchoring and the next, +916px, was not.
   * The prompt went from 639px down the viewport to 1554px, below the fold,
   * *after* the extension had aligned it and stopped looking. A one-shot
   * alignment cannot survive that; only re-asserting the position until the
   * heights stop moving can.
   */
  function measure() {
    let grew = false;
    for (const i of mounted) {
      if (measured.has(i)) continue;
      measured.add(i);
      grew = true;
    }
    if (!grew) return;
    state.measures++;
    // Taking the heights is also what makes the shell reconsider which turns
    // belong on screen, so the burst above collapses back to a window.
    scheduleRemount();
  }

  function scheduleMeasure() {
    if (pendingMeasure) return;
    pendingMeasure = setTimeout(() => {
      pendingMeasure = null;
      measure();
    }, MOUNT_LATENCY_MS);
  }

  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: contentHeight });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => VIEWPORT_PX });
  // A scrollIntoView whose destination has not been applied yet. Browsers do
  // not update scrollTop before the next task, and a programmatic write that
  // lands in between replaces the pending scroll outright. Measured live on
  // the thread scroller: aligning from 6030 and then running
  // `scrollTop += -621` on the very next line produced 5409 — the write read
  // the stale 6030 and the alignment was discarded, leaving a bare nudge.
  let pendingAlign = null;

  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set(value) {
      pendingAlign = null; // a direct write cancels any pending alignment
      scrollTop = Math.max(0, Math.min(maxScroll(), Number(value) || 0));
      state.scrollWrites++;
      scheduleRemount();
    }
  });

  // Where an element sits, in content coordinates. A turn is split so the
  // prompt is a thin band at the top and the answer takes the rest — which is
  // the whole reason aiming at a prompt is not the same as clearing a turn.
  const PROMPT_BAND = Math.min(120, Math.round(REAL_PX * 0.2));
  function geomOf(el) {
    const pair = el.closest?.("[data-turn-key]");
    if (!pair) return null;
    const i = KEYS.indexOf(pair.getAttribute("data-turn-key"));
    if (i < 0 || !mounted.has(i)) return null;
    const top = offsetOf(i);
    const height = heightOf(i);
    const band = Math.min(PROMPT_BAND, height);
    if (el.closest("[data-response-body]")) return { top: top + band, height: height - band };
    if (el.closest("[data-accepted-prompt-id]")) return { top, height: band };
    return { top, height };
  }

  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const g = geomOf(this);
    if (!g) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
    const top = g.top - scrollTop;
    return { top, bottom: top + g.height, left: 0, right: 300, width: 300, height: g.height, x: 0, y: top };
  };
  window.HTMLElement.prototype.scrollIntoView = function (options) {
    const g = geomOf(this);
    if (!g) return;
    const block = (options && options.block) || "start";
    // scroll-padding-top insets the scrollport, so aligning a turn to the
    // start puts it that far down rather than flush with the edge. Live, a
    // settled prompt reads 80px from the top of the thread scroller, which is
    // the padding exactly.
    const want = block === "end" ? g.top + g.height - VIEWPORT_PX : g.top - GOAL_PX;
    const token = {};
    pendingAlign = token;
    setTimeout(() => {
      if (pendingAlign !== token) return; // cancelled by a direct write
      pendingAlign = null;
      scrollTop = Math.max(0, Math.min(maxScroll(), want));
      state.scrollWrites++;
      scheduleRemount();
    }, 0);
  };

  window.fetch = async (url) => {
    const href = String(url);
    const body = href.includes("/api/auth/session")
      ? { accessToken: "test-token" }
      : href.includes("/backend-api/conversation/")
        ? conversationPayload()
        : {};
    return { ok: true, status: 200, json: async () => body };
  };

  const store = {};
  window.chrome = {
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          for (const k of [].concat(keys)) if (k in store) out[k] = store[k];
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        set(obj, cb) {
          Object.assign(store, obj);
          if (cb) cb();
          return Promise.resolve();
        }
      }
    }
  };

  // Start at the bottom of the thread, where the shell opens a conversation.
  // Those turns have been on screen, so they are measured; everything above
  // is still an estimate, as on a conversation just opened.
  scroller.style.scrollPaddingTop = `${GOAL_PX}px`;
  for (let i = PAIR_COUNT - MOUNT_CAP; i < PAIR_COUNT; i++) {
    mounted.add(i);
    measured.add(i);
  }
  render();
  scrollTop = maxScroll();

  const retired = doc.getElementById("retired");
  retired.style.overflowY = "auto";

  const ctx = dom.getInternalVMContext();
  for (const rel of SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  }
  return { window, doc, scroller, retired, state, mounted, evaluate: (e) => vm.runInContext(e, ctx) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the thread stops moving under its own weight.
 *
 * Nothing is asserted about where a turn landed until the shell has finished
 * restating heights, because the live complaint was precisely that the answer
 * changes afterwards: measured at the instant the extension let go, the
 * prompt was at the top; measured a quarter of a second later it was a
 * thousand pixels below the fold. The reader sees the second one.
 */
async function quiesce(ctx, el) {
  const { scroller } = ctx;
  let same = 0;
  let last = "";
  for (let i = 0; i < 160 && same < 5; i++) {
    await wait(50);
    const r = el?.getBoundingClientRect?.();
    const now = `${scroller.scrollTop}:${scroller.scrollHeight}:${r && Math.round(r.top)}`;
    same = now === last ? same + 1 : 0;
    last = now;
  }
}

async function jumpTo(ctx, pair, label) {
  const { window, doc, state, scroller } = ctx;
  const key = KEYS[pair];
  const card = doc.querySelector(`#cgx-list .cgx-item[data-cgx-id="cgx_${key}"]`);
  check(`${label}: the prompt has a card in the sidebar`, !!card);
  if (!card) return null;

  check(`${label}: it is not mounted before the click`, !doc.querySelector(`[data-turn-key="${key}"]`));
  const writesBefore = state.scrollWrites;
  card.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

  let highlighted = null;
  for (let i = 0; i < 600; i++) {
    const el = doc.querySelector(`[data-turn-key="${key}"] .cgx-highlight, [data-turn-key="${key}"].cgx-highlight`);
    if (el) {
      highlighted = el;
      break;
    }
    await wait(25);
  }

  check(`${label}: the hunt scrolled the thread`, state.scrollWrites > writesBefore);
  check(`${label}: the prompt is mounted after one click`, !!doc.querySelector(`[data-turn-key="${key}"]`));
  check(`${label}: and highlighted`, !!highlighted, "no .cgx-highlight inside the pair");
  // Fully on screen is the requirement that always holds — the prompt I
  // clicked has to be readable. Reaching the *top* as well needs a screenful
  // of thread below it, so that is asserted per call rather than here.
  await quiesce(ctx, highlighted);
  const rect = highlighted?.getBoundingClientRect();
  check(
    `${label}: and comes to rest fully in view`,
    !!rect && rect.top >= 0 && rect.bottom <= VIEWPORT_PX,
    `rect = ${rect && `${Math.round(rect.top)}..${Math.round(rect.bottom)}`} of ${VIEWPORT_PX}`
  );
  // Where it has to end up: the shell's own top, which is what the reader
  // asked for by clicking. Short of it only once the thread has run out of
  // scroll — the last turns cannot be lifted to the top any more than the
  // last line of a document can, and the first turn is already as high as it
  // goes, since there is nothing above it to scroll away.
  const grounded =
    scroller.scrollTop >= scroller.scrollHeight - VIEWPORT_PX - 1 || scroller.scrollTop <= 0;
  check(
    `${label}: and rests at the top of the thread`,
    !!rect && (Math.abs(rect.top - GOAL_PX) <= SETTLE_SLACK_PX || (grounded && rect.top >= 0)),
    `rect.top = ${rect && Math.round(rect.top)}, goal ${GOAL_PX}${grounded ? ", grounded" : ""}`
  );
  return rect;
}

async function runShape(label, real, est, latency) {
  shapeLabel = label;
  REAL_PX = real;
  EST_PX = est;
  MOUNT_LATENCY_MS = latency;

  const ctx = boot();
  const { doc, scroller, state, mounted, evaluate } = ctx;
  await wait(1800);

  eq("adapter is on the conversation-role strategy", evaluate("CGXDom.currentStrategy()"), "conversation-role");

  const titles = Array.from(doc.querySelectorAll("#cgx-list .cgx-item .q")).map((el) => el.textContent);
  eq("the API lists every prompt, mounted or not", titles.length, PAIR_COUNT);
  check(
    "in conversation order",
    titles.every((t, i) => t === question(i)),
    JSON.stringify(titles)
  );
  check(
    "only a few turns are mounted",
    scroller.querySelectorAll("[data-turn-key]").length <= MOUNT_CAP,
    `${scroller.querySelectorAll("[data-turn-key]").length} mounted`
  );
  check(
    "the retired thread container is still in the document, and first",
    doc.querySelector(".thread-scroll-container") === ctx.retired,
    "the fixture is not reproducing the switch"
  );
  check(
    "the leftover prompt is not listed as one of this conversation's",
    !titles.some((t) => t.includes("conversation just left")),
    JSON.stringify(titles)
  );
  check(
    "unmounted turns are reserved space with no element",
    scroller.scrollHeight > mounted.size * REAL_PX,
    `scrollHeight ${scroller.scrollHeight} vs ${mounted.size} mounted turns`
  );

  // The jump that deadlocked live: from the bottom of the thread to its very
  // start, which means travelling up through reserved space that holds no
  // element, with the nearest mounted turn below the viewport.
  const upRect = await jumpTo(ctx, 0, "far jump up");
  check(
    "far jump up: and near the top, where there is thread below it",
    !!upRect && upRect.top <= VIEWPORT_PX / 2,
    `rect.top = ${upRect?.top}`
  );
  // Not "more than once": with a coarse seed the hunt can arrive in a single
  // hop, and asserting otherwise would be asserting slowness. That the hunt
  // outlasts the shell's mounting latency rather than giving up is what the
  // outcome checks above establish.
  check("far jump up: the shell mounted turns it had not held before", state.remounts >= 1, `${state.remounts} remounts`);

  // And back down again, the other direction through the same terrain.
  await jumpTo(ctx, PAIR_COUNT - 1, "far jump down");

  // Somewhere in the middle, which is where a hunt that leaps straight to
  // whichever end lies ahead would bounce without ever landing.
  await jumpTo(ctx, Math.floor(PAIR_COUNT / 2), "jump to the middle");
}

(async () => {
  await runShape("text turns", 300, 150, 200);
  // Answers carrying ten images each. 6300px is the live reading for one such
  // turn, and the number matters: it is more than eight nudges of 621px, so a
  // hunt reduced to bare nudges cannot clear a single turn before its stall
  // budget runs out. That is the difference between crawling and giving up,
  // and between the text thread working and this one doing nothing.
  await runShape("image-heavy turns", 6300, 1200, 450);

  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
