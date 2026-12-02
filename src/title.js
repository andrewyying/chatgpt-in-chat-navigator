/**
 * Sidebar titles for prompts.
 *
 * A title is the prompt's first line, with uploaded-file names shown in
 * brackets ([report.pdf]) instead of the raw attachment chrome ChatGPT
 * renders around them. Two sources: the live DOM element (forElement) and
 * a conversation-API message (fromApiMessage). Everything file-name shaped
 * lives here so content.js never has to know how attachment chips render.
 */
var CGXTitle = (function () {
  "use strict";

  const regexCache = new Map();

  const FILE_NAME_EXTENSIONS = new Set([
    "pdf",
    "doc",
    "docx",
    "txt",
    "md",
    "rtf",
    "csv",
    "tsv",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "json",
    "xml",
    "yaml",
    "yml",
    "zip",
    "rar",
    "7z",
    "tar",
    "gz",
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "bmp",
    "svg",
    "heic",
    "heif",
    "mp3",
    "wav",
    "m4a",
    "ogg",
    "aac",
    "flac",
    "mp4",
    "mov",
    "avi",
    "mkv",
    "webm",
    "srt",
    "vtt",
    "py",
    "js",
    "jsx",
    "ts",
    "tsx",
    "css",
    "html",
    "sql",
    "ipynb"
  ]);
  const FILE_EXT_PATTERN = Array.from(FILE_NAME_EXTENSIONS)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const FILE_NAME_IN_TEXT_RE = new RegExp(
    `([A-Za-z0-9][A-Za-z0-9 _().-]{0,118}\\.(?:${FILE_EXT_PATTERN}))(?=$|[^A-Za-z0-9]|[A-Z]{2,}(?=[a-z]))`,
    "gi"
  );

  function textPreview(s, max = 120) {
    if (!s) return "";
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
  }

  function dedupeStrings(values) {
    const seen = new Set();
    const out = [];
    for (const raw of values || []) {
      const v = String(raw || "").trim();
      if (!v) continue;
      const key = v.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(v);
    }
    return out;
  }

  function sanitizeFileNameCandidate(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[`"'([{<\s]+|[`"')\]}>.,;:!?]+$/g, "");
  }

  function escapeRegExp(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function isLikelyFileName(value) {
    const name = sanitizeFileNameCandidate(value);
    if (!name) return false;
    if (name.length < 3 || name.length > 140) return false;
    if (/[/\\]/.test(name)) return false;
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return false;
    const ext = name.slice(dot + 1).toLowerCase();
    return FILE_NAME_EXTENSIONS.has(ext);
  }

  function extractFileNamesFromText(value) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (!text) return [];
    if (!text.includes(".")) return [];
    const matches = [];
    FILE_NAME_IN_TEXT_RE.lastIndex = 0;
    let m = null;
    while ((m = FILE_NAME_IN_TEXT_RE.exec(text))) {
      if (m[1]) matches.push(m[1]);
      if (!m[0]) break;
    }
    FILE_NAME_IN_TEXT_RE.lastIndex = 0;
    return dedupeStrings(matches.map((name) => sanitizeFileNameCandidate(name)).filter((name) => isLikelyFileName(name)));
  }

  function collectFileNameCandidates(source, out) {
    if (!source) return;
    if (isLikelyFileName(source)) {
      out.push(sanitizeFileNameCandidate(source));
      return;
    }
    const parsed = extractFileNamesFromText(source);
    if (parsed.length) out.push(...parsed);
  }

  function extractUploadedFileNames(el) {
    if (!el?.querySelectorAll) return [];
    if (!el.querySelector?.(CGXDom.ATTACHMENT_SELECTOR)) return [];
    const nodes = el.querySelectorAll(CGXDom.ATTACHMENT_SELECTOR);
    if (!nodes.length) return [];

    const names = [];
    nodes.forEach((node) => {
      collectFileNameCandidates(node.getAttribute?.("download"), names);
      collectFileNameCandidates(node.getAttribute?.("title"), names);
      collectFileNameCandidates(node.getAttribute?.("aria-label"), names);
      collectFileNameCandidates(node.textContent, names);
    });
    return dedupeStrings(names);
  }

  function bracketUploadedFileNames(text, fileNames) {
    const names = dedupeStrings(fileNames);
    if (!names.length) return (text || "").trim();
    let out = String(text || "");
    let replacedAny = false;
    const sorted = names.slice().sort((a, b) => b.length - a.length);

    for (const name of sorted) {
      const bracketed = `[${name}]`;
      if (out.includes(bracketed)) continue;
      if (out.includes(name)) {
        out = out.split(name).join(bracketed);
        replacedAny = true;
      }
    }

    if (!replacedAny) {
      const prefix = names.map((name) => `[${name}]`).join(" ");
      out = out ? `${prefix} ${out}` : prefix;
    }

    return out.replace(/\s+/g, " ").trim();
  }

  function bracketStandaloneFileTitle(title) {
    const text = String(title || "").trim();
    if (!text) return "";
    if (/^\[[^\]]+\]$/.test(text)) return text;
    if (!isLikelyFileName(text)) return text;
    return `[${sanitizeFileNameCandidate(text)}]`;
  }

  function extractTextWithoutAttachmentNodes(el) {
    if (!el?.querySelectorAll) return (el?.textContent || "").trim();
    if (!el.querySelector?.(CGXDom.ATTACHMENT_SELECTOR)) {
      return String(el.textContent || "").replace(/\s+/g, " ").trim();
    }
    const attachmentNodes = el.querySelectorAll(CGXDom.ATTACHMENT_SELECTOR);
    const skipSet = new Set(attachmentNodes);
    const parts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        let parent = node.parentNode;
        while (parent && parent !== el) {
          if (skipSet.has(parent)) return NodeFilter.FILTER_REJECT;
          parent = parent.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) {
      const v = walker.currentNode.nodeValue;
      if (v) parts.push(v);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function getCachedRegex(pattern, flags) {
    const key = `${flags}:${pattern}`;
    let re = regexCache.get(key);
    if (!re) {
      re = new RegExp(pattern, flags);
      if (regexCache.size > 200) regexCache.clear();
      regexCache.set(key, re);
    }
    re.lastIndex = 0;
    return re;
  }

  function stripFileArtifactsFromText(text, fileNames) {
    let out = String(text || "");
    const names = dedupeStrings(fileNames);
    if (!names.length) return out.replace(/\s+/g, " ").trim();

    const exts = [];
    for (const name of names) {
      const cleanName = sanitizeFileNameCandidate(name);
      if (!cleanName) continue;
      const dot = cleanName.lastIndexOf(".");
      const ext = dot > 0 ? cleanName.slice(dot + 1) : "";
      if (ext) exts.push(ext);
      const escapedName = escapeRegExp(cleanName);
      if (ext) {
        const escapedExt = escapeRegExp(ext);
        out = out.replace(getCachedRegex(`${escapedName}\\s*${escapedExt}(?=\\b|\\s|$)`, "gi"), "");
      }
      out = out.replace(getCachedRegex(escapedName, "gi"), "");
    }

    const uniqueExts = dedupeStrings(exts);
    if (uniqueExts.length) {
      const extPattern = uniqueExts.map((ext) => escapeRegExp(ext)).join("|");
      out = out.replace(getCachedRegex(`\\b(?:${extPattern})\\b`, "gi"), "");
      out = out.replace(getCachedRegex(`(^|\\s)(?:${extPattern})(?=[A-Za-z])`, "gi"), "$1");
    }

    return out.replace(/\s+/g, " ").trim();
  }

  function extractAttachmentLikeFileNamesFromText(textInput) {
    const text = String(textInput || "").replace(/\s+/g, " ").trim();
    if (!text) return [];
    const candidates = extractFileNamesFromText(text);
    if (!candidates.length) return [];

    const lower = text.toLowerCase();
    const out = [];
    for (const name of candidates) {
      const idx = lower.indexOf(name.toLowerCase());
      if (idx < 0) continue;
      const after = text.slice(idx + name.length);
      const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
      const hasBadge = ext ? getCachedRegex(`^\\s*${escapeRegExp(ext)}\\b`, "i").test(after) : false;
      const hasGluedBadge = /^[A-Z]{2,}(?=[A-Za-z])/.test(after);
      if (hasBadge || hasGluedBadge) out.push(name);
    }
    return dedupeStrings(out);
  }

  function extractAttachmentLikeFileNamesFromMessageText(el) {
    return extractAttachmentLikeFileNamesFromText(el?.textContent || "");
  }

  function normalizeAttachmentArtifactsInTitle(title) {
    const text = String(title || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    const files = extractAttachmentLikeFileNamesFromText(text);
    if (!files.length) return text;
    const cleanedPromptText = stripFileArtifactsFromText(text, files);
    return bracketUploadedFileNames(cleanedPromptText, files) || text;
  }

  function extractUserText(el, uploadedFiles) {
    const files = Array.isArray(uploadedFiles) ? uploadedFiles : extractUploadedFileNames(el);
    if (!files.length) return String(el?.textContent || "").replace(/\s+/g, " ").trim();
    const txtWithoutAttachments = extractTextWithoutAttachmentNodes(el);
    const cleanedPromptText = stripFileArtifactsFromText(txtWithoutAttachments, files);
    return bracketUploadedFileNames(cleanedPromptText, files);
  }

  const cacheByElement = new WeakMap();

  function forElement(el) {
    const memo = cacheByElement.get(el);
    if (memo != null) return memo;

    const uploadedFiles = dedupeStrings([
      ...extractUploadedFileNames(el),
      ...extractAttachmentLikeFileNamesFromMessageText(el)
    ]);
    const raw = extractUserText(el, uploadedFiles);
    const baseTitle = textPreview(raw.split("\n").find(Boolean) || raw, 90);
    const title = normalizeAttachmentArtifactsInTitle(bracketStandaloneFileTitle(baseTitle) || "[Media]");
    cacheByElement.set(el, title);
    return title;
  }

  function fromApiMessage(message) {
    const files = dedupeStrings(message.attachments || []);
    const firstLine = (message.text || "").split("\n").find((line) => line.trim()) || message.text || "";
    const base = textPreview(firstLine, 90);
    if (files.length) return bracketUploadedFileNames(base, files) || `[${files[0]}]`;
    if (base) return bracketStandaloneFileTitle(base);
    return message.mediaCount ? "[Media]" : "[Empty]";
  }

  function reset() {
    regexCache.clear();
  }

  return { forElement, fromApiMessage, reset };
})();

if (typeof module !== "undefined" && module.exports) module.exports = CGXTitle;
