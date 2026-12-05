/**
 * Boot test for the logged-in "app shell" — run with:
 * node tools/test-appshell.js
 *
 * The Dec 2026 logged-in shell mounts Q+A pairs under [data-virtualized-turn]
 * containers keyed by data-turn-key. It comes in two shapes, and the suite
 * below runs identically against both:
 *
 *   inline   - data-conversation-role sits on the message container itself,
 *              with the bubble / answer body inside it.
 *   labelled - what a live signed-in session actually serves. The role
 *              attribute is on a visually hidden <h4> ("You said:" /
 *              "ChatGPT said:") that is a *label*, not the message: it has a
 *              1x1 box and no children. The prompt is the label's next
 *              sibling ([data-accepted-prompt-id]); the answer body is a
 *              sibling too, wrapped with the label in [data-final-response].
 *
 * Treating the label as the message is silently catastrophic — it is what the
 * assertions below pin down. Scrolling and flashing target a 1x1 element, so
 * jumping lands nowhere and the highlight is invisible; assistantContent()
 * falls through to `return blockEl`, so folding toggles a class on the empty
 * label instead of the answer; and because the label can never contain the
 * toggle wrap, every scan injects another one.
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

const LATE = { key: "prompt-5", q: "What is a coroutine?", a: "A resumable function.", rid: "resp-5" };
const EXTRA = { key: "prompt-4", q: "What is a string view?", a: "A non-owning view of chars.", rid: "resp-4" };

const PAIRS = [
  { key: "prompt-1", q: "What is a pointer in C++?", a: "A pointer stores an address.", rid: "resp-1" },
  { key: "prompt-2", q: "What is a reference?", a: "A reference is an alias.", rid: "resp-2" },
  { key: "prompt-3", q: "What is a span?", a: "A span is a non-owning view.", rid: "resp-3" }
];

// Shape 1: the role attribute is on the message container itself.
function pairInline({ key, q, a, rid }) {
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

// Shape 2: measured from a live signed-in session. The role attribute marks a
// screen-reader label; the message itself is a sibling.
function pairLabelled({ key, q, a, rid }) {
  return `
  <div data-virtualized-turn data-turn-key="${key}">
   <div data-content-search-turn-key="${key}">
    <div>
     <div data-talvt-turn-state="complete">
      <div data-spacing="activity">
       <div>
        <h4 data-conversation-role="user" class="sr-only">You said:</h4>
        <div data-chatgpt-search-unit-key="${key}:0:user" data-chatgpt-search-message-ids="${key}" data-accepted-prompt-id="${key}">
         <div data-content-search-unit-key="${key}:0">
          <div>
           <div data-user-message-bubble="true" data-user-message-has-prompt="true">
            <div class="whitespace-pre-wrap">${q}</div>
           </div>
          </div>
         </div>
        </div>
       </div>
       <div>
        <div></div>
        <div data-final-response data-content-search-unit-key="${key}:1" data-chatgpt-assistant-response>
         <h4 data-conversation-role="assistant" class="sr-only">ChatGPT said:</h4>
         <div data-response-body="${rid}">
          <div><div data-markdown-text-style="assistant-message"><p>${a}</p></div></div>
         </div>
        </div>
       </div>
      </div>
     </div>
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
        message: { id, author: { role }, content: { content_type: "text", parts: [text] }, metadata: {} }
      };
      mapping[last].children.push(id);
      last = id;
    }
  }
  return { title: "App shell thread", current_node: last, mapping };
}

function boot(pairHtml) {
  const dom = new JSDOM(
    `<!doctype html><html class="dark"><body><main>
       <div class="thread-scroll-container">
         <div class="flex flex-col">${PAIRS.map(pairHtml).join("")}</div>
       </div>
       <div data-composer-input><div contenteditable="true" data-placeholder="Ask ChatGPT"></div></div>
     </main></body></html>`,
    { url: "https://chatgpt.com/c/app-shell-thread-1", runScripts: "outside-only", pretendToBeVisual: true }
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
  return { dom, window, doc: window.document, evaluate: (e) => vm.runInContext(e, ctx) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function runShape(name, pairHtml) {
  shapeLabel = name;
  const { window, doc, evaluate } = boot(pairHtml);
  await wait(1800);

  eq("adapter is on the conversation-role strategy", evaluate("CGXDom.currentStrategy()"), "conversation-role");

  const titles = Array.from(doc.querySelectorAll("#cgx-list .cgx-item .q")).map((el) => el.textContent);
  eq("every question is listed", titles.length, PAIRS.length);
  check("titles are the questions, in order", PAIRS.every((p, i) => titles[i] === p.q), JSON.stringify(titles));

  // --- Folding -------------------------------------------------------------
  const toggles = doc.querySelectorAll("button.cgx-toggle");
  eq("a fold button per answer", toggles.length, PAIRS.length);

  // A toggle wrap the adapter cannot find again is re-injected on every scan.
  eq("no duplicate toggle rows", doc.querySelectorAll(".cgx-toggle-wrap").length, PAIRS.length);

  const bodies = () => Array.from(doc.querySelectorAll("[data-response-body]"));
  eq("every answer body is present", bodies().length, PAIRS.length);

  // The fold must land on the answer body, never on the label that announces it.
  check(
    "folding never targets a role label",
    !Array.from(doc.querySelectorAll("[data-conversation-role]")).some(
      (el) => el.classList.contains("cgx-collapsed") && !el.querySelector("[data-response-body]")
    )
  );

  toggles[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(150);
  check("single toggle collapses its answer", bodies()[0].classList.contains("cgx-collapsed"));
  check("the other answers are untouched", bodies().slice(1).every((b) => !b.classList.contains("cgx-collapsed")));

  toggles[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(150);
  check("toggling again expands it", !bodies()[0].classList.contains("cgx-collapsed"));

  doc.getElementById("cgx-collapse-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(200);
  check("collapse all folds every answer", bodies().every((b) => b.classList.contains("cgx-collapsed")));

  doc.getElementById("cgx-expand-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await wait(200);
  check("expand all unfolds every answer", bodies().every((b) => !b.classList.contains("cgx-collapsed")));

  // --- Remounting (virtualisation) -----------------------------------------
  // Scrolling back through a long conversation makes ChatGPT rebuild a turn
  // it had unmounted. The pair container and its data-turn-key survive, so
  // the turn returns under an unchanged identity but as brand new elements,
  // stripped of the fold button and the id stamp. Change detection has to
  // notice that, or the answer silently loses its control for good.
  {
    const key = PAIRS[2].key;
    const pair = doc.querySelector(`[data-turn-key="${key}"]`);
    check("the pair to remount exists", !!pair);
    pair.outerHTML = pairHtml(PAIRS[2]);
    await wait(1400);

    const fresh = doc.querySelector(`[data-turn-key="${key}"]`);
    check("a remounted answer gets its fold button back", !!fresh?.querySelector("button.cgx-toggle"));
    check(
      "a remounted prompt is stamped again",
      !!fresh?.querySelector(`[data-cgx-id]`),
      "no element in the remounted pair carries an id stamp"
    );
    eq("remounting adds no duplicate toggle rows", doc.querySelectorAll(".cgx-toggle-wrap").length, PAIRS.length);
    eq("still one fold button per answer", doc.querySelectorAll("button.cgx-toggle").length, PAIRS.length);
    check("the sidebar still lists every question", doc.querySelectorAll("#cgx-list .cgx-item").length === PAIRS.length);
  }

  // --- Jumping -------------------------------------------------------------
  const cards = doc.querySelectorAll("#cgx-list .cgx-item");
  cards[1].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

  let flashed = null;
  for (let i = 0; i < 60; i++) {
    flashed = doc.querySelector(".cgx-highlight");
    if (flashed) break;
    await wait(25);
  }
  check("clicking a question highlights something", !!flashed);
  // A 1x1 screen-reader label carries no visible outline, so flashing it is
  // indistinguishable from not flashing at all.
  check(
    "the highlight lands on the prompt, not its label",
    !!flashed && (flashed.textContent || "").includes(PAIRS[1].q),
    flashed ? `flashed <${flashed.tagName.toLowerCase()}> containing ${JSON.stringify((flashed.textContent || "").slice(0, 40))}` : "nothing flashed"
  );
  check(
    "the highlighted element is inside the right pair",
    !!flashed && flashed.closest("[data-turn-key]")?.getAttribute("data-turn-key") === PAIRS[1].key
  );

  // --- Jumping must not undo a fold ----------------------------------------
  // Clicking a question is navigation. It used to also expand that question's
  // answer, so after "Collapse all" a click — or, because the first click
  // often only mounted the turn, the second — quietly unfolded what the
  // reader had just folded away.
  {
    doc.getElementById("cgx-collapse-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await wait(250);
    check("everything is folded to begin with", bodies().every((b) => b.classList.contains("cgx-collapsed")));

    for (let click = 1; click <= 2; click++) {
      cards[2].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      await wait(500);
      check(
        `click ${click} on a question leaves every answer folded`,
        bodies().every((b) => b.classList.contains("cgx-collapsed")),
        `${bodies().filter((b) => !b.classList.contains("cgx-collapsed")).length} answer(s) came unfolded`
      );
    }

    doc.getElementById("cgx-expand-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await wait(250);
  }

  // --- Folding happens before the paint ------------------------------------
  // With "Collapse all" in effect, an answer ChatGPT mounts while you scroll
  // used to paint at full height and fold only once the debounced scan
  // reached it — a flash of the whole answer. The fold is now expressed in
  // CSS against ChatGPT's own markers, so it applies to the first paint.
  // Asserted synchronously, with no await: anything that needs a scan to run
  // first is exactly the bug.
  {
    doc.getElementById("cgx-collapse-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await wait(250);
    check("collapse all sets the fold-default flag", doc.documentElement.hasAttribute("data-cgx-fold-default"));

    doc.querySelector("main .flex.flex-col").insertAdjacentHTML("beforeend", pairHtml(LATE));
    const fresh = doc.querySelector(`[data-turn-key="${LATE.key}"] [data-response-body]`);
    check("the late answer mounted", !!fresh);
    check(
      "it is folded by the stylesheet on sight, with no scan",
      !!fresh && fresh.matches("html[data-cgx-fold-default] [data-response-body]:not(.cgx-expanded)")
    );

    doc.getElementById("cgx-expand-all").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await wait(300);
    check("expand all clears the fold-default flag", !doc.documentElement.hasAttribute("data-cgx-fold-default"));
    check(
      "and marks answers as explicitly expanded",
      Array.from(doc.querySelectorAll("[data-response-body]")).every(
        (b) => !b.classList.contains("cgx-collapsed")
      )
    );
  }

  // --- The shell replacing its own root ------------------------------------
  // The mutation observer watches one node, and the app shell can swap that
  // node out from under it. Nothing else notices: handleRouteChange returns
  // early while the path is unchanged, and the only other re-attach path runs
  // from inside the observer callback that was just lost. Left unhandled the
  // extension goes permanently deaf for the rest of the conversation — the
  // sidebar keeps whatever it had, and every turn mounted from then on is
  // missing its fold button.
  {
    const oldMain = doc.querySelector("main");
    oldMain.replaceWith(oldMain.cloneNode(true));
    await wait(500);

    const host = doc.querySelector("main .flex.flex-col");
    check("the thread survived the swap", !!host);
    host.insertAdjacentHTML("beforeend", pairHtml(EXTRA));
    await wait(1800);

    const fresh = doc.querySelector(`[data-turn-key="${EXTRA.key}"]`);
    check("the new turn is in the DOM", !!fresh);
    check(
      "a turn mounted after the root was replaced still gets its fold button",
      !!fresh?.querySelector("button.cgx-toggle")
    );
    check(
      "and reaches the sidebar",
      Array.from(doc.querySelectorAll("#cgx-list .cgx-item .q")).some((el) => el.textContent === EXTRA.q),
      Array.from(doc.querySelectorAll("#cgx-list .cgx-item .q")).map((el) => el.textContent).join(" | ")
    );
  }
}

(async () => {
  await runShape("inline", pairInline);
  await runShape("labelled", pairLabelled);
  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
