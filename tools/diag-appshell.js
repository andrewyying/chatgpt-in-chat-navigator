/**
 * Logged-in app-shell diagnostic — paste this whole file into the DevTools
 * console on a logged-in ChatGPT conversation, then run:
 *
 *     copy(JSON.stringify(await cgxDiag(), null, 2))
 *
 * ...and paste the result back. It answers three questions the unit-test
 * fixtures only *assume*: whether data-turn-key really is the API message id,
 * whether the extension's stamped ids are unique (React may recycle nodes in a
 * virtualized list), and whether the elements it clicks/folds/flashes actually
 * resolve and have a visible box.
 *
 * All message text is redacted to lengths. Message ids are opaque UUIDs; the
 * conversation id is reported only as a shape, never verbatim.
 */
(() => {
  const NS = "cgx";
  const shape = (s) => (s == null ? null : /^[0-9a-f-]{36}$/i.test(s) ? "uuid36" : `${typeof s}:${String(s).length}`);
  const count = (sel) => document.querySelectorAll(sel).length;
  const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  // Faithful copy of content.js messageElement(), with the branch recorded.
  function resolveMessage(messageId) {
    const safe = esc(messageId);
    const tries = [
      ["message-role#id", `[data-message-role][id="${safe}"]`],
      ["data-message-id", `[data-message-id="${safe}"]`],
      ...(messageId.endsWith(":a")
        ? [["turn-key>assistant", `[data-turn-key="${esc(messageId.slice(0, -2))}"] [data-conversation-role="assistant"]`]]
        : [
            ["turn-key>user", `[data-turn-key="${safe}"] [data-conversation-role="user"]`],
            ["turn-key", `[data-turn-key="${safe}"]`]
          ]),
      ["turn-id-container", `[data-turn-id-container="${safe}"]`]
    ];
    for (const [branch, sel] of tries) {
      let el = null;
      try { el = document.querySelector(sel); } catch (e) { return { branch: `${branch}:SELECTOR_ERROR`, el: null }; }
      if (el) return { branch, el };
    }
    return { branch: null, el: null };
  }

  function boxOf(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName.toLowerCase(),
      w: Math.round(r.width),
      h: Math.round(r.height),
      display: cs.display,
      overflow: cs.overflowY,
      visible: r.width > 0 && r.height > 0 && cs.display !== "contents" && cs.visibility !== "hidden"
    };
  }

  function attrNames(el) {
    return Array.from(el.attributes || [])
      .map((a) => a.name)
      .filter((n) => n.startsWith("data-") && !n.startsWith("data-cgx"))
      .sort();
  }

  window.cgxDiag = async function cgxDiag() {
    const out = { path: location.pathname.replace(/\/[0-9a-f-]{36}/i, "/<uuid>") };

    // ---- 1. Which markup families are present ----------------------------
    out.shell = {
      conversationRole: count("[data-conversation-role]"),
      virtualizedTurn: count("[data-virtualized-turn]"),
      turnKey: count("[data-turn-key]"),
      messageRole: count("[data-message-role]"),
      messageIdAttr: count("[data-message-id]"),
      authorRole: count("[data-message-author-role]"),
      responseBody: count("[data-response-body]"),
      testidTurn: count("[data-testid^='conversation-turn-']"),
      turnIdContainer: count("[data-turn-id-container]"),
      userBubble: count("[data-user-message-bubble]"),
      acceptedPromptId: count("[data-accepted-prompt-id]"),
      markdownRoot: count("[data-assistant-markdown-root], [data-assistant-markdown]")
    };

    // ---- 2. The pair containers, as the adapter sees them -----------------
    out.pairs = Array.from(document.querySelectorAll("[data-turn-key]")).slice(0, 12).map((p) => {
      const user = p.querySelector("[data-conversation-role='user']");
      const asst = p.querySelector("[data-conversation-role='assistant']");
      return {
        turnKey: shape(p.getAttribute("data-turn-key")),
        turnKeyRaw: p.getAttribute("data-turn-key"),
        acceptedPromptId: p.getAttribute("data-accepted-prompt-id"),
        sameAsAccepted: p.getAttribute("data-turn-key") === p.getAttribute("data-accepted-prompt-id"),
        pairAttrs: attrNames(p),
        user: user ? { cgxId: user.getAttribute(`data-${NS}-id`), box: boxOf(user), attrs: attrNames(user) } : null,
        assistant: asst
          ? {
              cgxId: asst.getAttribute(`data-${NS}-id`),
              box: boxOf(asst),
              attrs: attrNames(asst),
              responseBody: !!asst.querySelector("[data-response-body]"),
              hasToggle: !!asst.querySelector(`.${NS}-toggle`),
              collapsedNow: !!asst.querySelector(".cgx-collapsed")
            }
          : null
      };
    });

    // ---- 3. The API's view of the active branch --------------------------
    let apiUserIds = [];
    try {
      const tok = await fetch("/api/auth/session").then((r) => r.json()).then((j) => j.accessToken);
      const cid = location.pathname.match(/\/(?:c|uc)\/([^/?#]+)|\/g\/[^/]+\/c\/([^/?#]+)/);
      const conversationId = cid && (cid[1] || cid[2]);
      out.api = { tokenPresent: !!tok, conversationIdShape: shape(conversationId) };
      if (tok && conversationId) {
        const conv = await fetch(`/backend-api/conversation/${conversationId}`, {
          headers: { Authorization: `Bearer ${tok}` }
        }).then((r) => r.json());
        const chain = [];
        for (let node = conv.mapping?.[conv.current_node]; node; node = node.parent ? conv.mapping[node.parent] : null) {
          chain.unshift(node);
        }
        apiUserIds = chain
          .filter((n) => n.message?.author?.role === "user")
          .map((n) => n.message.id);
        out.api.branchLength = chain.length;
        out.api.userMessageCount = apiUserIds.length;
        out.api.userIdShapes = Array.from(new Set(apiUserIds.map(shape)));
        out.api.firstUserIds = apiUserIds.slice(0, 4);
      }
    } catch (e) {
      out.api = { error: String(e && e.message) };
    }

    // ---- 4. THE DECISIVE CHECK: is data-turn-key the API message id? -----
    const domKeys = Array.from(document.querySelectorAll("[data-turn-key]")).map((p) =>
      p.getAttribute("data-turn-key")
    );
    const apiSet = new Set(apiUserIds);
    out.turnKeyIsApiId = {
      domTurnKeys: domKeys.length,
      apiUserIds: apiUserIds.length,
      matching: domKeys.filter((k) => apiSet.has(k)).length,
      verdict: domKeys.length === 0 ? "no-turn-keys" : domKeys.every((k) => apiSet.has(k)) ? "ALL MATCH" : "MISMATCH"
    };

    // ---- 5. Can the sidebar's own entries be resolved back to the DOM? ---
    const cards = Array.from(document.querySelectorAll(`#${NS}-list .${NS}-item`));
    out.sidebar = {
      exists: !!document.getElementById(`${NS}-sidebar`),
      cardCount: cards.length,
      resolution: cards.slice(0, 15).map((c) => {
        const cardId = c.getAttribute(`data-${NS}-id`) || "";
        const messageId = cardId.startsWith(`${NS}_`) ? cardId.slice(NS.length + 1) : cardId;
        const r = resolveMessage(messageId);
        return { idShape: shape(messageId), resolvedVia: r.branch, box: boxOf(r.el) };
      })
    };
    out.sidebar.resolvedCount = out.sidebar.resolution.filter((r) => r.resolvedVia).length;

    // ---- 6. Node recycling: are the stamped ids unique? ------------------
    const stamped = Array.from(document.querySelectorAll(`[data-${NS}-id]`))
      .filter((el) => !el.closest(`#${NS}-sidebar`))
      .map((el) => el.getAttribute(`data-${NS}-id`));
    const dupes = stamped.filter((v, i) => stamped.indexOf(v) !== i);
    out.stampedIds = { total: stamped.length, unique: new Set(stamped).size, duplicates: Array.from(new Set(dupes)).slice(0, 8) };

    // ---- 7. Do the fold buttons point at anything? -----------------------
    out.toggles = Array.from(document.querySelectorAll(`.${NS}-toggle`)).slice(0, 10).map((b) => {
      const target = b.dataset.cgxTarget;
      const targetEl = target ? document.querySelector(`[data-${NS}-id="${esc(target)}"]`) : null;
      return {
        targetShape: shape(target),
        targetResolves: !!targetEl,
        contentFound: targetEl
          ? !!targetEl.querySelector("[data-response-body], [data-assistant-markdown-root], .markdown, .prose")
          : null,
        btnBox: boxOf(b)
      };
    });
    out.toggleCount = document.querySelectorAll(`.${NS}-toggle`).length;

    // ---- 8. Is there a scroller to settle against? -----------------------
    const anchor =
      document.querySelector("[data-message-id]") ||
      document.querySelector("[data-message-role]") ||
      document.querySelector("[data-conversation-role]");
    const chainUp = [];
    for (let el = anchor?.parentElement; el && el !== document.body; el = el.parentElement) {
      const cs = getComputedStyle(el);
      chainUp.push({
        tag: el.tagName.toLowerCase(),
        attrs: attrNames(el).slice(0, 4),
        scrollH: el.scrollHeight,
        clientH: el.clientHeight,
        overflowY: cs.overflowY,
        wouldWin: el.scrollHeight > el.clientHeight + 32 && (cs.overflowY === "auto" || cs.overflowY === "scroll")
      });
      if (chainUp.length >= 8) break;
    }
    out.scrollerChain = chainUp;
    out.scrollerFound = chainUp.find((c) => c.wouldWin) || "NONE — falls back to document";

    return out;
  };

  console.log("cgxDiag ready. Run:  copy(JSON.stringify(await cgxDiag(), null, 2))");
})();
