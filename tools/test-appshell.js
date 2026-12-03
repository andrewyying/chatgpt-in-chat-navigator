/**
 * Boot test for the logged-in "app shell" — run with:
 * node tools/test-appshell.js
 *
 * The Dec 2026 logged-in shell is a third markup family: Q+A pairs under
 * [data-virtualized-turn] containers, messages tagged data-conversation-role,
 * pair identity in data-turn-key, answer bodies in [data-response-body].
 * The pre-fix adapter recognised none of it: the heuristic strategy latched
 * onto the pair containers, alternation invented roles for them, and every
 * click and fold silently did nothing (no stable ids, no message elements).
 * This boots the real extension against that markup with the conversation
 * API answering, and exercises listing, jumping and folding end to end.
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

const PAIRS = [
  { key: "prompt-1", q: "What is a pointer in C++?", a: "A pointer stores an address.", rid: "resp-1" },
  { key: "prompt-2", q: "What is a reference?", a: "A reference is an alias.", rid: "resp-2" },
  { key: "prompt-3", q: "What is a span?", a: "A span is a non-owning view.", rid: "resp-3" }
];

function pairHtml({ key, q, a, rid }) {
  return `
  <div data-virtualized-turn data-turn-key="${key}" data-accepted-prompt-id="${key}">
    <div data-conversation-role="user" data-chatgpt-search-unit-key="${key}:0:user">
      <div data-user-message-bubble="true" data-user-message-has-prompt="true"><div>${q}</div></div>
    </div>
    <div data-conversation-role="assistant" data-talvt-turn-state="complete" data-chatgpt-search-unit-key="${key}:1:assistant">
      <div data-response-body="${rid}">
        <div class="prose" data-markdown-text-style="assistant-message"><p>${a}</p></div>
      </div>
    </div>
  </div>`;
}

function conversationPayload() {
  const mapping = { root: { id: "root", message: null, parent: null, children: [] } };
  let last = "root";
  for (const p of PAIRS) {
    for (const [id, role, text] of [
      [p.key, "user", p.q],
      [p.rid, "assistant", p.a]
    ]) {
      mapping[id] = {
        id,
        parent: last,
        children: [],
        message: {
          id,
          author: { role },
          content: { content_type: "text", parts: [text] },
          metadata: {}
        }
      };
      mapping[last].children.push(id);
      last = id;
    }
  }
  return { title: "App shell thread", current_node: last, mapping };
}

function boot() {
  const dom = new JSDOM(
    `<!doctype html><html class="dark"><body><main>
       <div class="thread-scroll-container">
         <div class="flex flex-col">${PAIRS.map(pairHtml).join("")}</div>
       </div>
       <div data-composer-input><div contenteditable="true" data-placeholder="Ask ChatGPT"></div></div>
     </main></body></html>`,
    {
      url: "https://chatgpt.com/c/app-shell-thread-1",
      runScripts: "outside-only",
      pretendToBeVisual: true
    }
  );
  const { window } = dom;
  Object.defineProperty(window.HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 50 });
  Object.defineProperty(window.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 300 });
  window.HTMLElement.prototype.scrollIntoView = function () {};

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

  const ctx = dom.getInternalVMContext();
  for (const rel of SCRIPTS) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  }
  return { dom, window, doc: window.document, store, evaluate: (e) => vm.runInContext(e, ctx) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { window, doc, evaluate } = boot();
  await wait(1800);

  eq("adapter is on the conversation-role strategy", evaluate("CGXDom.currentStrategy()"), "conversation-role");

  const titles = Array.from(doc.querySelectorAll("#cgx-list .cgx-item .q")).map((el) => el.textContent);
  eq("every question is listed", titles.length, PAIRS.length);
  check("titles are the questions, in order", PAIRS.every((p, i) => titles[i] === p.q), JSON.stringify(titles));

  // --- Folding -------------------------------------------------------------
  const toggles = doc.querySelectorAll("button.cgx-toggle");
  eq("a fold button per answer", toggles.length, PAIRS.length);

  const bodies = () => Array.from(doc.querySelectorAll("[data-response-body]"));
  toggles[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(150);
  check("single toggle collapses its answer", bodies()[0].classList.contains("cgx-collapsed"));
  check("the other answers are untouched", bodies().slice(1).every((b) => !b.classList.contains("cgx-collapsed")));

  doc.getElementById("cgx-collapse-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(200);
  check("collapse all folds every answer", bodies().every((b) => b.classList.contains("cgx-collapsed")));

  doc.getElementById("cgx-expand-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(200);
  check("expand all unfolds every answer", bodies().every((b) => !b.classList.contains("cgx-collapsed")));

  // --- Jumping ---------------------------------------------------------------
  const cards = doc.querySelectorAll("#cgx-list .cgx-item");
  cards[1].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  let highlighted = false;
  for (let i = 0; i < 60; i++) {
    const user2 = doc.querySelector('[data-turn-key="prompt-2"] [data-conversation-role="user"]');
    if (user2?.classList.contains("cgx-highlight")) {
      highlighted = true;
      break;
    }
    await wait(25);
  }
  check("clicking a question highlights its turn", highlighted);

  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
