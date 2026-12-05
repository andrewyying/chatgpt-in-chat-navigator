/**
 * ChatGPT Navigator — sidebar, prompt index and answer folding.
 *
 * This file owns the extension's UI and state. It deliberately knows nothing
 * about ChatGPT's markup: every question about the page ("where are the
 * turns?", "who wrote this one?", "which part folds?") goes through CGXDom in
 * src/chatgpt-dom.js, prompt ordering goes through CGXOrder in
 * src/turn-order.js, and sidebar titles through CGXTitle in src/title.js.
 */
(() => {
  const EXT_NS = "cgx";
  const SIDEBAR_ID = "cgx-sidebar";
  const STORAGE_KEY_PREFIX = "cgx_state_v1";
  const PREFS_KEY = "cgx_prefs_v1";
  const DEBOUNCE_MS = 250;
  // A streaming answer mutates the DOM continuously, which resets a plain
  // debounce forever. Cap the total wait so the sidebar still updates mid-answer.
  const MAX_SCAN_DELAY_MS = 800;
  const SEARCH_INPUT_DEBOUNCE_MS = 140;
  const IDLE_TIMEOUT_MS = 300;
  // ChatGPT navigates from the page's own world, and a content script runs
  // in an isolated world, so its navigation calls can't be hooked from here
  // — reading location.pathname is the only reliable signal. It is a string
  // compare, so polling it often costs nothing.
  const ROUTE_POLL_MS = 150;
  // If a click looked like navigation but the URL never moved, put the list back.
  const NAV_INTENT_TIMEOUT_MS = 1500;
  const INIT_DELAY_MS = 200;
  // How long after a conversation switch we keep ignoring turns belonging to
  // the conversation we just left.
  const STALE_GUARD_MS = 4000;
  const BOOKMARK_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M6 2c-1.1 0-2 .9-2 2v16l8-3.2 8 3.2V4c0-1.1-.9-2-2-2H6zm0 2h12v13.2l-6-2.4-6 2.4V4z"/>
    </svg>
  `;
  const MINUS_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="6" y="11" width="12" height="2" fill="currentColor" rx="1" />
    </svg>
  `;
  const EXPAND_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M7.4 9.6L12 14.2l4.6-4.6L18 11l-6 6-6-6z"/>
    </svg>
  `;
  const COLLAPSE_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M7.4 14.4L12 9.8l4.6 4.6L18 13l-6-6-6 6z"/>
    </svg>
  `;
  let prefsCache = { hiddenByDefault: false };

  const svgTemplateContainer = document.createElement("div");
  function parseSvgTemplate(html) {
    svgTemplateContainer.innerHTML = html;
    return svgTemplateContainer.firstElementChild;
  }
  const EXPAND_SVG_TMPL = parseSvgTemplate(EXPAND_SVG);
  const COLLAPSE_SVG_TMPL = parseSvgTemplate(COLLAPSE_SVG);

  function setToggleIcon(btn, collapsed) {
    const tmpl = collapsed ? EXPAND_SVG_TMPL : COLLAPSE_SVG_TMPL;
    const existing = btn.firstElementChild;
    if (existing?.getAttribute?.("viewBox") === tmpl.getAttribute("viewBox")) {
      const path = existing.querySelector("path, rect");
      const tmplPath = tmpl.querySelector("path, rect");
      if (path && tmplPath && path.getAttribute("d") === tmplPath.getAttribute("d")) return;
    }
    btn.replaceChildren(tmpl.cloneNode(true));
    btn.setAttribute("aria-label", collapsed ? "Expand" : "Collapse");
    btn.setAttribute("title", collapsed ? "Expand" : "Collapse");
  }

  // ---------- Utilities ----------
  function getConversationKey() {
    return `${STORAGE_KEY_PREFIX}:${location.host}${location.pathname}`;
  }

  // FNV-1a. Used to derive a stable id for a prompt when the markup gives us
  // no id of its own — see stableIdForElement.
  function hashString(value) {
    let h = 0x811c9dc5;
    const s = String(value || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  function safeAttrSelector(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return String(value).replace(/"/g, '\\"');
  }

  // Stamps the running version on <html>. Content scripts are invisible from
  // the page, so without this there is no way to tell whether a browser is
  // running the build you just changed or a stale one still in memory.
  function stampBuildVersion() {
    try {
      const version = chrome?.runtime?.getManifest?.().version;
      if (version) document.documentElement.setAttribute(`data-${EXT_NS}-version`, version);
    } catch {
      /* no runtime (tests, or a torn-down extension context) */
    }
  }

  function applyThemeFromDom() {
    const theme = CGXDom.detectTheme();
    if (theme) document.documentElement.setAttribute("data-cgx-theme", theme);
    else document.documentElement.removeAttribute("data-cgx-theme");
  }

  function isChatRoute(pathname = location.pathname) {
    return CGXDom.isChatRoute(pathname);
  }

  function removeInjectedUI() {
    document.getElementById(SIDEBAR_ID)?.remove();
    document.getElementById("cgx-show-pill")?.remove();
    document.querySelectorAll(`.${EXT_NS}-toggle, .${EXT_NS}-toggle-wrap`).forEach((el) => el.remove());
  }

  function classifyMutations(records) {
    let hasChange = false;
    let hasRemoval = false;
    for (const m of records) {
      if (m.type !== "childList") continue;
      if (!hasChange && m.addedNodes) {
        for (const node of m.addedNodes) {
          if (CGXDom.containsMessage(node)) { hasChange = true; break; }
        }
      }
      if (m.removedNodes) {
        for (const node of m.removedNodes) {
          if (CGXDom.containsMessage(node)) {
            hasChange = true;
            hasRemoval = true;
            break;
          }
        }
      }
      if (hasChange && hasRemoval) break;
    }
    return { hasChange, hasRemoval };
  }

  /**
   * A key for a turn that survives ChatGPT unmounting and remounting it.
   *
   * Order matters. An id we already stamped wins, then whatever id the markup
   * exposes, then the absolute turn number. Only if all of those are missing do
   * we fall back to hashing the prompt text — remounting must not mint a new
   * id, or the sidebar fills up with duplicates of the same question.
   */
  function stableIdForElement(el, idx, role) {
    const existing = el.getAttribute(`data-${EXT_NS}-id`);
    if (existing) return existing;

    let base = CGXDom.stableKey(el);
    if (!base) {
      const turn = CGXDom.turnNumber(el);
      if (turn != null) base = `turn${turn}`;
    }
    if (!base && role === CGXDom.ROLE_USER) {
      // Two prompts with identical text would collide; upsertUserEntry
      // disambiguates when it sees both mounted at once.
      base = `h${hashString((el.textContent || "").replace(/\s+/g, " ").trim())}`;
    }
    if (!base) base = `${idx.toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

    const id = `${EXT_NS}_${base}`;
    el.setAttribute(`data-${EXT_NS}-id`, id);
    return id;
  }

  function ensureSidebar() {
    let sb = document.getElementById(SIDEBAR_ID);
    if (sb) return sb;

    sb = document.createElement("div");
    sb.id = SIDEBAR_ID;
    sb.classList.add("cgx-hidden");
    sb.setAttribute("aria-hidden", "true");

    sb.innerHTML = `
      <div id="cgx-header">
        <div id="cgx-title-row">
          <label id="cgx-hidden-default-row" for="cgx-hidden-default">
            <span>Hidden by Default</span>
            <span class="cgx-switch">
              <input type="checkbox" id="cgx-hidden-default" />
              <span class="cgx-switch-track" aria-hidden="true"></span>
            </span>
          </label>
          <button class="cgx-btn cgx-icon-btn" id="cgx-hide" title="Hide sidebar (Alt+N to show again)" aria-label="Hide sidebar">
            ${MINUS_SVG}
          </button>
        </div>
        <input id="cgx-search" placeholder="Search questions…" />
        <div id="cgx-actions">
          <button class="cgx-btn" id="cgx-refresh" title="Rescan messages">Refresh</button>
          <button class="cgx-btn" id="cgx-collapse-all">Collapse all</button>
          <button class="cgx-btn" id="cgx-expand-all">Expand all</button>
        </div>
      </div>
      <div id="cgx-list"></div>
    `;

    document.documentElement.appendChild(sb);
    ensureShowPill();

    // Hide button
    sb.querySelector("#cgx-hide").addEventListener("click", () => hideSidebar());

    // Search filter
    const search = sb.querySelector("#cgx-search");
    search.addEventListener("input", scheduleSearchRender);
    sb.querySelector("#cgx-list").addEventListener("click", onListClick);

    // Refresh: also forget the resolved DOM strategy, so a manual refresh can
    // recover from ChatGPT swapping its markup mid-session.
    sb.querySelector("#cgx-refresh").addEventListener("click", () => {
      CGXDom.resetStrategy();
      scanAndRender({ force: true });
    });

    // Collapse/Expand all
    sb.querySelector("#cgx-collapse-all").addEventListener("click", () => setAllAssistantCollapsed(true));
    sb.querySelector("#cgx-expand-all").addEventListener("click", () => setAllAssistantCollapsed(false));

    const hiddenDefaultToggle = sb.querySelector("#cgx-hidden-default");
    syncHiddenByDefaultToggle(sb);
    hiddenDefaultToggle.addEventListener("change", () => {
      setHiddenByDefault(hiddenDefaultToggle.checked);
    });

    return sb;
  }

  function ensureShowPill() {
    if (!isChatRoute()) return null;
    let pill = document.getElementById("cgx-show-pill");
    if (pill) return pill;

    pill = document.createElement("div");
    pill.id = "cgx-show-pill";
    pill.setAttribute("aria-label", "Show sidebar (Alt+N)");
    pill.setAttribute("title", "Show sidebar (Alt+N)");
    pill.innerHTML = BOOKMARK_SVG;

    pill.addEventListener("click", () => showSidebar());

    document.documentElement.appendChild(pill);
    return pill;
  }

  function isSidebarHidden(sb) {
    return !!sb?.classList?.contains("cgx-hidden");
  }

  function showSidebar() {
    const sb = ensureSidebar();
    sb.classList.remove("cgx-hidden");
    sb.setAttribute("aria-hidden", "false");
    document.getElementById("cgx-show-pill")?.remove();
  }

  function hideSidebar() {
    const sb = ensureSidebar();
    sb.classList.add("cgx-hidden");
    sb.setAttribute("aria-hidden", "true");
    ensureShowPill();
  }

  function applySidebarDefaultVisibility() {
    if (prefsCache.hiddenByDefault) hideSidebar();
    else showSidebar();
  }

  // ---------- Storage ----------
  async function loadState() {
    const key = getConversationKey();
    const res = await chrome.storage.local.get([key]);
    return normalizeState(res[key]);
  }

  let saveStateTimer = null;
  function saveState(state) {
    if (saveStateTimer) clearTimeout(saveStateTimer);
    saveStateTimer = setTimeout(() => {
      saveStateTimer = null;
      const key = getConversationKey();
      chrome.storage.local.set({ [key]: state });
    }, 300);
  }
  async function saveStateNow(state) {
    if (saveStateTimer) { clearTimeout(saveStateTimer); saveStateTimer = null; }
    const key = getConversationKey();
    await chrome.storage.local.set({ [key]: state });
  }

  function normalizePrefs(raw) {
    const prefs = raw && typeof raw === "object" ? raw : {};
    const hasHiddenByDefault = Object.prototype.hasOwnProperty.call(prefs, "hiddenByDefault");
    const hasExpandByDefault = Object.prototype.hasOwnProperty.call(prefs, "expandByDefault");
    const hiddenByDefault = hasHiddenByDefault ? !!prefs.hiddenByDefault : hasExpandByDefault ? !prefs.expandByDefault : false;
    return {
      hiddenByDefault
    };
  }

  async function loadPrefs() {
    const res = await chrome.storage.local.get([PREFS_KEY]);
    return normalizePrefs(res[PREFS_KEY]);
  }

  async function savePrefs(prefs = prefsCache) {
    const next = normalizePrefs(prefs);
    await chrome.storage.local.set({ [PREFS_KEY]: next });
  }

  async function setHiddenByDefault(value) {
    prefsCache.hiddenByDefault = !!value;
    await savePrefs(prefsCache);
  }

  function syncHiddenByDefaultToggle(root = document) {
    const toggle = root.querySelector?.("#cgx-hidden-default");
    if (toggle) toggle.checked = !!prefsCache.hiddenByDefault;
  }

  // ---------- Collapse logic ----------
  //
  // Stored as a conversation-wide default plus per-answer overrides, not as a
  // set of collapsed ids. ChatGPT only mounts a window of the thread, so
  // "Collapse all" can never reach every answer at the moment it is clicked —
  // recording it as a default is what makes answers arrive already folded when
  // they finally mount.
  //
  // `defaultCollapsedUpTo` pins the default to answers that existed when the
  // button was pressed, so a reply you ask for afterwards isn't folded away
  // while it is still being written.
  function normalizeState(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    if (s.overrides || typeof s.defaultCollapsed === "boolean") {
      return {
        defaultCollapsed: !!s.defaultCollapsed,
        defaultCollapsedUpTo: Number.isFinite(s.defaultCollapsedUpTo) ? s.defaultCollapsedUpTo : null,
        overrides: { ...(s.overrides || {}) }
      };
    }
    // v1 stored a plain set of collapsed message ids.
    const overrides = {};
    for (const id of Object.keys(s.collapsed || {})) overrides[id] = true;
    return { defaultCollapsed: false, defaultCollapsedUpTo: null, overrides };
  }

  let stateCache = normalizeState(null);

  // Mirrors stateCache.defaultCollapsed onto <html>, where styles.css can see
  // it. This is what folds a freshly mounted answer before it is painted,
  // rather than after the next scan catches up with it.
  function syncFoldDefaultAttribute() {
    const attr = `data-${EXT_NS}-fold-default`;
    if (stateCache.defaultCollapsed) document.documentElement.setAttribute(attr, "1");
    else document.documentElement.removeAttribute(attr);
  }

  function isCollapsed(messageId, el) {
    const overrides = stateCache.overrides;
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, messageId)) return !!overrides[messageId];
    if (!stateCache.defaultCollapsed) return false;
    const limit = stateCache.defaultCollapsedUpTo;
    if (limit == null) return true;
    const turn = el ? CGXDom.turnNumber(el) : null;
    return turn == null ? true : turn <= limit;
  }

  function setCollapsed(messageId, value, el) {
    stateCache.overrides = stateCache.overrides || {};
    // Record only a deviation from the default: drop any existing override,
    // see what the default gives, and re-add one only if it disagrees. Keeping
    // the map sparse is what lets "Collapse all" keep applying to answers that
    // have not mounted yet.
    delete stateCache.overrides[messageId];
    if (isCollapsed(messageId, el) !== !!value) stateCache.overrides[messageId] = !!value;
    saveState(stateCache);
  }

  // Highest turn number we know about, mounted or merely indexed.
  function highestKnownTurn(scan) {
    let max = null;
    for (const entry of indexById.values()) {
      if (CGXOrder.hasTurn(entry) && (max == null || entry.turn > max)) max = entry.turn;
    }
    for (const t of scan?.turns || []) {
      const n = CGXDom.turnNumber(t.el);
      if (n != null && (max == null || n > max)) max = n;
    }
    return max;
  }

  function injectToggleForAssistant(blockEl, messageId) {
    const content = CGXDom.assistantContent(blockEl);
    if (!content || CGXDom.isComposer(content)) return null;

    let wrap = blockEl.querySelector?.(`.${EXT_NS}-toggle-wrap`);
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = `cgx-toggle-row ${EXT_NS}-toggle-wrap`;
    }

    let btn = wrap.querySelector?.(`button.${EXT_NS}-toggle`);
    if (!btn) {
      const existing = blockEl.querySelector?.(`button.${EXT_NS}-toggle`);
      if (existing) btn = existing;
    }

    if (!btn) {
      btn = document.createElement("button");
      btn.className = "cgx-toggle cgx-toggle-btn " + `${EXT_NS}-toggle`;
      btn.type = "button";
    }

    if (!wrap.contains(btn)) wrap.appendChild(btn);
    const parent = content?.parentElement || blockEl;
    if (parent && !parent.contains(wrap)) {
      parent.insertBefore(wrap, content);
    }

    const apply = () => {
      const collapsed = isCollapsed(messageId, blockEl);
      content.classList.toggle("cgx-collapsed", collapsed);
      // Explicit opt-out of the fold-everything default above.
      content.classList.toggle("cgx-expanded", !collapsed);
      setToggleIcon(btn, collapsed);
    };

    btn.dataset.cgxTarget = messageId;

    if (!btn.dataset?.cgxBound) {
      btn.dataset.cgxBound = "1";
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const targetId = btn.dataset.cgxTarget;
        if (!targetId) return;
        const targetEl = document.querySelector(`[data-${EXT_NS}-id="${safeAttrSelector(targetId)}"]`);
        if (!targetEl) return;
        const targetContent = CGXDom.assistantContent(targetEl);
        if (!targetContent) return;
        const next = !isCollapsed(targetId, targetEl);
        setCollapsed(targetId, next, targetEl);
        targetContent.classList.toggle("cgx-collapsed", next);
        targetContent.classList.toggle("cgx-expanded", !next);
        setToggleIcon(btn, next);
      });
    }

    apply();
    return btn;
  }

  async function setAllAssistantCollapsed(value) {
    const scan = CGXDom.scanTurns();

    // Set the conversation default and clear every per-answer deviation. The
    // answers currently on screen are updated below; the ones ChatGPT hasn't
    // mounted pick this up from the default when they appear.
    stateCache.defaultCollapsed = !!value;
    stateCache.overrides = {};
    stateCache.defaultCollapsedUpTo = value ? highestKnownTurn(scan) : null;
    syncFoldDefaultAttribute();

    pauseObserver();
    try {
      for (let i = 0; i < scan.assistant.length; i++) {
        const el = scan.assistant[i];
        if (CGXDom.isComposer(el)) continue;
        injectToggleForAssistant(el, stableIdForElement(el, i, CGXDom.ROLE_ASSISTANT));
      }
    } finally {
      resumeObserver();
    }

    await saveStateNow(stateCache);
  }

  // ---------- Sidebar index ----------
  // Prompts accumulate in `indexById` (keyed by a stable id) instead of being
  // rebuilt from the DOM on every scan. ChatGPT virtualizes/windows long
  // conversations, so questions that scroll out of view leave the DOM; keeping
  // them here is what lets the sidebar list *all* prompts in long chats.
  let indexById = new Map(); // stableId -> {id, el, title, titleLower, turn, rank, seq, idx, anchorHint}
  let discoverySeq = 0;
  let currentIndex = []; // ordered snapshot of indexById, used for rendering
  let lastRenderedFilter = "";
  let lastUserSignature = "";
  let lastScanTurns = [];
  let forceFullScan = true;
  let searchRenderTimer = null;

  function setCurrentIndex(nextIndex) {
    currentIndex = nextIndex || [];
  }

  function resetScanState() {
    indexById.clear();
    discoverySeq = 0;
    setCurrentIndex([]);
    lastUserSignature = "";
    lastScanTurns = [];
    forceFullScan = true;
    apiOrder = null;
    apiLoadedForPath = "";
    CGXTitle.reset();
    CGXDom.resetStrategy();
  }

  function clearSearchRenderTimer() {
    if (!searchRenderTimer) return;
    clearTimeout(searchRenderTimer);
    searchRenderTimer = null;
  }

  function getSidebarFilterValue(root = document.getElementById(SIDEBAR_ID)) {
    const input = root?.querySelector?.("#cgx-search");
    return (input?.value || "").trim().toLowerCase();
  }

  function scheduleSearchRender() {
    clearSearchRenderTimer();
    searchRenderTimer = setTimeout(() => {
      searchRenderTimer = null;
      const q = getSidebarFilterValue();
      if (q === lastRenderedFilter) return;
      renderList(currentIndex, q);
      lastRenderedFilter = q;
    }, SEARCH_INPUT_DEBOUNCE_MS);
  }

  // ---------- Jumping to a prompt ----------
  // The sidebar lists every prompt, but ChatGPT only mounts a window of them,
  // so the one being clicked often has no element yet. Look for it, then fall
  // back to scrolling the thread until ChatGPT renders it.
  const HUNT_ATTEMPTS = 60;
  // Consecutive passes the mounted span may fail to change before we call it
  // the end of the thread. It has to outlast the shell fetching history,
  // measured live at around half a second; the hunt used to give up after one
  // wait, which is why a far click did nothing at all.
  const HUNT_STALL_PASSES = 8;
  const HUNT_MOUNT_TIMEOUT_MS = 300;
  const SETTLE_PASSES = 6;
  const SETTLE_PAUSE_MS = 90;
  const POLL_STEP_MS = 30;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Poll until `predicate` returns something truthy, or give up. Used instead
  // of a fixed number of frames because how long ChatGPT takes to render a
  // freshly scrolled-to turn varies a lot with thread length.
  async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = predicate();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await sleep(POLL_STEP_MS);
    }
  }

  function messageElement(messageId) {
    if (!messageId) return null;
    const safe = safeAttrSelector(messageId);
    // Queried separately, not as one comma selector: the container wraps the
    // message, so a combined query would return the container by document
    // order. Callers need the message itself when it exists — it is what the
    // turn scan yields, and what expanding the answer below it keys off.
    return (
      // Octane shell: the turn element itself carries the message id as its
      // element id, tagged with data-message-role.
      document.querySelector(`[data-message-role][id="${safe}"]`) ||
      document.querySelector(`[data-message-id="${safe}"]`) ||
      // App shell: messages are keyed by the pair's data-turn-key; the
      // assistant's key carries the ":a" scope stableKey gave it. The adapter
      // owns turning that back into an element, because the role attribute
      // may sit on a label beside the message rather than on the message.
      (messageId.endsWith(":a")
        ? CGXDom.messageElementForKey(messageId.slice(0, -2), CGXDom.ROLE_ASSISTANT)
        : CGXDom.messageElementForKey(messageId, CGXDom.ROLE_USER)) ||
      // Placeholder that survives when the message itself is unmounted; still
      // worth scrolling to.
      document.querySelector(`[data-turn-id-container="${safe}"]`)
    );
  }

  // Everything mounted that we can place in the conversation, as
  // {position, el}. Positions come from the conversation API when it
  // answered, and from the sidebar index itself when it did not.
  function mountedPositions() {
    const fromIndex = new Map();
    if (!apiOrder) {
      for (let i = 0; i < currentIndex.length; i++) {
        const key = currentIndex[i].messageId;
        if (key) fromIndex.set(key, i);
      }
    }
    const out = [];
    for (const el of CGXDom.scanTurns().user) {
      const key = CGXDom.stableKey(el);
      if (!key) continue;
      const position = apiOrder ? apiOrder.get(key) : fromIndex.get(key);
      if (position == null) continue;
      out.push({ position, el });
    }
    return out;
  }

  /**
   * The stretch of the conversation the shell has on screen, as the first and
   * last positions and the turn element at each end.
   *
   * Only turns with a real height count. This shell pins the first and last
   * turns of a thread in the DOM permanently, as scroll anchors laid out at
   * zero height — on a 20-prompt thread the mounted set reads {0, 1, 18, 19}
   * while you sit at the top. Counting those, the span covers the whole
   * conversation, every target looks like it is already on screen, and the
   * hunt concludes there is nowhere to scroll.
   */
  function mountedSpan() {
    let lo = null;
    let hi = null;
    let loEl = null;
    let hiEl = null;
    for (const item of mountedPositions()) {
      if (item.el.getBoundingClientRect().height <= 0) continue;
      if (lo == null || item.position < lo) {
        lo = item.position;
        loEl = item.el;
      }
      if (hi == null || item.position > hi) {
        hi = item.position;
        hiEl = item.el;
      }
    }
    return lo == null ? null : { lo, hi, loEl, hiEl };
  }

  function targetPosition(entry) {
    if (apiOrder && entry.apiIndex != null) return entry.apiIndex;
    const i = currentIndex.indexOf(entry);
    return i < 0 ? null : i;
  }

  /**
   * One coarse guess at where in the thread an entry lies.
   *
   * Measured against the sidebar list rather than the API's message numbering,
   * because the guess is "how far down the list of prompts is this one" and
   * the list is what the reader clicked. The two differ: API positions count
   * answers too, and count extra ones for a turn that produced several
   * messages, so the same prompt sits at a different fraction in each.
   *
   * Only ever a seed for the walk, and only on a pass where the walk knows
   * nothing yet. Treating a fraction of scrollHeight as a *destination* is
   * what made jumping unpredictable, and this does not: the fraction assumes
   * every turn is the same height, and measured on one thread they run from
   * 796 to 2121px, so it is wrong — but wrong by a turn or two rather than by
   * the length of the conversation, and the walk closes that from there.
   *
   * It is worth a great deal. On an 18-prompt thread with answers expanded,
   * jumping to the last prompt: 16 passes and 6.7s walking from the top, 1
   * pass and 0.14s seeded. On a thread of image-heavy turns, worst case over
   * nine jumps went 3.0s to 1.7s.
   */
  function seekNear(scroller, entry) {
    const listed = currentIndex.indexOf(entry);
    const last = currentIndex.length - 1;
    if (listed < 0 || last <= 0) return false;
    const reach = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (reach <= 0) return false;
    scroller.scrollTop = Math.round((listed / last) * reach);
    return true;
  }

  function findScroller() {
    const anchor =
      document.querySelector("[data-message-id]") ||
      document.querySelector("[data-message-role]") ||
      document.querySelector("[data-conversation-role]") ||
      CGXDom.conversationRoot();
    let el = anchor?.parentElement;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 32) {
        const overflowY = getComputedStyle(el).overflowY;
        if (overflowY === "auto" || overflowY === "scroll") return el;
      }
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  // Scroller coordinates: 0 for the document, whose element rects already
  // count from the viewport, and the scroller's own offset otherwise.
  function scrollerOrigin(scroller) {
    if (
      scroller === document.scrollingElement ||
      scroller === document.documentElement ||
      scroller === document.body
    ) {
      return 0;
    }
    return scroller.getBoundingClientRect?.().top || 0;
  }

  /**
   * Scroll clear of `edge`, by at least a screen, in the given direction.
   *
   * Monotonic by construction: of the two candidates — the far side of the
   * turn, and a screenful on from here — it takes whichever lies further
   * along. See huntForMessage for why the first alone deadlocks.
   */
  function stepPast(scroller, edge, up) {
    const viewport = scroller.clientHeight || window.innerHeight || 600;
    const origin = scrollerOrigin(scroller);
    const rect = edge.getBoundingClientRect();
    const from = scroller.scrollTop;
    const nudge = Math.round(viewport * 0.9);
    const clear = up ? from + rect.top - origin : from + rect.bottom - origin - viewport;
    scroller.scrollTop = up ? Math.min(from - nudge, clear) : Math.max(from + nudge, clear);
  }

  /**
   * Scroll until the wanted turn mounts.
   *
   * Walks *turns*, not absolute positions: each pass clears the turn at the
   * near end of the mounted span, which is the shell's own cue to mount what
   * lies beyond it. Absolute offsets are not a coordinate space that holds
   * still here — the shell reserves no space for history it has not loaded,
   * so scrollHeight describes the loaded slice and nothing more, 2954px for
   * eighteen prompts, measured live, swinging to 13616px on a longer thread.
   * Planning a position in that space lands somewhere arbitrary, which is
   * what made jumping take an unpredictable number of clicks.
   *
   * Every step is monotonic — at least a screen further on, and never back.
   * That matters more than it sounds. Aligning a turn to the viewport is an
   * *absolute* move, so on a thread of tall turns it snaps backwards: traced
   * live on an answer carrying ten images, a pass went 8460 → 9131 on the
   * alignment and 9131 → 8461 on the nudge, a net gain of one pixel, and
   * consecutive passes came out byte-identical. The hunt sat there until it
   * gave up. Taking whichever of the two lands further along removes the
   * deadlock, and the floor guarantees progress whatever the turn heights.
   *
   * The aim is the far side of the whole turn, not of the prompt inside it.
   * On the lazy shell the outermost mounted turn ends where the loaded slice
   * ends, so that one step reaches the boundary where fetching happens; on a
   * shell that reserves placeholder space it is a bounded step just past the
   * mounted window, which is what keeps this from bouncing between the two
   * ends of a thread without ever landing in the middle.
   *
   * Termination is a stall count, not a failed scroll. scrollTop refusing to
   * move means "this is as far as the loaded slice goes", and resting there
   * is precisely what makes the shell fetch more — measured at roughly half a
   * second, during which the span does not budge. Reading that as the end of
   * the thread is what made a far click do nothing.
   */
  async function huntForMessage(entry) {
    if (!entry.messageId) return null;
    const position = targetPosition(entry);
    if (position == null) return null;

    const scroller = findScroller();
    if (!scroller) return null;
    let stalled = 0;
    let seeded = false;
    let previousSpan = "";

    for (let attempt = 0; attempt < HUNT_ATTEMPTS; attempt++) {
      const found = messageElement(entry.messageId);
      if (found) return found;

      const span = mountedSpan();
      if (!span) break;

      // Inside the mounted span yet absent from the DOM: scrolling further in
      // either direction cannot produce it.
      if (position >= span.lo && position <= span.hi) break;

      const up = position < span.lo;
      // Far away and nothing known yet: guess once, then walk. Close by, walk
      // from the start — the walk would arrive in a pass or two anyway, and a
      // guess could only throw it off.
      const distance = up ? span.lo - position : position - span.hi;
      if (!seeded && distance > 2 && seekNear(scroller, entry)) {
        seeded = true;
      } else {
        const edge = CGXDom.turnBlock(up ? span.loEl : span.hiEl);
        if (!edge) break;
        stepPast(scroller, edge, up);
      }

      const spanKey = `${span.lo}:${span.hi}`;
      stalled = spanKey === previousSpan ? stalled + 1 : 0;
      if (stalled >= HUNT_STALL_PASSES) break;
      previousSpan = spanKey;

      const landed = await waitFor(() => messageElement(entry.messageId), HUNT_MOUNT_TIMEOUT_MS);
      if (landed) return landed;
    }
    return messageElement(entry.messageId);
  }

  /**
   * Bring a turn to rest near the top of the viewport.
   *
   * Scrolling to a turn is not a single operation. Landing there makes ChatGPT
   * mount the turns around it, which changes the height of everything above
   * and shifts the target out from under the scroll — a smooth scroll gets
   * abandoned mid-flight and stops short, which is why a jump used to need a
   * second click. So: jump instantly, let the thread relayout, look at where
   * the target actually ended up, and correct until it stays put.
   */
  async function settleOnElement(entry, initial) {
    let el = initial;
    const scroller = findScroller();
    for (let pass = 0; pass < SETTLE_PASSES; pass++) {
      if (!el?.isConnected) {
        el = entry.messageId ? await waitFor(() => messageElement(entry.messageId), HUNT_MOUNT_TIMEOUT_MS) : null;
        if (!el) return null;
      }

      const rect = el.getBoundingClientRect();
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      const restingNearTop = rect.top >= 0 && rect.top <= Math.max(120, viewportHeight * 0.5);
      if (restingNearTop) return el;

      // The last turns of a thread cannot be brought to the top — there is
      // not a screenful below them to scroll up, exactly as the final line of
      // a document cannot be. Once the scroller is at its limit and the turn
      // is on screen, this is as settled as it gets; pressing on just spins.
      const atLimit =
        scroller && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 2;
      if (atLimit && rect.top >= 0 && rect.bottom <= viewportHeight) return el;

      // "auto", never "smooth" — an instant scroll cannot be interrupted by
      // the relayout it triggers.
      el.scrollIntoView({ behavior: "auto", block: "start" });
      await sleep(SETTLE_PAUSE_MS);
      if (entry.messageId) el = messageElement(entry.messageId) || el;
    }
    return el;
  }

  function flashElement(el) {
    el.classList.remove("cgx-highlight");
    void el.offsetWidth;
    el.classList.add("cgx-highlight");
    setTimeout(() => el?.classList?.remove("cgx-highlight"), 1300);
  }

  let revealInFlight = false;
  async function revealEntry(entry) {
    if (!entry || revealInFlight) return;
    revealInFlight = true;
    try {
      let el = entry.el?.isConnected ? entry.el : messageElement(entry.messageId);
      if (!el) el = await huntForMessage(entry);
      if (!el) return;
      el = (await settleOnElement(entry, el)) || el;
      if (!el.isConnected) return;
      entry.el = el;
      // Deliberately does not unfold the answer. Jumping to a prompt is
      // navigation; undoing a fold the reader asked for is not part of it.
      flashElement(el);
    } finally {
      revealInFlight = false;
    }
  }

  function handleIndexItemClick(it) {
    void revealEntry(it);
  }

  function onListClick(event) {
    const card = event?.target?.closest?.(".cgx-item[data-cgx-id]");
    if (!card) return;
    const itemId = card.getAttribute("data-cgx-id");
    if (!itemId) return;
    handleIndexItemClick(indexById.get(itemId));
  }

  // When ChatGPT switches conversations it swaps the thread in place, and for
  // a moment the outgoing conversation's turns are still mounted. Without this
  // they get indexed into the incoming conversation's list, where they linger
  // because the index is cumulative.
  let staleMessageKeys = null;
  let staleGuardUntil = 0;
  let staleForPath = "";

  function beginConversationSwitch(targetPath) {
    // Both the link click and the URL poll call this for the same navigation.
    // Only the first may snapshot: by the time the second runs, turns from the
    // *incoming* conversation may already be mounted, and marking those stale
    // would hide the very questions we are switching to.
    if (staleMessageKeys && staleForPath === targetPath) return;
    staleForPath = targetPath;
    const keys = new Set();
    for (const el of document.querySelectorAll("[data-message-id], [data-turn-id], [data-message-role], [data-conversation-role]")) {
      const key = CGXDom.stableKey(el);
      if (key) keys.add(key);
    }
    staleMessageKeys = keys.size ? keys : null;
    staleGuardUntil = Date.now() + STALE_GUARD_MS;
  }

  function dropStaleTurns(scan) {
    if (!staleMessageKeys) return scan;
    if (Date.now() > staleGuardUntil) {
      // Safety valve: never let the guard wedge the sidebar shut, e.g. if the
      // incoming conversation happens to be the one we just left.
      staleMessageKeys = null;
      return scan;
    }

    const keep = scan.turns.filter((t) => {
      const key = CGXDom.stableKey(t.el);
      return key == null || !staleMessageKeys.has(key);
    });
    if (keep.length === scan.turns.length) {
      staleMessageKeys = null;
      return scan;
    }

    const user = [];
    const assistant = [];
    for (const t of keep) {
      if (t.role === CGXDom.ROLE_USER) user.push(t.el);
      else if (t.role === CGXDom.ROLE_ASSISTANT) assistant.push(t.el);
    }
    return { strategy: scan.strategy, turns: keep, user, assistant };
  }

  function renderIfNeeded(changed, q) {
    if (changed || q !== lastRenderedFilter || forceFullScan) {
      renderList(currentIndex, q);
      lastRenderedFilter = q;
    }
  }

  // Insert or refresh a prompt in the cumulative store. Returns the entry plus
  // whether the ordered view needs rebuilding (new entry, or title/turn
  // changed). A moved DOM node (same id) just refreshes `el` silently.
  function upsertUserEntry(el, domIndex, seenThisScan) {
    let id = stableIdForElement(el, domIndex, CGXDom.ROLE_USER);

    // Two different prompts resolved to the same id — only possible via the
    // text-hash fallback, when a question was asked twice verbatim. Give the
    // later one its own id so both stay listed.
    if (seenThisScan?.has(id)) {
      let suffix = 2;
      while (seenThisScan.has(`${id}#${suffix}`)) suffix++;
      id = `${id}#${suffix}`;
      el.setAttribute(`data-${EXT_NS}-id`, id);
    }
    seenThisScan?.add(id);

    const title = CGXTitle.forElement(el) || "[Media]";
    const turn = CGXDom.turnNumber(el);
    const existing = indexById.get(id);
    if (!existing) {
      const entry = {
        id,
        el,
        messageId: CGXDom.stableKey(el),
        title,
        titleLower: title.toLowerCase(),
        turn,
        rank: null,
        apiIndex: null,
        seq: discoverySeq++,
        idx: 0,
        anchorHint: ""
      };
      indexById.set(id, entry);
      return { entry, changed: true };
    }

    existing.el = el;
    if (!existing.messageId) existing.messageId = CGXDom.stableKey(el);
    let changed = false;
    // The API text is the whole prompt; the DOM version is whatever survived
    // rendering, so don't let a rescan downgrade it.
    if (existing.apiIndex == null && existing.title !== title) {
      existing.title = title;
      existing.titleLower = title.toLowerCase();
      changed = true;
    }
    // Never clobber a known turn number with null. Ordering switches to
    // relative ranks the moment a single entry loses its number, so a
    // transient read failure must not flip the whole list.
    if (turn != null && existing.turn !== turn) {
      existing.turn = turn;
      changed = true;
    }
    return { entry: existing, changed };
  }

  // ---------- Conversation API ----------
  // The API is authoritative for *which* prompts exist and in what order; the
  // DOM only supplies live elements to scroll to and fold. Everything here
  // degrades to null/no-op if the fetch fails, leaving the DOM path in charge.
  let apiOrder = null; // messageId -> position on the active branch
  let apiLoadedForPath = "";

  function mergeApiMessages(messages) {
    const keep = new Set();

    for (const message of messages) {
      if (message.role !== CGXDom.ROLE_USER) continue;
      const id = `${EXT_NS}_${message.id}`;
      keep.add(id);
      const title = CGXTitle.fromApiMessage(message);
      const existing = indexById.get(id);
      if (existing) {
        existing.apiIndex = message.index;
        existing.messageId = message.id;
        if (existing.title !== title) {
          existing.title = title;
          existing.titleLower = title.toLowerCase();
        }
        continue;
      }
      indexById.set(id, {
        id,
        el: null,
        messageId: message.id,
        title,
        titleLower: title.toLowerCase(),
        turn: null,
        rank: null,
        apiIndex: message.index,
        seq: discoverySeq++,
        idx: 0,
        anchorHint: ""
      });
    }

    // Drop anything the API didn't list. A prompt that is on screen right now
    // is on the active branch by definition, so it survives even if it arrived
    // after the fetch; the rest are abandoned edit branches or leftovers from
    // a conversation we already navigated away from.
    for (const [id, entry] of Array.from(indexById)) {
      if (keep.has(id) || entry.el?.isConnected) continue;
      indexById.delete(id);
    }
  }

  async function loadFromApi(epoch) {
    const conversationId = CGXApi.conversationIdFromPath();
    if (!conversationId) return;

    const result = await CGXApi.fetchConversation(conversationId);
    if (!result || epoch !== routeEpoch) return;

    apiOrder = result.order;
    apiLoadedForPath = location.pathname;
    mergeApiMessages(result.messages);
    rebuildOrderedIndex();
    renderList(currentIndex, getSidebarFilterValue());
    // Re-attach element references for whatever ChatGPT has actually mounted.
    forceFullScan = true;
    await scanAndRender();
  }

  function mergeUserNodesIntoIndex(userNodes) {
    let changed = false;
    const seenThisScan = new Set();
    const observed = [];

    for (let i = 0; i < userNodes.length; i++) {
      const el = userNodes[i];
      if (CGXDom.isComposer(el)) continue;
      const { entry, changed: entryChanged } = upsertUserEntry(el, i, seenThisScan);
      if (entryChanged) changed = true;
      observed.push(entry);
    }

    // Keep relative ranks current even when absolute turn numbers are
    // available, so ordering survives ChatGPT dropping that attribute later.
    if (observed.length && CGXOrder.reconcile(observed, indexById.values())) changed = true;
    return changed;
  }

  // Rebuild the ordered render snapshot from the store. Turn-number collisions
  // (editing a prompt spawns a new branch that reuses turn numbers) are resolved
  // in favour of the live in-DOM entry, pruning the stale branch from the store.
  function rebuildOrderedIndex() {
    const entries = Array.from(indexById.values());
    if (!entries.length) {
      setCurrentIndex([]);
      return;
    }

    if (entries.every(CGXOrder.hasTurn)) {
      const byTurn = new Map();
      for (const e of entries) {
        const prev = byTurn.get(e.turn);
        if (!prev) {
          byTurn.set(e.turn, e);
          continue;
        }
        const eLive = !!e.el?.isConnected;
        const prevLive = !!prev.el?.isConnected;
        if (eLive !== prevLive ? eLive : e.seq > prev.seq) byTurn.set(e.turn, e);
      }
      if (byTurn.size !== entries.length) {
        const keep = new Set(byTurn.values());
        for (const [id, e] of indexById) {
          if (!keep.has(e)) indexById.delete(id);
        }
      }
    }

    const ordered = CGXOrder.sortEntries(indexById.values());
    for (let i = 0; i < ordered.length; i++) ordered[i].idx = i + 1;
    setCurrentIndex(ordered);
  }

  function renderPlaceholder(text) {
    const list = ensureSidebar().querySelector("#cgx-list");
    const existing = list.firstElementChild;
    if (list.childElementCount === 1 && existing?.classList?.contains("cgx-muted")) {
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    const div = document.createElement("div");
    div.className = "cgx-muted";
    div.textContent = text;
    list.replaceChildren(div);
  }

  function renderList(indexItems, filterLower) {
    const sb = ensureSidebar();
    const list = sb.querySelector("#cgx-list");

    const items = (indexItems || []).filter((it) => {
      if (!filterLower) return true;
      if (typeof it.titleLower === "string") return it.titleLower.includes(filterLower);
      return (it.title || "").toLowerCase().includes(filterLower);
    });

    if (!items.length) {
      renderPlaceholder(filterLower ? "No questions match." : "No questions found.");
      return;
    }

    const existingById = new Map();
    for (const el of list.querySelectorAll(".cgx-item[data-cgx-id]")) {
      existingById.set(el.getAttribute("data-cgx-id"), el);
    }
    list.querySelector(".cgx-muted")?.remove();

    // Keyed, in-place reconciliation. Collecting the cards into a fragment and
    // re-appending would detach every child, which empties the list for an
    // instant and resets its scroll position — so walk the existing nodes and
    // only move the ones that are genuinely out of place. Appending a new
    // question at the end costs exactly one DOM insertion.
    let cursor = list.firstElementChild;
    for (const it of items) {
      let card = existingById.get(it.id);
      if (card) {
        existingById.delete(it.id);
        updateItemCard(card, it);
      } else {
        card = createItemCard(it);
      }
      if (card === cursor) {
        cursor = cursor.nextElementSibling;
        continue;
      }
      list.insertBefore(card, cursor);
    }
    for (const stale of existingById.values()) stale.remove();
  }

  function createItemCard(it) {
    const card = document.createElement("div");
    card.className = "cgx-item";
    const meta = document.createElement("div");
    meta.className = "meta";
    const spanIdx = document.createElement("span");
    spanIdx.textContent = `#${it.idx}`;
    const spanHint = document.createElement("span");
    spanHint.textContent = it.anchorHint || "";
    meta.append(spanIdx, spanHint);
    const q = document.createElement("div");
    q.className = "q";
    q.textContent = it.title || "";
    card.append(meta, q);
    card.setAttribute("data-cgx-id", it.id);
    return card;
  }

  function updateItemCard(card, it) {
    const qEl = card.querySelector(".q");
    if (qEl && qEl.textContent !== (it.title || "")) qEl.textContent = it.title || "";
    const idxEl = card.querySelector(".meta span");
    const idxText = `#${it.idx}`;
    if (idxEl && idxEl.textContent !== idxText) idxEl.textContent = idxText;
  }

  function getNodeSignaturePart(node, idx) {
    if (!node) return `i${idx}`;
    const id =
      node.getAttribute?.("data-message-id") ||
      node.getAttribute?.("data-turn-id") ||
      node.closest?.("[data-turn-key]")?.getAttribute?.("data-turn-key") ||
      node.getAttribute?.(`data-${EXT_NS}-id`) ||
      node.id ||
      `i${idx}`;
    // An id alone cannot tell a remount from no change. In the app shell the
    // identity attribute lives on the *pair* container, which survives its
    // inner subtree being unmounted and rebuilt as you scroll — so the turn
    // comes back as a brand new element, stripped of everything we injected,
    // under an unchanged id. The stamp distinguishes them: only a node this
    // extension has already processed carries one.
    return node.hasAttribute?.(`data-${EXT_NS}-id`) ? id : `${id}!`;
  }

  function buildNodeSignature(nodes) {
    const len = nodes?.length || 0;
    if (!len) return "0";
    // Every node, not a three-point sample of the ends. ChatGPT only mounts a
    // window of turns, so this stays short — and sampling missed a turn
    // remounting in the middle of that window, which is exactly what happens
    // when you scroll back through a long conversation.
    const parts = new Array(len);
    for (let i = 0; i < len; i++) parts[i] = getNodeSignaturePart(nodes[i], i);
    return `${len}:${parts.join("|")}`;
  }

  function syncAssistantToggles(assistantNodes) {
    for (let i = 0; i < assistantNodes.length; i++) {
      const el = assistantNodes[i];
      if (CGXDom.isComposer(el)) continue;
      const id = stableIdForElement(el, i, CGXDom.ROLE_ASSISTANT);
      const existing = el.querySelector?.(`button.${EXT_NS}-toggle`);
      if (!existing || existing.dataset?.cgxBound !== "1") {
        injectToggleForAssistant(el, id);
      }
    }
  }

  async function scanAndRender(options = {}) {
    if (!isChatRoute()) return;
    if (options.force) forceFullScan = true;

    const sb = ensureSidebar();
    const q = getSidebarFilterValue(sb);

    pauseObserver();
    try {
      const scan = dropStaleTurns(CGXDom.scanTurns());
      lastScanTurns = scan.turns;

      const userSignature = buildNodeSignature(scan.user);
      const userChanged = forceFullScan || userSignature !== lastUserSignature;

      // Unconditional: syncAssistantToggles already skips any answer that
      // still has its control, so the cost is one querySelector per mounted
      // answer, and gating it on a signature is what let a remounted answer
      // stay without a fold button.
      syncAssistantToggles(scan.assistant);

      if (userChanged) {
        const changed = mergeUserNodesIntoIndex(scan.user);
        if (changed) rebuildOrderedIndex();
        renderIfNeeded(changed, q);
      } else {
        renderIfNeeded(false, q);
      }

      lastUserSignature = userSignature;
      forceFullScan = false;
    } finally {
      resumeObserver();
    }
  }

  // ---------- Observe & init ----------
  let debounceTimer = null;
  let idleHandle = null;
  let pendingSince = 0;

  function runScheduledScan() {
    debounceTimer = null;
    pendingSince = 0;
    if (idleHandle && window.cancelIdleCallback) {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (window.requestIdleCallback) {
      idleHandle = requestIdleCallback(
        () => {
          idleHandle = null;
          scanAndRender();
        },
        { timeout: IDLE_TIMEOUT_MS }
      );
    } else {
      scanAndRender();
    }
  }

  function scheduleScan() {
    if (!isChatRoute()) return;
    if (observeTarget && !document.contains(observeTarget)) startObserver();
    const now = Date.now();
    if (!pendingSince) pendingSince = now;
    // Plain debouncing never fires while an answer streams, because each
    // token resets it. Clamp the delay by how long we have already waited so
    // a scan always lands within MAX_SCAN_DELAY_MS of the first mutation.
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, MAX_SCAN_DELAY_MS - (now - pendingSince)));
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runScheduledScan, delay);
  }

  let mo = null;
  let observeTarget = null;
  let lastPath = "";
  let routeEpoch = 0;

  function clearScheduledScan() {
    pendingSince = 0;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (idleHandle && window.cancelIdleCallback) {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
  }

  let observerPaused = false;
  function pauseObserver() { observerPaused = true; }
  function resumeObserver() {
    observerPaused = false;
    if (mo) mo.takeRecords();
  }

  function startObserver() {
    const nextTarget = CGXDom.conversationRoot();
    if (mo && observeTarget === nextTarget) return;
    stopObserver();
    observeTarget = nextTarget;
    mo = new MutationObserver((records) => {
      if (observerPaused) return;
      // The new thread rendering is frequently the first observable sign that
      // the route moved, since we cannot hook the page's navigation calls.
      // Catching it here rather than waiting for the next poll tick is what
      // keeps the incoming conversation from being merged into the outgoing
      // conversation's list.
      if (location.pathname !== lastPath) {
        void handleRouteChange();
        return;
      }
      const { hasChange, hasRemoval } = classifyMutations(records);
      if (!hasChange) return;
      if (hasRemoval) forceFullScan = true;
      scheduleScan();
    });
    mo.observe(observeTarget, { childList: true, subtree: true });
  }

  // The observer watches a single node, and the app shell can replace that
  // node mid-conversation. Nothing else would notice: handleRouteChange bails
  // out while the path is unchanged, and the only other re-attach path runs
  // from inside the observer callback that was lost with it. Re-arm here and
  // force one scan, because whatever changed under the old target arrived
  // unseen. Cheap enough for the route poll: an identity check and, in the
  // overwhelmingly common case, nothing else.
  function ensureObserverAttached() {
    if (!isChatRoute()) return;
    const target = CGXDom.conversationRoot();
    if (mo && observeTarget === target && document.contains(observeTarget)) return;
    startObserver();
    forceFullScan = true;
    scheduleScan();
  }

  function stopObserver() {
    if (mo) {
      mo.disconnect();
      mo = null;
    }
    observeTarget = null;
    clearScheduledScan();
  }

  async function activateForChat(epoch) {
    setCurrentIndex([]);
    lastRenderedFilter = "";
    clearSearchRenderTimer();
    resetScanState();
    ensureSidebar();
    // Replace the outgoing conversation's questions straight away — leaving
    // them up while the new thread renders is what made switching feel slow.
    renderPlaceholder("Loading questions…");
    applySidebarDefaultVisibility();
    startObserver();

    // Start the fetch before anything else — it is what fills the sidebar for
    // long threads, and it runs while the DOM scan produces a partial list.
    const apiLoad = loadFromApi(epoch).catch(() => {});

    const loadedState = await loadState();
    if (epoch !== routeEpoch || !isChatRoute()) return;
    stateCache = loadedState;
    stampBuildVersion();
    syncFoldDefaultAttribute();
    await scanAndRender();
    await apiLoad;
  }

  function deactivateForNonChat() {
    stopObserver();
    removeInjectedUI();
    setCurrentIndex([]);
    lastRenderedFilter = "";
    clearSearchRenderTimer();
    resetScanState();
  }

  async function handleRouteChange() {
    const path = location.pathname || "";
    if (path === lastPath) return;
    const epoch = ++routeEpoch;
    const wasChat = isChatRoute(lastPath);
    lastPath = path;
    if (isChatRoute(path)) {
      if (wasChat) beginConversationSwitch(path);
      stopObserver();
      await activateForChat(epoch);
    } else {
      deactivateForNonChat();
    }
  }

  function pathnameFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.href);
      if (url.origin !== location.origin) return null;
      return url.pathname;
    } catch {
      return null;
    }
  }

  function getNavIntentPath(event) {
    if (!event || event.defaultPrevented) return null;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
    const anchor = event.target?.closest?.("a[href]");
    if (!anchor) return null;
    if (anchor.target && anchor.target !== "_self") return null;
    return pathnameFromHref(anchor.getAttribute("href"));
  }

  let navIntentTimer = null;

  // Clicking a conversation link is the earliest notice we get that the thread
  // is about to change — it arrives before the URL does, and unlike pushState
  // the click event crosses into our world. Clearing here is what stops the
  // outgoing conversation's questions from sitting under the new ones.
  function applyFastNavIntent(path) {
    if (!path || path === location.pathname) return;
    if (!isChatRoute(path)) {
      deactivateForNonChat();
      return;
    }

    ensureSidebar();
    applySidebarDefaultVisibility();
    if (!isChatRoute()) return;

    beginConversationSwitch(path);
    renderPlaceholder("Loading questions…");

    // The click might not lead anywhere — a cancelled navigation, or a link
    // handled some other way. Restore what we were showing if the URL never
    // catches up.
    if (navIntentTimer) clearTimeout(navIntentTimer);
    navIntentTimer = setTimeout(() => {
      navIntentTimer = null;
      if (location.pathname === path || location.pathname !== lastPath) return;
      staleMessageKeys = null;
      staleForPath = "";
      renderList(currentIndex, getSidebarFilterValue());
    }, NAV_INTENT_TIMEOUT_MS);
  }

  function installRouteListeners() {
    if (window.__cgxRouteHooked) return;
    window.__cgxRouteHooked = true;
    const notify = () => {
      try { window.dispatchEvent(new Event("cgx:locationchange")); } catch {}
    };
    // No history.pushState wrap: a content script lives in an isolated
    // world, so a wrapper installed here never sees the page's own calls.
    // Route changes are caught by the pathname poll in init(), the click
    // intent listener below, and these event listeners.
    window.addEventListener("popstate", notify, { passive: true });
    window.addEventListener("hashchange", notify, { passive: true });
    if (window.navigation?.addEventListener) {
      window.navigation.addEventListener("navigate", notify);
    }
    document.addEventListener(
      "click",
      (e) => {
        const intentPath = getNavIntentPath(e);
        if (!intentPath) return;
        applyFastNavIntent(intentPath);
      },
      { capture: true, passive: true }
    );
    window.addEventListener("cgx:locationchange", () => handleRouteChange());
  }

  async function init() {
    prefsCache = await loadPrefs();
    installRouteListeners();
    await handleRouteChange();
    applyThemeFromDom();
    const themeObserver = new MutationObserver(() => applyThemeFromDom());
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-color-mode", "data-color-scheme"]
    });
    if (document.body) {
      themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "data-color-mode", "data-color-scheme"]
      });
    }
    let routePollTimer = null;
    function startRoutePoll() {
      if (routePollTimer) return;
      routePollTimer = setInterval(() => {
        handleRouteChange();
        ensureObserverAttached();
      }, ROUTE_POLL_MS);
    }
    function stopRoutePoll() {
      if (!routePollTimer) return;
      clearInterval(routePollTimer);
      routePollTimer = null;
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        stopRoutePoll();
      } else {
        handleRouteChange();
        startRoutePoll();
      }
    });
    if (document.visibilityState !== "hidden") startRoutePoll();

    window.addEventListener("keydown", (e) => {
      if (e.altKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (!isChatRoute()) return;
        const sb = document.getElementById(SIDEBAR_ID);
        if (!sb) return;
        if (isSidebarHidden(sb)) showSidebar();
        else hideSidebar();
      }
    });
  }

  setTimeout(init, INIT_DELAY_MS);
})();
