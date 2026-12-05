/**
 * Long-conversation test against the Octane shell — run with:
 * node tools/test-octane-long.js
 *
 * The scenario the live site can't give us anonymously (ChatGPT caps
 * logged-out chats at a handful of messages): a 15-question thread in the
 * Dec 2026 markup, the conversation API failing (the anonymous case), and
 * ChatGPT mounting only a sliding window of turns. The sidebar has to end
 * up listing every question anyway — accumulated from the windows as the
 * user scrolls — and clicking an unmounted question has to hunt it down.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { JSDOM } = require("jsdom");

let failures = 0;
let checks = 0;

function check(label, cond, detail) {
  checks++;
  if (cond) return;
  failures++;
  console.error(`  FAIL  ${label}${detail ? `\n        ${detail}` : ""}`);
}

function eq(label, actual, expected) {
  check(label, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const ROOT = path.join(__dirname, "..");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const SCRIPTS = MANIFEST.content_scripts[0].js;

const PAIRS = 15; // 15 questions + 15 answers
const WINDOW = 8; // turns ChatGPT keeps mounted
const ROW_PX = 400;
const PLACEHOLDER_PX = 100;
const VIEWPORT_PX = 768;

function questionText(n) {
  return `Question number ${n} about the topic`;
}

function turnHtml(index) {
  const isUser = index % 2 === 0;
  const n = Math.floor(index / 2) + 1;
  const uid = isUser ? `u-${n}` : `a-${n}`;
  const body = isUser
    ? `<div class="user-message-bubble-color"><div class="whitespace-pre-wrap">${questionText(n)}</div></div>`
    : `<div data-assistant-markdown-root><p>Answer number ${n}</p></div>`;
  return `<li data-message-role="${isUser ? "user" : "assistant"}" id="${uid}">${body}</li>`;
}

function boot() {
  const dom = new JSDOM(
    `<!doctype html><html class="dark"><body><main>
       <div id="scroller"><ol data-conversation-transcript id="turn-host"></ol></div>
       <form data-type="unified-composer">
         <div id="prompt-textarea" contenteditable="true"></div>
         <button data-testid="send-button"></button>
       </form>
     </main></body></html>`,
    {
      url: "https://chatgpt.com/uc/6b109146-ad80-83ea-a63b-492df6130a5b",
      runScripts: "outside-only",
      pretendToBeVisual: true
    }
  );
  const { window } = dom;
  const doc = window.document;

  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 50 });
  Object.defineProperty(window.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 300 });

  // Fake virtualisation, same shape as test-api-index.js: unmounted turns
  // are shorter than mounted ones, so mounting moves everything below.
  const scroller = doc.getElementById("scroller");
  const host = doc.getElementById("turn-host");
  scroller.style.overflowY = "auto";
  const totalTurns = PAIRS * 2;
  const state = { mountedFrom: -1, scrollWrites: 0 };
  let scrollTop = 0;

  // ChatGPT pins the opening and closing turns of a thread in the DOM
  // permanently, as scroll anchors, laid out at zero height when they are not
  // actually on screen. So what is mounted is not one window but a window
  // *plus* those anchors — {0, 1, 18, 19} is a real reading from a 20-prompt
  // thread parked at the top. Anything that reduces the mounted set to its
  // min and max therefore believes the whole conversation is on screen.
  const PINNED = 2;
  const inWindow = (i) => i >= state.mountedFrom && i < state.mountedFrom + WINDOW;
  const isAnchor = (i) => i < PINNED || i >= totalTurns - PINNED;
  const isMounted = (i) => inWindow(i) || isAnchor(i);
  const heightOf = (i) => (inWindow(i) ? ROW_PX : isAnchor(i) ? 0 : PLACEHOLDER_PX);
  function offsetOf(index) {
    let y = 0;
    for (let i = 0; i < index; i++) y += heightOf(i);
    return y;
  }
  const contentHeight = () => offsetOf(totalTurns);
  function indexAtOffset(y) {
    let acc = 0;
    for (let i = 0; i < totalTurns; i++) {
      const h = heightOf(i);
      if (y < acc + h) return i;
      acc += h;
    }
    return totalTurns - 1;
  }
  function mountWindow() {
    const first = Math.max(0, Math.min(totalTurns - WINDOW, indexAtOffset(scrollTop) - 1));
    if (first === state.mountedFrom) return;
    state.mountedFrom = first;
    const rendered = new Set();
    for (let i = 0; i < PINNED; i++) rendered.add(i);
    for (let i = first; i < first + WINDOW; i++) rendered.add(i);
    for (let i = totalTurns - PINNED; i < totalTurns; i++) rendered.add(i);
    let html = "";
    for (const i of [...rendered].sort((a, b) => a - b)) html += turnHtml(i);
    host.innerHTML = html;
  }

  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: contentHeight });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => VIEWPORT_PX });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set(value) {
      scrollTop = Math.max(0, Math.min(Math.max(0, contentHeight() - VIEWPORT_PX), Number(value) || 0));
      state.scrollWrites++;
      mountWindow();
    }
  });
  scroller.scrollTop = Number.MAX_SAFE_INTEGER;

  function turnIndexOf(el) {
    const li = el.closest?.("li[data-message-role]");
    const m = li ? /^([ua])-(\d+)$/.exec(li.id || "") : null;
    if (!m) return null;
    return (Number(m[2]) - 1) * 2 + (m[1] === "u" ? 0 : 1);
  }
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const index = turnIndexOf(this);
    const top = index == null ? 0 : offsetOf(index) - scrollTop;
    const height = index == null ? 0 : heightOf(index);
    return { top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top };
  };
  window.HTMLElement.prototype.scrollIntoView = function (options) {
    const index = turnIndexOf(this);
    if (index == null) return;
    // Honour `block` as a real browser does: "start" aligns the element's top
    // with the viewport top, "end" aligns its bottom with the viewport bottom.
    // The difference matters to anything walking a virtualised list, because
    // "end" against the direction of travel reaches a viewport further.
    const block = (options && options.block) || "start";
    scroller.scrollTop =
      block === "end" ? offsetOf(index) + heightOf(index) - VIEWPORT_PX : offsetOf(index);
  };

  // The anonymous case: every backend call fails, DOM is all we have.
  window.fetch = async () => ({ ok: false, status: 500, json: async () => ({ detail: "nope" }) });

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

  const ctx = dom.getInternalVMContext();
  for (const rel of SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  }
  return { dom, window, doc, scroller, state, evaluate: (e) => vm.runInContext(e, ctx) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const titles = (doc) => Array.from(doc.querySelectorAll("#cgx-list .cgx-item .q")).map((el) => el.textContent);

(async () => {
  const { doc, window, scroller, state, evaluate } = boot();
  await wait(1500);

  eq("adapter is on the Octane strategy", evaluate("CGXDom.currentStrategy()"), "message-role");
  const mountedUsers = doc.querySelectorAll("li[data-message-role='user']").length;
  check("only a window of the thread is mounted", mountedUsers < PAIRS, `${mountedUsers} mounted`);
  eq("sidebar starts with just the mounted window", titles(doc).length, mountedUsers);

  // Scroll slowly to the top and back, like a user reviewing the thread.
  // Each stop mounts a new window; the index must accumulate all of them.
  let guard = 0;
  while (scroller.scrollTop > 0 && guard++ < 40) {
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 600);
    await wait(650);
  }
  guard = 0;
  const maxScroll = scroller.scrollHeight - VIEWPORT_PX;
  while (scroller.scrollTop < maxScroll && guard++ < 40) {
    scroller.scrollTop = Math.min(maxScroll, scroller.scrollTop + 600);
    await wait(650);
  }
  await wait(800);

  const listed = titles(doc);
  eq("every question is listed after scrolling through", listed.length, PAIRS);
  eq("oldest first", listed[0], questionText(1));
  eq("newest last", listed[PAIRS - 1], questionText(PAIRS));
  check(
    "in conversation order throughout",
    listed.every((t, i) => t === questionText(i + 1)),
    JSON.stringify(listed)
  );

  // Click question 3 while the bottom window is mounted: it has to be
  // hunted down by scrolling, then land in view in one click.
  check("question 3 is not mounted before the click", !doc.querySelector("li#u-3"));
  const cards = doc.querySelectorAll("#cgx-list .cgx-item");
  const before = state.scrollWrites;
  cards[2].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

  let highlighted = false;
  for (let i = 0; i < 80; i++) {
    if (doc.querySelector("li#u-3")?.classList.contains("cgx-highlight")) {
      highlighted = true;
      break;
    }
    await wait(25);
  }
  check("the hunt scrolled the thread", state.scrollWrites > before);
  const target = doc.querySelector("li#u-3");
  check("question 3 is mounted after the click", !!target);
  check("and highlighted", highlighted);
  const rect = target?.getBoundingClientRect();
  check(
    "and comes to rest in view, in one click",
    rect && rect.top >= 0 && rect.top <= VIEWPORT_PX / 2,
    `rect.top = ${rect?.top}`
  );

  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
