let popup = null;
// The port for an in-flight translate request, if any — so closing the
// popup can tell the background script to stop retrying.
let activeTranslatePort = null;

// In-memory caches, keyed by selected text. Per page — cleared on reload, and
// lookupCache (except Opus answers) whenever the model changes (see
// storage.onChanged below).
let lookupCache = {};
// Opus answers, prefetched on every desktop lookup so "Ask Opus" is instant —
// or at least already underway. Key → Promise<{ result, model }>. Kept across
// model changes: the Opus answer doesn't depend on that setting.
let opusCache = {};
// The answer model itself is Opus (over the API) — then the CLI Opus prefetch
// would only duplicate it. Kept in sync from storage (init + onChanged).
let answerModelIsOpus = false;
// Answers are labelled "Opus fast" / "Opus" (API) or "Opus CLI" (claude -p).
const isOpusLabel = (model) => typeof model === "string" && model.startsWith("Opus");
function updateAnswerModel({ provider, claudeModel }) {
  answerModelIsOpus = provider === "claude" && claudeModel === "claude-opus-5-5";
}
let knownWords = {};
let enabled = false;
// True once a Gemini API key is stored — gates lookups and offers settings.
let apiKeyPresent = false;
// Anchor rect of the most recent popup, so the sheet's gear can reopen settings.
let lastRect = null;

// Phones/tablets: coarse pointer, no hover. Drives the bottom-sheet UI and a
// selectionchange-based trigger (mobile text selection doesn't fire mouseup the
// way a desktop mouse gesture does).
function isMobile() {
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

// Which stored key gates the currently selected provider.
function hasKeyForProvider(provider, keys) {
  if (provider === "groq") return !!keys.groqApiKey;
  if (provider === "claude") return !!keys.claudeApiKey;
  if (provider === "cerebras") return !!keys.cerebrasApiKey;
  return !!keys.apiKey;
}

// --- Site filtering ---

// The page being read. In the bundled pdf.js viewer (pdf-viewer.js) that's the
// served PDF, not the chrome-extension:// viewer URL.
function pageUrl() {
  return window.zehntagePageUrl || location.href;
}

async function checkSiteEnabled() {
  // The user opened this PDF in our viewer on purpose ("Serve PDF").
  if (window.zehntagePageUrl) {
    enabled = true;
    return;
  }
  const { sitePatterns } = await chrome.storage.local.get("sitePatterns");
  if (!sitePatterns || sitePatterns.length === 0) {
    enabled = true;
    return;
  }
  const url = window.location.href;
  enabled = sitePatterns.some((pattern) => {
    try {
      return new RegExp(pattern).test(url);
    } catch {
      return false;
    }
  });
}

// --- Popup management ---

function removePopup() {
  if (activeTranslatePort) {
    try {
      activeTranslatePort.disconnect();
    } catch {}
    activeTranslatePort = null;
  }
  if (popup) {
    popup.remove();
    popup = null;
  }
}

function createPopup(rect, html) {
  removePopup();
  lastRect = rect;
  const mobile = isMobile();

  popup = document.createElement("div");
  popup.className = "zehntage-popup";

  if (mobile) {
    // Bottom sheet: a grip, a settings gear, and a close button on top.
    popup.classList.add("zehntage-popup--sheet");
    popup.innerHTML =
      '<div class="zehntage-sheet-header">' +
      '<span class="zehntage-header-actions">' +
      '<button class="zehntage-gear" title="Settings" aria-label="Settings">⚙</button>' +
      '<button class="zehntage-close-x" title="Close" aria-label="Close">✕</button>' +
      "</span></div>" +
      html;
  } else {
    popup.innerHTML = html;
  }

  document.body.appendChild(popup);

  if (mobile) {
    const gear = popup.querySelector(".zehntage-gear");
    if (gear) {
      gear.addEventListener("click", (e) => {
        e.stopPropagation();
        showSettings(lastRect);
      });
    }
    const closeX = popup.querySelector(".zehntage-close-x");
    if (closeX) {
      closeX.addEventListener("click", (e) => {
        e.stopPropagation();
        requestSeq++;
        removePopup();
      });
    }
    return popup; // sheet is anchored by CSS — no inline positioning needed
  }

  const top = rect.bottom + window.scrollY + 6;
  const left = Math.max(8, rect.left + window.scrollX);
  popup.style.top = top + "px";
  popup.style.left = left + "px";

  requestAnimationFrame(() => {
    if (!popup) return;
    const popupRect = popup.getBoundingClientRect();
    if (popupRect.right > window.innerWidth - 8) {
      popup.style.left =
        Math.max(8, window.innerWidth - popupRect.width - 8) + "px";
    }
  });

  return popup;
}

const SPEAKER_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">' +
  '<path d="M4 9v6h4l5 5V4L8 9H4z"/>' +
  '<path d="M16.5 12a4.5 4.5 0 0 0-2-3.74v7.48a4.5 4.5 0 0 0 2-3.74z"/>' +
  "</svg>";

function showLoading(rect) {
  createPopup(rect, '<span class="zehntage-loading">Translating...</span>');
}

function showTranslation(rect, word, translation, notes, context, article, isSingleWord, pageContext, elapsed, lang, model, timingTitle) {
  const wordLower = word.toLowerCase();
  const alreadySaved = knownWords.hasOwnProperty(wordLower);
  const display = article ? `${article} ${word}` : word;
  // Elide the source side only; keep the translation full.
  const displayElided = elideMiddle(display);
  // Old cached/known words predate the lang field — a German article is still
  // a reliable enough hint to pronounce them correctly.
  const speakLang = lang || (article ? "de-DE" : "");

  let html = `<span class="word">${escapeHtml(displayElided).replace(/\n/g, "<br>")}</span> → ${escapeHtml(translation).replace(/\n/g, "<br>")}`;
  if (isSingleWord) {
    html += ` <button class="btn-speak" data-text="${escapeAttr(display)}" data-lang="${escapeAttr(speakLang)}" title="Pronounce" aria-label="Pronounce">${SPEAKER_ICON}</button>`;
  }

  if (notes) {
    html += `<div class="notes">${escapeHtml(notes)}</div>`;
  }
  if (elapsed) {
    const label = model ? `${elapsed} · ${model}` : elapsed;
    const title = timingTitle ? ` title="${escapeAttr(timingTitle)}"` : "";
    html += `<div class="zehntage-elapsed"${title}>${escapeHtml(label)}</div>`;
  }

  let actions = "";
  if (isSingleWord) {
    if (alreadySaved) {
      html += `<div class="saved-label">Already saved</div>`;
      actions += `<button class="btn-delete" data-word="${escapeAttr(word)}">Delete</button>`;
    } else {
      actions += `<button class="btn-anki" data-word="${escapeAttr(word)}" data-translation="${escapeAttr(translation)}" data-notes="${escapeAttr(notes || "")}" data-context="${escapeAttr(context || "")}" data-article="${escapeAttr(article || "")}" data-page-context="${escapeAttr(pageContext || "")}" data-model="${escapeAttr(model || "")}">Add to Anki</button>`;
    }
  }

  const refContext = pageContext || context || "";
  actions += `<button class="btn-discuss" data-text="${escapeAttr(word)}" data-context="${escapeAttr(refContext)}">Discuss</button>`;
  // Native messaging (the local Claude CLI) only exists on desktop, and an
  // answer that already came from Opus has nothing to upgrade to.
  if (!isMobile() && !isOpusLabel(model)) {
    actions += `<button class="btn-discuss btn-opus" title="Shortcut: o">Ask Opus</button>`;
  }
  html += `<div class="actions">${actions}</div>`;

  const el = createPopup(rect, html);

  const speakBtn = el.querySelector(".btn-speak");
  if (speakBtn) {
    speakBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      speak(speakBtn.dataset.text, speakBtn.dataset.lang);
    });
  }

  const btn = el.querySelector(".btn-anki");
  if (btn) {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      handleAddWord(btn);
    });
  }

  const delBtn = el.querySelector(".btn-delete");
  if (delBtn) {
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      handleDeleteWord(delBtn);
    });
  }

  const opusBtn = el.querySelector(".btn-opus");
  if (opusBtn) {
    opusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      askOpus(opusBtn, rect, word, pageContext || "", isSingleWord);
    });
  }

  const discussBtn = el.querySelector(".btn-discuss:not(.btn-opus)");
  if (discussBtn) {
    discussBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      handleDiscuss(discussBtn);
    });
  }
}

function showError(rect, message) {
  createPopup(rect, `<span class="error">${escapeHtml(message)}</span>`);
}

// Pronounce a word via Google Translate's TTS endpoint. No API key — and
// unlike the Web Speech API, it doesn't depend on the OS having any voices
// installed (many Linux desktops have none, which makes speechSynthesis fail
// silently with a "not-allowed" error and zero voices in getVoices()).
// The fetch happens in the background script: translate_tts requires a
// Referer header content scripts can't set, and returns a non-audio body
// without one.
let speakAudio = null;
async function speak(text, lang) {
  if (!text) return;
  if (speakAudio) speakAudio.pause(); // interrupt anything already playing
  try {
    const resp = await chrome.runtime.sendMessage({ action: "speak", text, lang });
    if (resp && resp.ok) {
      speakAudio = new Audio(resp.dataUrl);
      speakAudio.play().catch(() => {});
    }
  } catch {}
}

// In-page settings (Gemini key, Anki, site filters). Reachable on mobile where
// the toolbar popup is awkward — via the sheet's gear, or auto-shown when no key
// is set yet. Writes the same storage keys the toolbar popup uses.
async function showSettings(rect, message) {
  const {
    apiKey = "",
    groqApiKey = "",
    claudeApiKey = "",
    cerebrasApiKey = "",
    provider = "gemini",
    groqModel = "",
    claudeModel = "",
    ankiUrl = "",
    ankiKey = "",
    sitePatterns = [],
  } = await chrome.storage.local.get([
    "apiKey",
    "groqApiKey",
    "claudeApiKey",
    "cerebrasApiKey",
    "provider",
    "groqModel",
    "claudeModel",
    "ankiUrl",
    "ankiKey",
    "sitePatterns",
  ]);

  const selected = (v) =>
    (provider === "groq" ? (groqModel === "qwen/qwen3.6-27b" ? "groq-qwen" : groqModel === "openai/gpt-oss-20b" ? "groq-20b" : "groq-120b") : provider === "claude" && claudeModel === "claude-haiku-5-5" ? "claude-haiku" : provider === "claude" && claudeModel === "claude-opus-5-5" ? "claude-opus" : provider) === v
      ? " selected"
      : "";

  const html =
    (message
      ? `<div class="zehntage-settings-msg">${escapeHtml(message)}</div>`
      : "") +
    `<label class="zehntage-field">Model
      <select class="zehntage-input" data-k="provider">
        <option value="gemini"${selected("gemini")}>Gemini 3.5 Flash Lite</option>
        <option value="groq-120b"${selected("groq-120b")}>GPT OSS 120B (Groq)</option>
        <option value="groq-20b"${selected("groq-20b")}>GPT OSS 20B (Groq)</option>
        <option value="groq-qwen"${selected("groq-qwen")}>Qwen3.6 27B (Groq)</option>
        <option value="claude"${selected("claude")}>Claude Sonnet 5</option>
        <option value="claude-haiku"${selected("claude-haiku")}>Claude Haiku 5.5</option>
        <option value="claude-opus"${selected("claude-opus")}>Claude Opus 5.5</option>
        <option value="cerebras"${selected("cerebras")}>GLM 4.7 (Cerebras)</option>
      </select></label>
    <label class="zehntage-field">Gemini API Key
      <input type="password" class="zehntage-input" data-k="apiKey" value="${escapeAttr(apiKey)}" placeholder="paste key here"></label>
    <label class="zehntage-field">Groq API Key
      <input type="password" class="zehntage-input" data-k="groqApiKey" value="${escapeAttr(groqApiKey)}" placeholder="paste key here"></label>
    <label class="zehntage-field">Anthropic API Key
      <input type="password" class="zehntage-input" data-k="claudeApiKey" value="${escapeAttr(claudeApiKey)}" placeholder="paste key here"></label>
    <label class="zehntage-field">Cerebras API Key
      <input type="password" class="zehntage-input" data-k="cerebrasApiKey" value="${escapeAttr(cerebrasApiKey)}" placeholder="paste key here"></label>
    <label class="zehntage-field">Anki MCP URL
      <input type="text" class="zehntage-input" data-k="ankiUrl" value="${escapeAttr(ankiUrl)}" placeholder="https://..."></label>
    <label class="zehntage-field">Anki Key
      <input type="password" class="zehntage-input" data-k="ankiKey" value="${escapeAttr(ankiKey)}" placeholder="paste key here"></label>
    <label class="zehntage-field">Active sites (one regex per line)
      <textarea class="zehntage-input zehntage-textarea" data-k="sitePatterns" rows="3" placeholder=".*">${escapeHtml(sitePatterns.join("\n"))}</textarea></label>
    <div class="actions">
      <button class="btn-anki zehntage-save">Save</button>
      <button class="btn-discuss zehntage-close">Close</button>
    </div>
    <div class="zehntage-settings-status"></div>`;

  const el = createPopup(rect, html);
  const statusEl = el.querySelector(".zehntage-settings-status");
  const val = (k) => {
    const f = el.querySelector(`[data-k="${k}"]`);
    return f ? f.value : "";
  };

  el.querySelector(".zehntage-save").addEventListener("click", async (e) => {
    e.stopPropagation();
    const choiceV = val("provider") || "gemini";
    const providerV = choiceV.startsWith("groq") ? "groq" : choiceV.startsWith("claude") ? "claude" : choiceV;
    const claudeModelV =
      choiceV === "claude-haiku" ? "claude-haiku-5-5" : choiceV === "claude-opus" ? "claude-opus-5-5" : "claude-sonnet-5";
    const groqModelV =
      choiceV === "groq-20b"
        ? "openai/gpt-oss-20b"
        : choiceV === "groq-qwen"
          ? "qwen/qwen3.6-27b"
          : "openai/gpt-oss-120b";
    const apiKeyV = val("apiKey").trim();
    const groqApiKeyV = val("groqApiKey").trim();
    const claudeApiKeyV = val("claudeApiKey").trim();
    const cerebrasApiKeyV = val("cerebrasApiKey").trim();
    const keys = {
      apiKey: apiKeyV,
      groqApiKey: groqApiKeyV,
      claudeApiKey: claudeApiKeyV,
      cerebrasApiKey: cerebrasApiKeyV,
    };
    if (!hasKeyForProvider(providerV, keys)) {
      statusEl.textContent = "Enter the API key for this model first.";
      return;
    }
    const ankiUrlV = val("ankiUrl")
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/mcp$/, "")
      .replace(/\/+$/, "");
    const patterns = val("sitePatterns")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    await chrome.storage.local.set({
      ...keys,
      provider: providerV,
      groqModel: groqModelV,
      claudeModel: claudeModelV,
      ankiUrl: ankiUrlV,
      ankiKey: val("ankiKey").trim(),
      sitePatterns: patterns,
    });
    apiKeyPresent = hasKeyForProvider(providerV, keys);
    await checkSiteEnabled();
    statusEl.textContent = "Saved!";

    // If a selection is still live, translate it right away; else just close.
    setTimeout(() => {
      const t = window.getSelection().toString().trim();
      if (t && enabled) lookupSelection();
      else removePopup();
    }, 600);
  });

  el.querySelector(".zehntage-close").addEventListener("click", (e) => {
    e.stopPropagation();
    requestSeq++;
    removePopup();
  });
}

async function handleAddWord(btn) {
  const word = btn.dataset.word;
  // The card comes from Opus when it can (desktop): the shown answer is
  // usually the fast model's, but the card is what gets studied for weeks.
  // Opus was prefetched on lookup, so this mostly resolves at once. If it
  // fails, the shown answer is saved instead.
  let { translation, notes, context, article = "" } = btn.dataset;

  btn.disabled = true;
  if (!isMobile() && !isOpusLabel(btn.dataset.model)) {
    btn.textContent = "Opus…";
    try {
      const { result: r } = await opusAnswer(word, btn.dataset.pageContext || "", true);
      ({ translation, notes, context } = r);
      article = r.article || "";
    } catch (err) {
      console.warn("[ZehnTage] Opus card failed, saving the shown answer:", err.message);
    }
  }
  btn.textContent = "Saving...";

  try {
    const resp = await chrome.runtime.sendMessage({
      action: "addWord",
      word,
      translation,
      notes,
      context,
      article,
    });

    if (resp.ok) {
      btn.textContent = "Saved to Anki";
      btn.classList.add("saved");
      knownWords[word.toLowerCase()] = {
        back: translation,
        notes,
        context,
        article,
        front_full: article ? `${article} ${word}` : word,
      };
      safeHighlight();
    } else {
      btn.textContent = "Error";
    }
  } catch {
    btn.textContent = "Error";
  }
}

async function handleDeleteWord(btn) {
  const word = btn.dataset.word;

  btn.disabled = true;
  btn.textContent = "Deleting...";

  try {
    const resp = await chrome.runtime.sendMessage({
      action: "deleteWord",
      word,
    });

    if (resp.ok) {
      delete knownWords[word.toLowerCase()];
      safeHighlight();
      removePopup();
    } else {
      btn.disabled = false;
      btn.textContent = "Error";
    }
  } catch {
    btn.disabled = false;
    btn.textContent = "Error";
  }
}

function handleDiscuss(btn) {
  const text = btn.dataset.text;
  const context = (btn.dataset.context || "").substring(0, 1000);

  const prompt = `While reading ${pageUrl()} I came across this passage:

${context}

The part I selected: «${text}».
`;

  const url = "https://claude.ai/new?incognito&q=" + encodeURIComponent(prompt);
  window.open(url, "_blank");
}

// The Opus answer for a lookup, from opusCache or started now. Uses its own
// port (not activeTranslatePort), so closing the popup doesn't cancel it.
function opusAnswer(text, context, isSingleWord) {
  const key = (isSingleWord ? "w:" : "p:") + text;
  if (!opusCache[key]) {
    const p = new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: "translate" });
      port.onMessage.addListener((msg) => {
        if (msg.type === "done") resolve(msg);
        else if (msg.type === "error") reject(new Error(msg.error));
        else return;
        port.disconnect();
      });
      port.onDisconnect.addListener(() => reject(new Error("Opus request was dropped")));
      port.postMessage({
        action: "translate",
        text,
        context,
        url: pageUrl().substring(0, 200),
        isSingleWord,
        opus: true,
      });
    });
    // A failure shouldn't stick — the next click starts a fresh run.
    p.catch(() => {
      if (opusCache[key] === p) delete opusCache[key];
    });
    opusCache[key] = p;
  }
  return opusCache[key];
}

// Swap the Opus answer in for the fast model's — in the popup and in
// lookupCache, so selecting the same text again shows it straight away.
function askOpus(btn, rect, text, context, isSingleWord) {
  const myGen = requestSeq;
  const startTime = performance.now();
  btn.disabled = true;
  btn.textContent = "Opus…";

  opusAnswer(text, context, isSingleWord).then(
    ({ result: r, model }) => {
      lookupCache[(isSingleWord ? "w:" : "p:") + text] = {
        translation: r.translation,
        notes: r.notes,
        context: r.context,
        article: r.article || "",
        lang: r.lang || "",
        model,
      };
      // A new selection or dismissal since the click → nothing to override.
      if (!shouldRender(myGen, requestSeq)) return;
      const elapsed = ((performance.now() - startTime) / 1000).toFixed(1) + "s";
      showTranslation(rect, text, r.translation, r.notes, r.context, r.article || "", isSingleWord, context, elapsed, r.lang || "", model);
    },
    (err) => {
      if (!shouldRender(myGen, requestSeq)) return;
      btn.disabled = false;
      btn.textContent = "Opus failed";
      btn.title = err.message;
      console.warn("[ZehnTage] Ask Opus failed:", err.message);
    }
  );
}

// --- Streaming preview ---

const JSON_ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

// Reads the JSON string whose opening quote is at text[i]. Stops early at the
// end of the input — including inside an escape sequence, which is held back
// until it is complete rather than shown half-way ("\" or "\u04").
// Returns { value, end (index after the closing quote), closed }.
function readJsonString(text, i) {
  let value = "";
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === '"') return { value, end: j + 1, closed: true };
    if (c !== "\\") {
      value += c;
      j++;
      continue;
    }
    const e = text[j + 1];
    if (e === undefined) break;
    if (e === "u") {
      const hex = text.slice(j + 2, j + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break; // incomplete (or broken) — wait
      value += String.fromCharCode(parseInt(hex, 16));
      j += 6;
    } else {
      value += JSON_ESCAPES[e] ?? e;
      j += 2;
    }
  }
  // A high surrogate whose low half hasn't arrived would render as "�".
  if (/[\uD800-\uDBFF]$/.test(value)) value = value.slice(0, -1);
  return { value, end: text.length, closed: false };
}

// Tolerant parse of a flat JSON object that is still being streamed:
// '{"article":"","translation":"важный","notes":"From Lat' →
// { fields: { article: "", translation: "важный", notes: "From Lat" }, open: "notes" }.
// Anything before the first "{" (a ```json fence, chatter) is skipped; a key
// is only reported once its name is complete; `open` names the field whose
// value is still being written (null when none is). Nested values end the
// scan — the schemas here are flat strings.
function parsePartialJson(text) {
  const fields = {};
  let i = text.indexOf("{");
  if (i === -1) return { fields, open: null };
  i++;
  const skipWs = () => {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
  };
  while (true) {
    skipWs();
    if (i >= text.length || text[i] !== '"') break; // end, "}", or not JSON
    const key = readJsonString(text, i);
    if (!key.closed) break;
    i = key.end;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== ":") break;
    i++;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) return { fields, open: key.value };
    if (text[i] === '"') {
      const val = readJsonString(text, i);
      fields[key.value] = val.value;
      if (!val.closed) return { fields, open: key.value };
      i = val.end;
    } else {
      // number / true / false / null — only once something follows it, so a
      // half-streamed "tru" or "12" (of 123) is never reported.
      const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=[\s,}])/.exec(text.slice(i));
      if (!m) break;
      fields[key.value] = JSON.parse(m[1]);
      i += m[1].length;
    }
  }
  return { fields, open: null };
}

// The popup body for a half-streamed answer, laid out like showTranslation's,
// or null while there is nothing worth showing yet (no translation started).
function previewHtml(text, word, isSingleWord) {
  const { fields, open } = parsePartialJson(text);
  if (typeof fields.translation !== "string") return null;
  const caret = (k) => (open === k ? '<span class="zehntage-caret"></span>' : "");
  const fmt = (k) => escapeHtml(String(fields[k])).replace(/\n/g, "<br>") + caret(k);
  // A half-written article ("di") would flash the wrong one — only a whole one.
  const article = ["der", "die", "das"].includes(fields.article) && open !== "article" ? fields.article : "";
  const display = elideMiddle(article ? `${article} ${word}` : word);
  let html = `<span class="word">${escapeHtml(display).replace(/\n/g, "<br>")}</span> → ${fmt("translation")}`;
  if (typeof fields.notes === "string" && fields.notes) html += `<div class="notes">${fmt("notes")}</div>`;
  return `<div class="zehntage-preview">${html}</div>`;
}

// Hover text for the timing line: page-side times (since the selection) next
// to the API-side ones (since the request left the background script), so a
// slow answer shows whether the API, the stream or the page is to blame.
function timingSummary(page, api) {
  if (!api) return "";
  const s = (ms) => (ms === undefined ? "–" : (ms / 1000).toFixed(2) + "s");
  const lines = [
    `page: ready ${s(page.ready)} · sent ${s(page.sent)} · popup ${s(page.popup)} · first chunk ${s(page.firstChunk)} · done ${s(page.done)} (${page.chunks} chunks)`,
    `worker: received +${api.received ?? "–"}ms after send · fetch +${api.preFetch ?? "–"}ms after that`,
    `API: headers ${s(api.headers)} · first text ${s(api.firstText)} · last text ${s(api.lastText)} (${api.deltas} deltas)`,
  ];
  if (api.outputTokens !== undefined) {
    const streamS = (api.lastText - api.firstText) / 1000;
    const tps = streamS > 0 ? ` · ${Math.round(api.outputTokens / streamS)} tok/s while streaming` : "";
    lines.push(`tokens: ${api.outputTokens} out, ${api.thinkingTokens ?? 0} thinking${tps}`);
  }
  if (api.fastRateLimited) lines.push("fast mode was rate-limited → answered at standard speed");
  return lines.join("\n");
}

// --- Selection handling ---

// Set when a mousedown dismissed an open popup during the current gesture.
// The matching mouseup uses it (via isPureDismissal) to avoid re-opening from
// a stale selection — but only when the selection did not actually change.
let dismissedByMousedown = false;
// The selection text as it stood at the start of the current mouse gesture,
// so the matching mouseup can tell a pure dismissal (selection unchanged)
// from the start of a brand-new selection (selection changed).
let selectionAtMousedown = "";
// Monotonic id for the in-flight translate lookup. Bumped when a new lookup
// starts or the popup is dismissed, so a slow/out-of-order response can tell
// it was superseded and must not draw a stale (or already-dismissed) popup.
let requestSeq = 0;

// A mousedown dismissed an open popup. Decide whether the matching mouseup is
// a PURE DISMISSAL (just closed the popup — suppress) versus the start of a
// NEW selection made in the same gesture (press-drag, or multi-click-then-drag
// — must be honored). Suppress only when the selection did not change.
function isPureDismissal(dismissedThisGesture, textAtMousedown, currentText) {
  if (!dismissedThisGesture) return false;
  if (!currentText) return true;          // nothing selected → only a dismissal
  return currentText === textAtMousedown; // unchanged → stale leftover, not new
}

// A response is current only if no newer lookup started and the popup was
// not dismissed while we awaited it.
function shouldRender(myGen, currentSeq) {
  return myGen === currentSeq;
}

// Run a lookup for the current selection and render the result. Shared by the
// desktop (mouseup) and mobile (selectionchange) triggers.
async function lookupSelection() {
  // Measured from the moment a selection is acted on to the moment the full
  // answer is rendered — shown next to the result so slow responses are visible.
  const startTime = performance.now();
  const elapsedNow = () => ((performance.now() - startTime) / 1000).toFixed(1) + "s";

  const sel = window.getSelection();
  const text = sel.toString().trim();

  // No real, non-collapsed selection → nothing to translate.
  if (!text || sel.rangeCount === 0 || sel.getRangeAt(0).collapsed) {
    removePopup();
    return;
  }

  // A new selection supersedes any earlier in-flight lookup: tag this one so
  // a slow/out-of-order response from a previous selection can't overwrite it.
  const myGen = ++requestSeq;

  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  const isSingleWord = /^\S+$/.test(text);

  // Get surrounding context
  const container = findBlockAncestor(range.commonAncestorContainer);
  const context = (container.textContent || "").substring(0, 500);

  // No key yet → show the settings sheet instead of a guaranteed failure.
  if (!apiKeyPresent) {
    showSettings(rect, "Set your Gemini API key to start.");
    return;
  }

  // Check if single word is already known — use local cache, no async
  if (isSingleWord) {
    const key = text.toLowerCase();
    if (knownWords[key]) {
      showTranslation(
        rect,
        text,
        knownWords[key].back,
        knownWords[key].notes,
        knownWords[key].context,
        knownWords[key].article || "",
        true,
        context,
        elapsedNow()
      );
      return;
    }
  }

  // Start Opus in the background right away (desktop only — native messaging),
  // so the "Ask Opus" button usually has its answer ready.
  if (!isMobile() && !answerModelIsOpus) opusAnswer(text, context, isSingleWord).catch(() => {});

  const cacheKey = (isSingleWord ? "w:" : "p:") + text;
  if (lookupCache[cacheKey]) {
    const c = lookupCache[cacheKey];
    showTranslation(
      rect,
      text,
      c.translation,
      c.notes,
      c.context,
      c.article || "",
      isSingleWord,
      context,
      elapsedNow(),
      c.lang || "",
      c.model
    );
    return;
  }

  // The loading span, set right after the request is sent (below) — streamed
  // chunks update it in place instead of rebuilding the popup on every delta.
  let loadingEl = null;
  // Store the result in the cache that was current when we asked, so a model
  // switch mid-request can't slip the old model's answer into the fresh cache.
  const cache = lookupCache;

  try {
    // Page-side timestamps (ms since the selection was acted on), to set
    // against the API-side ones in msg.timing — see timingSummary.
    const pageTiming = { chunks: 0, ready: Math.round(performance.now() - startTime) };
    const pageMs = () => Math.round(performance.now() - startTime);
    const { result, model, timing } = await new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: "translate" });
      port.onMessage.addListener((msg) => {
        if (msg.type === "chunk") {
          if (pageTiming.firstChunk === undefined) pageTiming.firstChunk = pageMs();
          pageTiming.chunks++;
          if (loadingEl && shouldRender(myGen, requestSeq)) {
            loadingEl.classList.remove("zehntage-retrying");
            const html = previewHtml(msg.text, text, isSingleWord);
            if (html) loadingEl.innerHTML = html;
            else loadingEl.textContent = "Translating...";
          }
        } else if (msg.type === "retry") {
          // Provider call failed — background is retrying on its own with
          // backoff; just reflect that in the loading line and keep waiting.
          if (loadingEl && shouldRender(myGen, requestSeq)) {
            loadingEl.classList.add("zehntage-retrying");
            loadingEl.textContent = `${msg.error} — restarting in ${msg.delaySeconds}s...`;
          }
        } else if (msg.type === "done") {
          port.disconnect();
          activeTranslatePort = null;
          resolve(msg);
        }
      });
      pageTiming.sent = pageMs();
      port.postMessage({
        action: "translate",
        text,
        context,
        url: pageUrl().substring(0, 200),
        isSingleWord,
        sentAt: Date.now(), // epoch: comparable across page and service worker
      });
      // Only now draw the loading popup: building it forces a layout of the
      // whole page, which shouldn't delay the request. createPopup's
      // removePopup disconnects activeTranslatePort (the previous lookup), so
      // this port becomes the active one only afterwards — or it would cancel
      // its own request.
      showLoading(rect);
      activeTranslatePort = port;
      loadingEl = popup ? popup.querySelector(".zehntage-loading") : null;
      pageTiming.popup = pageMs();
    });
    pageTiming.done = pageMs();
    const timingTitle = timingSummary(pageTiming, timing);
    if (timingTitle) console.log("[ZehnTage] timing\n" + timingTitle);

    // Superseded by a newer selection or dismissed while we waited → drop it.
    if (!shouldRender(myGen, requestSeq)) return;

    cache[cacheKey] = {
      translation: result.translation,
      notes: result.notes,
      context: result.context,
      article: result.article || "",
      lang: result.lang || "",
      model,
    };
    showTranslation(
      rect,
      text,
      result.translation,
      result.notes,
      result.context,
      result.article || "",
      isSingleWord,
      context,
      elapsedNow(),
      result.lang || "",
      model,
      timingTitle
    );
  } catch (err) {
    if (!shouldRender(myGen, requestSeq)) return;
    showError(rect, err.message);
  }
}

// Desktop: a finished mouse gesture drives selection lookups.
document.addEventListener("mouseup", async (e) => {
  if (isMobile()) return;
  if (!enabled) return;
  if (popup && popup.contains(e.target)) return;

  const sel = window.getSelection();
  const text = sel.toString().trim();

  // A mousedown in this gesture closed the popup. Suppress re-opening ONLY
  // when this was a pure dismissal — not when the same gesture (press-drag,
  // or multi-click-then-drag) produced a new selection to translate.
  const dismissed = dismissedByMousedown;
  dismissedByMousedown = false;
  if (isPureDismissal(dismissed, selectionAtMousedown, text)) return;

  await lookupSelection();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    requestSeq++;
    removePopup();
  }
});

// "o" while a popup is open = "Ask Opus". Capture phase so a site's own
// single-key shortcuts (YouTube, Gmail, …) don't also fire; only when not
// typing into a field, and only when the popup actually offers Opus.
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "o" || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const btn = popup && popup.querySelector(".btn-opus:not(:disabled)");
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    btn.click();
  },
  true
);

document.addEventListener("mousedown", (e) => {
  if (isMobile()) return;
  // Snapshot the selection at gesture start so the matching mouseup can tell
  // a dismissal (selection unchanged) from the start of a new selection.
  selectionAtMousedown = window.getSelection().toString().trim();
  if (popup && !popup.contains(e.target)) {
    requestSeq++; // invalidate any in-flight lookup so it can't re-open the popup
    removePopup();
    dismissedByMousedown = true;
  }
});

// Mobile: selection is made with long-press + drag handles, which don't give a
// reliable mouseup. Watch selectionchange instead, debounced until the
// selection settles, then run the same lookup.
let selChangeTimer = null;
document.addEventListener("selectionchange", () => {
  if (!isMobile() || !enabled) return;
  const text = window.getSelection().toString().trim();
  if (!text) return; // collapsing the selection shouldn't tear down an open sheet
  clearTimeout(selChangeTimer);
  selChangeTimer = setTimeout(() => {
    // Don't clobber a settings sheet the user is currently filling in.
    if (popup && popup.querySelector(".zehntage-save")) return;
    if (window.getSelection().toString().trim()) lookupSelection();
  }, 400);
});

// --- Word highlighting ---

let observerActive = false;

function startObserver() {
  if (observerActive) return;
  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
  });
  observerActive = true;
}

function stopObserver() {
  observer.disconnect();
  observerActive = false;
}

function safeHighlight() {
  stopObserver();
  highlightKnownWords();
  startObserver();
}

function highlightKnownWords() {
  // Remove existing highlights
  document.querySelectorAll("mark.zehntage-word").forEach((mark) => {
    const parent = mark.parentNode;
    parent.replaceChild(document.createTextNode(mark.textContent), mark);
    parent.normalize();
  });

  const wordList = Object.keys(knownWords);
  if (wordList.length === 0) return;

  const escaped = wordList.map((w) =>
    w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  const pattern = new RegExp(`\\b(${escaped.join("|")})\\b`, "gi");

  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.parentElement.closest(".zehntage-popup")) {
          return NodeFilter.FILTER_REJECT;
        }
        const tag = node.parentElement.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
          return NodeFilter.FILTER_REJECT;
        }
        if (node.parentElement.classList.contains("zehntage-word")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  const textNodes = [];
  while (walker.nextNode()) {
    textNodes.push(walker.currentNode);
  }

  for (const node of textNodes) {
    const text = node.textContent;
    if (!pattern.test(text)) continue;
    pattern.lastIndex = 0;

    const frag = document.createDocumentFragment();
    let lastIndex = 0;
    let match;

    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        frag.appendChild(
          document.createTextNode(text.substring(lastIndex, match.index))
        );
      }
      const mark = document.createElement("mark");
      mark.className = "zehntage-word";
      mark.textContent = match[0];
      frag.appendChild(mark);
      lastIndex = pattern.lastIndex;
    }

    if (lastIndex < text.length) {
      frag.appendChild(document.createTextNode(text.substring(lastIndex)));
    }

    node.parentNode.replaceChild(frag, node);
  }
}

// Load words and highlight on page load
async function init() {
  await checkSiteEnabled();
  if (!enabled) return;

  const keys = await chrome.storage.local.get([
    "apiKey",
    "groqApiKey",
    "claudeApiKey",
    "cerebrasApiKey",
    "provider",
    "claudeModel",
  ]);
  updateAnswerModel(keys);
  apiKeyPresent = hasKeyForProvider(keys.provider || "gemini", keys);

  try {
    const resp = await chrome.runtime.sendMessage({ action: "getWords" });
    if (resp.ok && resp.words) {
      knownWords = resp.words;
      safeHighlight();
    }
  } catch {}
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// Keep this tab in sync when settings change elsewhere (toolbar popup, options
// page, or another tab): refresh the key gate and re-highlight on word changes.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  // Cached lookups came from the previous model — drop them so re-selecting the
  // same text asks the new one. Firefox reports unchanged keys too, hence the
  // value check (saving other settings shouldn't wipe the cache). Opus answers
  // don't depend on that setting, so they stay.
  if (changes.provider || changes.claudeModel) {
    chrome.storage.local.get(["provider", "claudeModel"]).then(updateAnswerModel);
  }
  if (["provider", "groqModel", "claudeModel"].some((k) => changes[k] && changes[k].oldValue !== changes[k].newValue)) {
    lookupCache = Object.fromEntries(Object.entries(lookupCache).filter(([, v]) => isOpusLabel(v.model)));
  }
  if (
    changes.apiKey ||
    changes.groqApiKey ||
    changes.claudeApiKey ||
    changes.cerebrasApiKey ||
    changes.provider
  ) {
    chrome.storage.local
      .get(["apiKey", "groqApiKey", "claudeApiKey", "cerebrasApiKey", "provider"])
      .then((keys) => {
        apiKeyPresent = hasKeyForProvider(keys.provider || "gemini", keys);
      });
  }
  if (changes.words) {
    knownWords = changes.words.newValue || {};
    if (enabled) safeHighlight();
  }
});

// Re-highlight on dynamic content changes (SPAs), debounced
let highlightTimer = null;
const observer = new MutationObserver(() => {
  if (!enabled || Object.keys(knownWords).length === 0) return;
  // Don't re-highlight while user has an active selection
  const sel = window.getSelection();
  if (sel && sel.toString().trim()) return;

  clearTimeout(highlightTimer);
  highlightTimer = setTimeout(() => safeHighlight(), 500);
});
startObserver();

// --- Helpers ---

function findBlockAncestor(node) {
  const el = node.nodeType === 3 ? node.parentElement : node;
  return (
    el.closest("p, div, li, td, th, article, section, blockquote") ||
    document.body
  );
}

function elideMiddle(s, keep = 3) {
  const words = s.trim().split(/\s+/);
  if (words.length <= keep * 2) return s;
  return words.slice(0, keep).join(" ") + " … " + words.slice(-keep).join(" ");
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

function escapeAttr(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
