/**
 * Tests for src/title.js — run with: node tools/test-title.js
 *
 * Live upload testing is impossible in the anonymous test environment
 * (ChatGPT gates the composer behind "Add files. Log in to use."), so the
 * attachment-title behaviour is locked down here against Octane-shaped
 * markup instead: a user turn whose attachment chip is a real DOM node,
 * plus the conversation-API message shape.
 */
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

const dom = new JSDOM(`<!doctype html><html><body><main></main></body></html>`, {
  url: "https://chatgpt.com/uc/abc"
});
global.window = dom.window;
global.document = dom.window.document;
global.location = dom.window.location;
global.NodeFilter = dom.window.NodeFilter;
global.CGXDom = require("../src/chatgpt-dom.js");
const CGXTitle = require("../src/title.js");

function mount(html) {
  document.querySelector("main").innerHTML = html;
  return document.querySelector("li, div");
}

// --- A user turn with a file chip: title brackets the file, keeps the text --
{
  const el = mount(`
    <li data-message-role="user" id="m1">
      <a download href="/files/abc/test-note.txt">test-note.txt</a>
      <div class="whitespace-pre-wrap">What is the secret word in this file?</div>
    </li>`);
  eq("file chip becomes a bracketed prefix", CGXTitle.forElement(el), "[test-note.txt] What is the secret word in this file?");
}

// --- A user turn with only an image attached: the file name is the title ---
{
  const el = mount(`
    <li data-message-role="user" id="m2">
      <a download href="/files/abc/test-image.png">test-image.png</a>
    </li>`);
  eq("image-only prompt is titled by its file", CGXTitle.forElement(el), "[test-image.png]");
}

// --- A plain prompt with no attachments is untouched ------------------------
{
  const el = mount(`
    <li data-message-role="user" id="m3">
      <div class="whitespace-pre-wrap">Just a normal question?</div>
    </li>`);
  eq("plain prompt title", CGXTitle.forElement(el), "Just a normal question?");
}

// --- API messages ------------------------------------------------------------
eq(
  "api: attachment brackets ahead of the text",
  CGXTitle.fromApiMessage({ text: "Summarize this report", attachments: ["quarterly-report.pdf"], mediaCount: 1 }),
  "[quarterly-report.pdf] Summarize this report"
);
eq(
  "api: media-only message",
  CGXTitle.fromApiMessage({ text: "", attachments: [], mediaCount: 2 }),
  "[Media]"
);
eq(
  "api: plain message",
  CGXTitle.fromApiMessage({ text: "Hello there", attachments: [], mediaCount: 0 }),
  "Hello there"
);

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
