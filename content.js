// The popup is a <zehntage-root> host with a closed shadow root, so the page's
// own CSS (button / svg / font rules) can't restyle it. `popup` is the host —
// for positioning, removal and "was this click inside?" (events from inside a
// shadow root are retargeted to the host). `popupRoot` is the .zehntage-popup
// box inside, which every query and handler works on.
let popup = null;
let popupRoot = null;
// content.css, fetched by the background once, for the shadow roots.
let popupCss = "";
const popupStyles = new Set();
chrome.runtime.sendMessage({ action: "popupCss" }, (r) => {
  if (chrome.runtime.lastError || !r || !r.ok) return;
  popupCss = r.css + POPUP_CSS_EXTRA;
  for (const el of popupStyles) el.textContent = popupCss;
});
const POPUP_CSS_EXTRA = `
:host { all: initial; }
.zehntage-popup:not(.zehntage-popup--sheet) { position: static; }
`;
// In a subframe the popup is drawn by the top frame (over the whole page, not
// squeezed into the iframe): selections, dismissals and keys are posted up.
const IN_FRAME = window.top !== window;
// This frame asked the top frame to show a popup that may still be open.
let remotePopupOpen = false;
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
function updateAnswerModel({ provider, claudeModel, cliModel }) {
  answerModelIsOpus =
    ((!provider || provider === "claude") && (!claudeModel || claudeModel === "claude-opus-5-5")) ||
    (provider === "claude-cli" && cliModel === "opus");
}
let knownWords = {};
let enabled = false;
// True once a Gemini API key is stored — gates lookups and offers settings.
let apiKeyPresent = false;
// Anchor rect of the most recent popup, so the sheet's gear can reopen settings.
let lastRect = null;

function formatElapsed(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

// Phones/tablets: coarse pointer, no hover. Drives the bottom-sheet UI and a
// selectionchange-based trigger (mobile text selection doesn't fire mouseup the
// way a desktop mouse gesture does).
function isMobile() {
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

// Which stored key gates the currently selected provider.
function hasKeyForProvider(provider, keys) {
  // CLI logins need no key — but only on desktop; on a phone the background
  // falls back to whichever API model has a key.
  if (provider === "codex" || provider === "claude-cli") {
    return !isMobile() || !!(keys.apiKey || keys.groqApiKey || keys.claudeApiKey);
  }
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
    popupStyles.clear();
    popup = null;
    popupRoot = null;
  }
}

function createPopup(rect, html) {
  removePopup();
  lastRect = rect;
  const mobile = isMobile();

  popup = document.createElement("zehntage-root");
  // max-content: keep the natural width near the right edge (and get moved
  // left below) instead of shrinking into the space that is left.
  popup.style.cssText = "all: initial; position: absolute; top: 0; left: 0; z-index: 2147483647; width: max-content;";
  const shadow = popup.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = popupCss;
  popupStyles.add(style);
  shadow.appendChild(style);
  popupRoot = document.createElement("div");
  popupRoot.className = "zehntage-popup";
  shadow.appendChild(popupRoot);

  if (mobile) {
    // Bottom sheet: a grip, a settings gear, and a close button on top.
    popupRoot.classList.add("zehntage-popup--sheet");
    popupRoot.innerHTML =
      '<div class="zehntage-sheet-header">' +
      '<span class="zehntage-header-actions">' +
      '<button class="zehntage-gear" title="Settings" aria-label="Settings">⚙</button>' +
      '<button class="zehntage-close-x" title="Close" aria-label="Close">✕</button>' +
      "</span></div>" +
      html;
  } else {
    popupRoot.innerHTML = html;
  }

  (document.body || document.documentElement).appendChild(popup);

  if (mobile) {
    const gear = popupRoot.querySelector(".zehntage-gear");
    if (gear) {
      gear.addEventListener("click", (e) => {
        e.stopPropagation();
        showSettings(lastRect);
      });
    }
    const closeX = popupRoot.querySelector(".zehntage-close-x");
    if (closeX) {
      closeX.addEventListener("click", (e) => {
        e.stopPropagation();
        requestSeq++;
        removePopup();
      });
    }
    return popupRoot; // sheet is anchored by CSS — no inline positioning needed
  }

  const top = rect.bottom + window.scrollY + 6;
  const left = Math.max(8, rect.left + window.scrollX);
  popup.style.top = top + "px";
  popup.style.left = left + "px";

  requestAnimationFrame(keepPopupInView);

  return popupRoot;
}

// Pull the popup left when it sticks out on the right — at creation and again
// whenever the streaming preview makes it wider.
function keepPopupInView() {
  if (!popup || popupRoot.classList.contains("zehntage-popup--sheet")) return;
  const popupRect = popup.getBoundingClientRect();
  if (popupRect.right > window.innerWidth - 8) {
    popup.style.left = Math.max(8 + window.scrollX, window.innerWidth - popupRect.width - 8 + window.scrollX) + "px";
  }
}

const SPEAKER_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">' +
  '<path d="M4 9v6h4l5 5V4L8 9H4z"/>' +
  '<path d="M16.5 12a4.5 4.5 0 0 0-2-3.74v7.48a4.5 4.5 0 0 0 2-3.74z"/>' +
  "</svg>";

function showLoading(rect) {
  createPopup(rect, '<span class="zehntage-loading">Translating...</span>');
}

// extra: { widget, forms } — the model's helper-card field and German forms.
function showTranslation(rect, word, translation, notes, context, article, isSingleWord, pageContext, elapsed, lang, model, timingTitle, extra = {}) {
  const wordLower = word.toLowerCase();
  const alreadySaved = knownWords.hasOwnProperty(wordLower);
  const display = article ? `${article} ${word}` : word;
  // Elide the source side only; keep the translation full.
  const displayElided = elideMiddle(display);
  // Old cached/known words predate the lang field — a German article is still
  // a reliable enough hint to pronounce them correctly.
  const speakLang = lang || (article ? "de-DE" : "");

  const wiki = wikiFound[word] ? wikiHtml(wikiFound[word]) : "";
  let html = `<span class="word">${escapeHtml(displayElided).replace(/\n/g, "<br>")}</span>${wiki} → ${escapeHtml(translation).replace(/\n/g, "<br>")}`;
  if (isSingleWord) {
    html += ` <button class="btn-speak" data-text="${escapeAttr(display)}" data-lang="${escapeAttr(speakLang)}" title="Pronounce" aria-label="Pronounce">${SPEAKER_ICON}</button>`;
  }

  if (extra.forms) {
    html += `<div class="zehntage-forms">${escapeHtml(extra.forms)}</div>`;
  }
  if (notes) {
    html += `<div class="notes">${escapeHtml(notes)}</div>`;
  }
  // Below the streamed text, in this order: links, cards, stats.
  const dict = dictionaryLinks(word, lang, isSingleWord, article);
  if (dict) html += `<div class="zehntage-dict">${dict}</div>`;
  // Instant cards from the selection itself first, then the model's.
  const widgets = localWidgets(word);
  const modelWidget = parseWidget(extra.widget);
  if (modelWidget && !widgets.some((w) => w.type === modelWidget.type)) widgets.push(modelWidget);
  for (const w of widgets) html += `<div class="zehntage-widget">${widgetHtml(w)}</div>`;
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
  el.querySelectorAll(".zehntage-widget").forEach((cardEl, k) => fillWidget(cardEl, widgets[k]));
  attachWikiLink(el, word, lang);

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
    provider = "claude",
    groqModel = "",
    claudeModel = "claude-opus-5-5",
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
        <option value="codex"${selected("codex")}>Sol 6.1 fast (Codex exec, desktop)</option>
        <option value="gemini"${selected("gemini")}>Gemini 3.5 Flash Lite</option>
        <option value="groq-120b"${selected("groq-120b")}>GPT OSS 120B (Groq)</option>
        <option value="groq-20b"${selected("groq-20b")}>GPT OSS 20B (Groq)</option>
        <option value="groq-qwen"${selected("groq-qwen")}>Qwen3.6 27B (Groq)</option>
        <option value="claude"${selected("claude")}>Claude Sonnet 5</option>
        <option value="claude-haiku"${selected("claude-haiku")}>Claude Haiku 5.5</option>
        <option value="claude-opus"${selected("claude-opus")}>Claude Opus 5.5 fast</option>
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
    const choiceV = val("provider") || "claude-opus";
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
        widget: r.widget || "",
        forms: r.forms || "",
        model,
      };
      // A new selection or dismissal since the click → nothing to override.
      if (!shouldRender(myGen, requestSeq)) return;
      const elapsed = formatElapsed(performance.now() - startTime);
      showTranslation(rect, text, r.translation, r.notes, r.context, r.article || "", isSingleWord, context, elapsed, r.lang || "", model, "", { widget: r.widget, forms: r.forms });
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

// --- Answer extras: converter widget and Wikipedia link ---

// The model's widget field → { type: "time", utc, zone } |
// { type: "money", amount, currency } | { type: "stock", ticker } | null.
// Formats (see the prompts in background.js): "time|HH:MM|Zone",
// "time|YYYY-MM-DD HH:MM|Zone", "money|123.45|USD", "stock|AAPL".
function parseWidget(raw, now = Date.now()) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.trim().split("|").map((p) => p.trim());
  if (parts[0] === "time" && parts.length === 3) {
    const m = /^(?:(\d{4})-(\d{2})-(\d{2})[ T])?(\d{1,2}):(\d{2})$/.exec(parts[1]);
    const zone = parts[2];
    if (!m || !isTimeZone(zone)) return null;
    const [h, mi] = [+m[4], +m[5]];
    if (h > 23 || mi > 59) return null;
    // No date given → today, as it is in that zone.
    const today = zonedParts(now, zone);
    const [y, mo, d] = m[1] ? [+m[1], +m[2], +m[3]] : [today.year, today.month, today.day];
    return { type: "time", utc: wallTimeToUtc(y, mo, d, h, mi, zone), zone, dated: !!m[1] };
  }
  if (parts[0] === "money" && parts.length === 3) {
    const amount = parseAmount(parts[1]);
    const currency = parts[2].toUpperCase();
    if (amount === null || !/^[A-Z]{3}$/.test(currency)) return null;
    return { type: "money", amount, currency };
  }
  if (parts[0] === "unit" && parts.length === 3) {
    const amount = parseAmount(parts[1]);
    const unit = UNITS[parts[2]] ? parts[2] : Object.keys(UNITS).find((u) => u.toLowerCase() === parts[2].toLowerCase());
    if (amount === null || !unit) return null;
    return { type: "unit", amount, unit };
  }
  if (parts[0] === "stock" && parts.length === 2 && /^[A-Za-z0-9.\-^=]{1,15}$/.test(parts[1])) {
    return { type: "stock", ticker: parts[1].toUpperCase() };
  }
  if (parts[0] === "date" && parts.length === 2) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parts[1]);
    if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
    return { type: "date", y: +m[1], m: +m[2], d: +m[3] };
  }
  if (parts[0] === "calc" && parts.length === 2) {
    const value = evalArithmetic(parts[1]);
    return value === null ? null : { type: "calc", expr: parts[1], value };
  }
  if (parts[0] === "place" && parts.length === 3 && parts[1] && isTimeZone(parts[2])) {
    return { type: "place", name: parts[1], zone: parts[2] };
  }
  if (parts[0] === "flight" && parts.length === 2 && /^[A-Z0-9]{2}\d{1,4}[A-Z]?$/i.test(parts[1].replace(/\s/g, ""))) {
    const code = parts[1].replace(/\s/g, "").toUpperCase();
    return { type: "link", icon: "✈️", title: `Flight ${code}`, sub: "live status on Flightradar24", url: `https://www.flightradar24.com/data/flights/${code.toLowerCase()}` };
  }
  if (parts[0] === "parcel" && parts.length === 2 && /^[A-Z0-9]{8,35}$/i.test(parts[1].replace(/\s/g, ""))) {
    const code = parts[1].replace(/\s/g, "").toUpperCase();
    return { type: "link", icon: "📦", title: code, sub: "track shipment (any carrier)", url: `https://parcelsapp.com/en/tracking/${code}` };
  }
  if (parts[0] === "abbr" && parts.length === 2 && parts[1]) {
    return { type: "abbr", full: parts[1] };
  }
  if (parts[0] === "repo" && parts.length === 2 && /^[\w.-]+\/[\w.-]+$/.test(parts[1])) {
    return { type: "repo", repo: parts[1] };
  }
  if (parts[0] === "package" && parts.length === 3 && ["npm", "pypi", "crates"].includes(parts[1]) && /^(@[\w.-]+\/)?[\w.-]+$/.test(parts[2])) {
    return { type: "package", registry: parts[1], name: parts[2] };
  }
  if ((parts[0] === "movie" || parts[0] === "series") && parts.length >= 2 && parts[1]) {
    return { type: "media", media: parts[0], title: parts[1], year: /^\d{4}$/.test(parts[2] || "") ? parts[2] : "" };
  }
  if (parts[0] === "book" && parts.length >= 2 && parts[1]) {
    return { type: "book", title: parts[1], author: parts[2] || "" };
  }
  if (parts[0] === "game" && parts.length === 2 && parts[1]) {
    return { type: "game", title: parts[1] };
  }
  if (parts[0] === "size" && parts.length === 4 && SIZE_KINDS[parts[1]] && ["US", "UK", "EU"].includes(parts[2].toUpperCase())) {
    const size = parseAmount(parts[3]);
    return size === null ? null : { type: "size", kind: parts[1], system: parts[2].toUpperCase(), size };
  }
  if (parts[0] === "cook" && parts.length === 4 && COOK_UNITS[parts[2].toLowerCase()]) {
    const amount = parseFraction(parts[1]);
    return amount === null ? null : { type: "cook", amount, unit: parts[2].toLowerCase(), ingredient: parts[3].toLowerCase() };
  }
  return null;
}

// "1 1/2", "3/4", "½", "2.5" → number.
function parseFraction(s) {
  const t = String(s).replace("½", " 1/2").replace("¼", " 1/4").replace("¾", " 3/4").replace("⅓", " 1/3").replace("⅔", " 2/3").trim();
  const m = /^(\d+(?:[.,]\d+)?)?(?:\s*(\d+)\/(\d+))?$/.exec(t);
  if (!m || (!m[1] && !m[2])) return null;
  return (m[1] ? Number(m[1].replace(",", ".")) : 0) + (m[2] ? +m[2] / +m[3] : 0);
}

// --- Sizes: everything via a common scale per kind ---
// Shoes go through UK size: men UK = US − 1, women UK = US − 2, and
// EU ≈ 1.27 × UK + 31.8 (UK 8 = EU 42). Dresses: EU = US + 30 = UK + 28.
// Men's jackets: EU = US + 10 = UK + 10.
const SIZE_KINDS = {
  "shoe-men": { label: "Men's shoes", toBase: { US: (x) => x - 1, UK: (x) => x, EU: (x) => (x - 31.8) / 1.27 }, from: { US: (b) => b + 1, UK: (b) => b, EU: (b) => 1.27 * b + 31.8 }, step: 0.5 },
  "shoe-women": { label: "Women's shoes", toBase: { US: (x) => x - 2, UK: (x) => x, EU: (x) => (x - 31.8) / 1.27 }, from: { US: (b) => b + 2, UK: (b) => b, EU: (b) => 1.27 * b + 31.8 }, step: 0.5 },
  dress: { label: "Women's clothing", toBase: { US: (x) => x, UK: (x) => x - 2, EU: (x) => x - 30 }, from: { US: (b) => b, UK: (b) => b + 2, EU: (b) => b + 30 }, step: 2 },
  jacket: { label: "Men's jackets", toBase: { US: (x) => x, UK: (x) => x, EU: (x) => x - 10 }, from: { US: (b) => b, UK: (b) => b, EU: (b) => b + 10 }, step: 1 },
};

function convertSize(kind, system, size) {
  const k = SIZE_KINDS[kind];
  const base = k.toBase[system](size);
  return ["EU", "UK", "US"].filter((s) => s !== system).map((s) => [s, Math.round(k.from[s](base) / k.step) * k.step]);
}

// --- Cooking: volume units → grams via typical densities (g per cup) ---
const COOK_UNITS = { cup: 236.6, tbsp: 14.79, tsp: 4.93, oz: 29.57, stick: 118.3 };
const G_PER_CUP = {
  flour: 125, "all-purpose flour": 125, "bread flour": 130, "whole wheat flour": 120, sugar: 200, "granulated sugar": 200,
  "brown sugar": 220, "powdered sugar": 120, "icing sugar": 120, butter: 227, rice: 185, oats: 90, "rolled oats": 90,
  "cocoa powder": 85, cocoa: 85, honey: 340, "maple syrup": 315, oil: 218, "olive oil": 216, milk: 245, water: 237,
  cream: 240, yogurt: 245, "chocolate chips": 170, nuts: 140, almonds: 140, walnuts: 120, raisins: 150, salt: 290,
  cornstarch: 128, "baking powder": 220, "baking soda": 220, cheese: 113, "grated cheese": 100, breadcrumbs: 108,
};

function convertCook(amount, unit, ingredient) {
  const ml = amount * COOK_UNITS[unit];
  const rows = [[ml, "ml"]];
  const name = ingredient.replace(/^(cups?|tbsp|tsp) of /, "");
  const key = Object.keys(G_PER_CUP).sort((a, b) => b.length - a.length).find((k) => name.includes(k));
  if (unit === "stick" && /butter/.test(name)) rows.unshift([amount * 113, "g"]);
  else if (unit === "oz" && !key) rows.unshift([amount * 28.35, "g (weight oz)"]);
  else if (key) rows.unshift([(ml / 236.6) * G_PER_CUP[key], "g"]);
  return rows;
}

// Country calling codes → [country, zone] for "what time is it there".
const DIAL_CODES = {
  1: ["USA / Canada", "America/New_York"], 7: ["Russia", "Europe/Moscow"], 20: ["Egypt", "Africa/Cairo"], 30: ["Greece", "Europe/Athens"],
  31: ["Netherlands", "Europe/Amsterdam"], 32: ["Belgium", "Europe/Brussels"], 33: ["France", "Europe/Paris"], 34: ["Spain", "Europe/Madrid"],
  36: ["Hungary", "Europe/Budapest"], 39: ["Italy", "Europe/Rome"], 40: ["Romania", "Europe/Bucharest"], 41: ["Switzerland", "Europe/Zurich"],
  43: ["Austria", "Europe/Vienna"], 44: ["United Kingdom", "Europe/London"], 45: ["Denmark", "Europe/Copenhagen"], 46: ["Sweden", "Europe/Stockholm"],
  47: ["Norway", "Europe/Oslo"], 48: ["Poland", "Europe/Warsaw"], 49: ["Germany", "Europe/Berlin"], 52: ["Mexico", "America/Mexico_City"],
  55: ["Brazil", "America/Sao_Paulo"], 61: ["Australia", "Australia/Sydney"], 62: ["Indonesia", "Asia/Jakarta"], 65: ["Singapore", "Asia/Singapore"],
  66: ["Thailand", "Asia/Bangkok"], 81: ["Japan", "Asia/Tokyo"], 82: ["South Korea", "Asia/Seoul"], 84: ["Vietnam", "Asia/Ho_Chi_Minh"],
  86: ["China", "Asia/Shanghai"], 90: ["Turkey", "Europe/Istanbul"], 91: ["India", "Asia/Kolkata"], 351: ["Portugal", "Europe/Lisbon"],
  353: ["Ireland", "Europe/Dublin"], 358: ["Finland", "Europe/Helsinki"], 371: ["Latvia", "Europe/Riga"], 372: ["Estonia", "Europe/Tallinn"],
  375: ["Belarus", "Europe/Minsk"], 380: ["Ukraine", "Europe/Kyiv"], 420: ["Czechia", "Europe/Prague"], 421: ["Slovakia", "Europe/Bratislava"],
  852: ["Hong Kong", "Asia/Hong_Kong"], 886: ["Taiwan", "Asia/Taipei"], 971: ["UAE", "Asia/Dubai"], 972: ["Israel", "Asia/Jerusalem"],
};

// --- Arithmetic without eval: + - * / ^ %, parentheses, unary minus ---
// "1,500" is a thousands separator, "2,5" a German decimal comma. null when
// the text isn't a well-formed expression.
function evalArithmetic(src) {
  const text = String(src)
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/,/g, ".")
    .replace(/[×x·]/g, "*")
    .replace(/[÷:]/g, "/")
    .replace(/[−–]/g, "-")
    .replace(/\s+/g, "");
  if (!text || !/^[\d.+\-*/^%()]+$/.test(text)) return null;
  let i = 0;
  const peek = () => text[i];
  function primary() {
    if (peek() === "(") {
      i++;
      const v = sum();
      if (peek() !== ")") throw 0;
      i++;
      return v;
    }
    if (peek() === "-") {
      i++;
      return -power();
    }
    if (peek() === "+") {
      i++;
      return power();
    }
    const m = /^\d+(?:\.\d+)?|^\.\d+/.exec(text.slice(i));
    if (!m) throw 0;
    i += m[0].length;
    let v = Number(m[0]);
    while (peek() === "%") {
      i++;
      v /= 100;
    }
    return v;
  }
  function power() {
    const base = primary();
    if (peek() === "^") {
      i++;
      return base ** power(); // right-associative
    }
    return base;
  }
  function product() {
    let v = power();
    while (peek() === "*" || peek() === "/") v = text[i++] === "*" ? v * power() : v / power();
    return v;
  }
  function sum() {
    let v = product();
    while (peek() === "+" || peek() === "-") v = text[i++] === "+" ? v + product() : v - product();
    return v;
  }
  try {
    const v = sum();
    return i === text.length && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

// --- Things recognized in the selection itself, without the model ---

function isbnValid(d) {
  if (d.length === 10) {
    let sum = 0;
    for (let k = 0; k < 10; k++) sum += (d[k] === "X" ? 10 : +d[k]) * (10 - k);
    return sum % 11 === 0;
  }
  if (d.length === 13 && /^97[89]/.test(d)) {
    let sum = 0;
    for (let k = 0; k < 13; k++) sum += +d[k] * (k % 2 ? 3 : 1);
    return sum % 10 === 0;
  }
  return false;
}

function ibanValid(iban) {
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const digit of v) rem = (rem * 10 + +digit) % 97;
  }
  return rem === 1;
}

// German federal laws whose gesetze-im-internet.de path is just the
// lowercased abbreviation.
const LAWS = new Set(["BGB", "StGB", "HGB", "ZPO", "StPO", "AO", "GmbHG", "AktG", "UrhG", "BDSG", "AufenthG", "EStG", "UStG", "KSchG", "ArbZG", "BUrlG", "StVO", "StVG", "VwVfG", "SGB", "TMG", "TTDSG", "PatG", "MarkenG", "InsO", "BetrVG", "WEG", "BauGB"]);

function localWidgets(raw) {
  const t = raw.trim();
  const out = [];
  if (!t || t.length > 120) return out;
  let m;
  if ((m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(t)) || /^(rgb|hsl)a?\([\d\s.,%/]+\)$/i.test(t)) {
    out.push({ type: "color", css: t });
  }
  if ((m = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/\S+)$/i.exec(t))) {
    out.push({ type: "link", icon: "📄", title: m[1], sub: "open via doi.org", url: `https://doi.org/${m[1]}` });
  }
  if ((m = /^(?:arXiv:\s*)?(\d{4}\.\d{4,5})(v\d+)?$/i.exec(t))) {
    out.push({ type: "link", icon: "📄", title: `arXiv:${m[1]}${m[2] || ""}`, sub: "abstract on arxiv.org", url: `https://arxiv.org/abs/${m[1]}${m[2] || ""}` });
  }
  const isbn = t.replace(/^ISBN(?:-1[03])?:?\s*/i, "").replace(/[\s-]/g, "").toUpperCase();
  if (/^(\d{9}[\dX]|\d{13})$/.test(isbn) && isbnValid(isbn)) {
    out.push({ type: "link", icon: "📚", title: `ISBN ${isbn}`, sub: "book on Open Library", url: `https://openlibrary.org/isbn/${isbn}` });
  }
  if (/^\d{10}(\d{3})?$/.test(t)) {
    const ms = t.length === 13 ? +t : +t * 1000;
    if (ms > Date.UTC(2001, 0) && ms < Date.UTC(2040, 0)) out.push({ type: "time", utc: ms, zone: "UTC", label: "Unix time" });
  }
  const iban = t.replace(/\s/g, "").toUpperCase();
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) {
    out.push({ type: "iban", iban, valid: ibanValid(iban) });
  }
  if ((m = /^(-?\d{1,2}\.\d{2,})°?\s*([NS])?[,;\s]\s*(-?\d{1,3}\.\d{2,})°?\s*([EOW])?$/i.exec(t))) {
    const lat = +m[1] * (/s/i.test(m[2] || "") ? -1 : 1);
    const lon = +m[3] * (/w/i.test(m[4] || "") ? -1 : 1);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      out.push({ type: "link", icon: "📍", title: `${lat}, ${lon}`, sub: "show on OpenStreetMap", url: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}` });
    }
  }
  if ((m = /^§+\s*(\d+[a-z]?)(?:\s+(?:Abs\.|Absatz)\s*\d+)?(?:\s+(?:S\.|Satz)\s*\d+)?\s+([A-Za-zÄÖÜäöü]+)$/.exec(t))) {
    const law = [...LAWS].find((l) => l.toLowerCase() === m[2].toLowerCase());
    if (law) out.push({ type: "link", icon: "⚖️", title: `§ ${m[1]} ${law}`, sub: "Gesetze im Internet", url: `https://www.gesetze-im-internet.de/${law.toLowerCase()}/__${m[1]}.html` });
  }
  if ((m = /^Art(?:\.|ikel)\s*(\d+[a-z]?)(?:\s+(?:Abs\.|Absatz)\s*\d+)?\s+GG$/i.exec(t))) {
    out.push({ type: "link", icon: "⚖️", title: `Art. ${m[1]} GG`, sub: "Grundgesetz, Gesetze im Internet", url: `https://www.gesetze-im-internet.de/gg/art_${m[1]}.html` });
  }
  if ((m = /^CVE-(\d{4})-(\d{4,})$/i.exec(t))) {
    out.push({ type: "link", icon: "🛡️", title: t.toUpperCase(), sub: "NVD vulnerability entry", url: `https://nvd.nist.gov/vuln/detail/${t.toUpperCase()}` });
  }
  if ((m = /^(?:npm\s+(?:i|install|add)|yarn\s+add|pnpm\s+(?:add|i|install)|bun\s+add)\s+(?:-[-\w]+\s+)*((?:@[\w.-]+\/)?[\w.-]+)/.exec(t))) {
    out.push({ type: "package", registry: "npm", name: m[1].replace(/@[\d^~.x*]+$/, "") });
  } else if ((m = /^(?:pip3?|uv\s+pip|uv|poetry|pipx)\s+(?:install|add)\s+(?:-[-\w]+\s+)*([\w.-]+)/.exec(t))) {
    out.push({ type: "package", registry: "pypi", name: m[1] });
  } else if ((m = /^cargo\s+(?:add|install)\s+(?:-[-\w]+\s+)*([\w-]+)/.exec(t))) {
    out.push({ type: "package", registry: "crates", name: m[1] });
  }
  if ((m = /^(?:https?:\/\/)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(t))) {
    out.push({ type: "repo", repo: m[1] });
  }
  if ((m = /^(?:\+|00)(\d[\d\s\-/().]{6,20}\d)$/.exec(t))) {
    const digits = m[1].replace(/\D/g, "");
    const code = [3, 2, 1].map((n) => digits.slice(0, n)).find((c) => DIAL_CODES[c]);
    if (code && digits.length >= 8 && digits.length <= 15) out.push({ type: "phone", number: "+" + digits, code, country: DIAL_CODES[code][0], zone: DIAL_CODES[code][1] });
  }
  if ((m = /^RFC\s*(\d{1,5})$/i.exec(t))) {
    out.push({ type: "link", icon: "📜", title: `RFC ${m[1]}`, sub: "rfc-editor.org", url: `https://www.rfc-editor.org/rfc/rfc${m[1]}` });
  }
  // A bare arithmetic expression (needs an operator between numbers).
  // Dates ("2026-12-06", "12/06/2026"), phone numbers ("030-1234") and "24/7"
  // look like arithmetic, so a lone "/" or an unspaced "-" doesn't count.
  if (/^[\d\s.,+\-*/^%()×÷x−–]+$/.test(t) && /\d/.test(t) && /[+*^×÷x]|\s[-−–]\s/.test(t)) {
    const value = evalArithmetic(t);
    if (value !== null) out.push({ type: "calc", expr: t, value });
  }
  return out;
}

function parseAmount(s) {
  const clean = s.replace(/[^\d.\-]/g, "");
  if (!/\d/.test(clean)) return null;
  const n = Number(clean);
  return Number.isFinite(n) ? n : null;
}

// Unit → [dimension, factor to the SI-ish base (m, kg, m², m³, m/s)] or a
// temperature. Each converts to the other system's everyday units.
const UNITS = {
  in: ["len", 0.0254], ft: ["len", 0.3048], yd: ["len", 0.9144], mi: ["len", 1609.344], nmi: ["len", 1852],
  mm: ["len", 0.001], cm: ["len", 0.01], m: ["len", 1], km: ["len", 1000],
  oz: ["mass", 0.028349523], lb: ["mass", 0.45359237], st: ["mass", 6.35029318], g: ["mass", 0.001], kg: ["mass", 1], t: ["mass", 1000],
  "fl oz": ["vol", 2.95735e-5], cup: ["vol", 2.36588e-4], pt: ["vol", 4.73176e-4], qt: ["vol", 9.46353e-4], gal: ["vol", 3.785411784e-3],
  ml: ["vol", 1e-6], l: ["vol", 1e-3],
  sqft: ["area", 0.09290304], acre: ["area", 4046.8564224], sqmi: ["area", 2589988.11], m2: ["area", 1], ha: ["area", 1e4], km2: ["area", 1e6],
  mph: ["speed", 0.44704], kn: ["speed", 0.514444], "km/h": ["speed", 1 / 3.6], "m/s": ["speed", 1],
  F: ["temp"], C: ["temp"],
  mpg: ["fuel"], "l/100km": ["fuel"],
};
const METRIC = new Set(["mm", "cm", "m", "km", "g", "kg", "t", "ml", "l", "m2", "ha", "km2", "km/h", "m/s", "C", "l/100km"]);
// Targets per dimension, for imperial (→ metric) and metric (→ imperial) sources.
const UNIT_TARGETS = {
  len: [["mm", "cm", "m", "km"], ["in", "ft", "mi"]],
  mass: [["g", "kg"], ["oz", "lb"]],
  vol: [["ml", "l"], ["fl oz", "gal"]],
  area: [["m2", "ha", "km2"], ["sqft", "acre", "sqmi"]],
  speed: [["km/h"], ["mph"]],
};

// The one or two most readable conversions of amount unit.
function convertUnit(amount, unit) {
  const [dim, factor] = UNITS[unit];
  if (dim === "temp") {
    return unit === "F" ? [[(amount - 32) * 5 / 9, "°C"]] : [[amount * 9 / 5 + 32, "°F"]];
  }
  if (dim === "fuel") {
    // Reciprocal both ways: mpg = 235.21 / (l/100km).
    return amount ? [[235.214583 / amount, unit === "mpg" ? "l/100km" : "mpg"]] : [];
  }
  const base = amount * factor;
  const targets = UNIT_TARGETS[dim][METRIC.has(unit) ? 1 : 0];
  // The largest target unit in which the value is still >= 1, plus the next smaller one.
  let i = targets.length - 1;
  while (i > 0 && Math.abs(base / UNITS[targets[i]][1]) < 1) i--;
  return [targets[i], targets[i - 1]].filter(Boolean).map((u) => [base / UNITS[u][1], u]);
}

function fmtNum(n) {
  const a = Math.abs(n);
  return new Intl.NumberFormat("de-DE", { maximumFractionDigits: a >= 100 ? 0 : a >= 10 ? 1 : 2 }).format(n);
}

function isTimeZone(zone) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function zonedParts(utcMs, zone) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const p = {};
  for (const { type, value } of f.formatToParts(new Date(utcMs))) p[type] = +value;
  return p;
}

// How far the zone's wall clock is ahead of UTC at that instant.
function zoneOffsetMs(utcMs, zone) {
  const p = zonedParts(utcMs, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
}

// Wall-clock time in a zone → epoch ms. The second pass fixes the offset when
// the first guess landed on the other side of a DST switch.
function wallTimeToUtc(y, mo, d, h, mi, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const first = guess - zoneOffsetMs(guess, zone);
  return guess - zoneOffsetMs(first, zone);
}

const HOME_ZONES = [
  ["Europe/Berlin", "Germany"],
  ["America/Los_Angeles", "Pacific"],
];

// One row per zone: the selected one first, then Germany and Pacific.
function timeRows(utc, zone) {
  const zones = [[zone, HOME_ZONES.find(([z]) => z === zone)?.[1] || zone.split("/").pop().replace(/_/g, " ")]];
  for (const hz of HOME_ZONES) if (hz[0] !== zone) zones.push(hz);
  const baseDay = zonedParts(utc, zone);
  return zones.map(([z, label]) => {
    const p = zonedParts(utc, z);
    const dayShift = Math.round((Date.UTC(p.year, p.month - 1, p.day) - Date.UTC(baseDay.year, baseDay.month - 1, baseDay.day)) / 864e5);
    const when = new Intl.DateTimeFormat("en-GB", { timeZone: z, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(utc);
    const abbr = new Intl.DateTimeFormat("en-US", { timeZone: z, timeZoneName: "short" }).formatToParts(utc).find((x) => x.type === "timeZoneName")?.value || "";
    return { label, when, abbr, dayShift };
  });
}

function money(amount, currency) {
  const a = Math.abs(amount);
  try {
    return new Intl.NumberFormat("de-DE", {
      style: "currency", currency,
      notation: a >= 1e6 ? "compact" : "standard",
      // Below 1 (fees, satoshis, cents of a token) fixed decimals would round
      // to 0,00 — keep 3 significant digits instead. Millions: "2,5 Mio. $".
      ...(a > 0 && a < 1
        ? { maximumSignificantDigits: 3 }
        : { maximumFractionDigits: a >= 1e6 ? 1 : a >= 100 ? 0 : 2 }),
    }).format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
}

// Not in the exchange-rate feed; priced through Yahoo's <CODE>-USD instead.
const CRYPTO = new Set(["BTC", "ETH", "SOL", "XRP", "DOGE", "ADA", "TRX", "TON", "LTC", "DOT", "AVAX", "LINK", "BNB", "XMR", "USDT", "USDC", "SHIB", "MATIC", "POL", "BCH", "XLM", "ATOM", "NEAR", "ARB", "OP", "SUI", "APT"]);

const FX_TARGETS = ["EUR", "USD", "RUB"];

const card = (icon, rows) =>
  `<span class="zehntage-widget-icon">${icon}</span><div class="zehntage-widget-rows">${rows}</div>`;
const row = (html, cls = "") => `<div class="zehntage-widget-row${cls ? " " + cls : ""}"><span>${html}</span></div>`;

function relDays(days) {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  const a = Math.abs(days);
  const span = a >= 60 ? `${Math.round(a / 30.44)} months` : a >= 14 ? `${Math.round(a / 7)} weeks (${a} days)` : `${a} days`;
  return days > 0 ? `in ${span}` : `${span} ago`;
}

function widgetHtml(w) {
  if (w.type === "date") {
    const utc = Date.UTC(w.y, w.m - 1, w.d);
    const now = zonedParts(Date.now(), "Europe/Berlin");
    const days = Math.round((utc - Date.UTC(now.year, now.month - 1, now.day)) / 864e5);
    const when = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(utc);
    return card("📅", row(escapeHtml(when), "zehntage-widget-src") + row(escapeHtml(relDays(days)), "zehntage-widget-dim"));
  }
  if (w.type === "calc") {
    return card("🧮", row(escapeHtml(w.expr), "zehntage-widget-dim") + row("= " + escapeHtml(fmtNum(w.value)), "zehntage-widget-src"));
  }
  if (w.type === "place") {
    const now = Date.now();
    const when = new Intl.DateTimeFormat("en-GB", { timeZone: w.zone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
    const diffH = (zoneOffsetMs(now, w.zone) - zoneOffsetMs(now, "Europe/Berlin")) / 36e5;
    const diff = diffH === 0 ? "same time as Germany" : `${diffH > 0 ? "+" : ""}${diffH}h vs Germany`;
    const url = `https://www.openstreetmap.org/search?query=${encodeURIComponent(w.name)}`;
    return card("📍", row(`<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(w.name)}</a>`, "zehntage-widget-src") +
      row(`now ${escapeHtml(when)} <span class="zehntage-widget-dim">· ${escapeHtml(diff)}</span>`));
  }
  if (w.type === "link") {
    return card(w.icon, row(`<a href="${escapeAttr(w.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(w.title)}</a>`, "zehntage-widget-src") +
      (w.sub ? row(escapeHtml(w.sub), "zehntage-widget-dim") : ""));
  }
  if (w.type === "abbr") {
    return card("🔤", row(escapeHtml(w.full), "zehntage-widget-src"));
  }
  if (w.type === "color") {
    return card(`<span class="zehntage-swatch" style="background:${escapeAttr(w.css)}"></span>`, row(escapeHtml(w.css), "zehntage-widget-src"));
  }
  if (w.type === "phone") {
    const now = Date.now();
    const when = new Intl.DateTimeFormat("en-GB", { timeZone: w.zone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
    const many = w.code === "1" || w.code === "7" || w.code === "61" || w.code === "55" || w.code === "52" ? " (east)" : "";
    return card("📞", row(`<a href="tel:${escapeAttr(w.number)}">${escapeHtml(w.number)}</a>`, "zehntage-widget-src") +
      row(`${escapeHtml(w.country)} · now ${escapeHtml(when)}${many}`, "zehntage-widget-dim"));
  }
  if (w.type === "size") {
    return card("👟", row(`${escapeHtml(SIZE_KINDS[w.kind].label)} ${escapeHtml(w.system)} ${escapeHtml(fmtNum(w.size))}`, "zehntage-widget-src") +
      convertSize(w.kind, w.system, w.size).map(([sys, v]) => row(`${sys} ${escapeHtml(fmtNum(v))}`)).join("") +
      row("approximate — brands differ", "zehntage-widget-dim"));
  }
  if (w.type === "cook") {
    return card("🥣", row(`${escapeHtml(fmtNum(w.amount))} ${escapeHtml(w.unit)} ${escapeHtml(w.ingredient)}`, "zehntage-widget-src") +
      convertCook(w.amount, w.unit, w.ingredient).map(([v, u]) => row(`≈ ${escapeHtml(fmtNum(v))} ${escapeHtml(u)}`)).join(""));
  }
  if (w.type === "repo" || w.type === "package" || w.type === "media" || w.type === "book" || w.type === "game") {
    const icon = { repo: "🐙", package: "📦", media: w.media === "series" ? "📺" : "🎬", book: "📖", game: "🎮" }[w.type];
    const title = { repo: w.repo, package: `${w.name} (${w.registry})`, media: w.title + (w.year ? ` (${w.year})` : ""), book: w.title, game: w.title }[w.type];
    return card(icon, row(escapeHtml(title), "zehntage-widget-src") + '<div class="zehntage-widget-fill zehntage-widget-dim">loading…</div>');
  }
  if (w.type === "iban") {
    const pretty = w.iban.replace(/(.{4})/g, "$1 ").trim();
    const bank = w.iban.startsWith("DE") ? ` · BLZ ${w.iban.slice(4, 12)}` : "";
    return card("🏦", row(escapeHtml(pretty), "zehntage-widget-src") +
      row(w.valid ? `valid IBAN · ${escapeHtml(w.iban.slice(0, 2))}${escapeHtml(bank)}` : '<span class="zehntage-down">checksum wrong — typo?</span>'));
  }
  if (w.type === "time") {
    return '<span class="zehntage-widget-icon">🕒</span><div class="zehntage-widget-rows">' +
      timeRows(w.utc, w.zone).map((r, i) =>
        `<div class="zehntage-widget-row${i === 0 ? " zehntage-widget-src" : ""}"><span class="zehntage-widget-label">${escapeHtml(i === 0 && w.label ? w.label : r.label)}</span>` +
        `<span>${escapeHtml(r.when)} <span class="zehntage-widget-dim">${escapeHtml(r.abbr)}</span>` +
        (r.dayShift ? ` <span class="zehntage-widget-shift">${r.dayShift > 0 ? "+" : ""}${r.dayShift}d</span>` : "") +
        "</span></div>").join("") + "</div>";
  }
  if (w.type === "unit") {
    const label = (u) => u.replace("m2", "m²").replace("km2", "km²");
    return '<span class="zehntage-widget-icon">📏</span><div class="zehntage-widget-rows">' +
      `<div class="zehntage-widget-row zehntage-widget-src"><span>${escapeHtml(fmtNum(w.amount) + " " + label(w.unit === "F" || w.unit === "C" ? "°" + w.unit : w.unit))}</span></div>` +
      convertUnit(w.amount, w.unit).map(([v, u]) => `<div class="zehntage-widget-row"><span>≈ ${escapeHtml(fmtNum(v) + " " + label(u))}</span></div>`).join("") +
      "</div>";
  }
  if (w.type === "money") {
    return `<span class="zehntage-widget-icon">💱</span><div class="zehntage-widget-rows"><div class="zehntage-widget-row zehntage-widget-src"><span>${escapeHtml(money(w.amount, w.currency))}</span></div><div class="zehntage-widget-fill zehntage-widget-dim">converting…</div></div>`;
  }
  return `<span class="zehntage-widget-icon">📈</span><div class="zehntage-widget-rows"><div class="zehntage-widget-row zehntage-widget-src"><span>${escapeHtml(w.ticker)}</span></div><div class="zehntage-widget-fill zehntage-widget-dim">loading quote…</div></div>`;
}

function extras(req) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ action: "extras", ...req }, (r) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else if (!r || !r.ok) reject(new Error((r && r.error) || "no response"));
      else resolve(r.data);
    });
  });
}

// Money and stock rows need live data — filled in after the popup is drawn,
// only while that same popup is still open.
const compact = (n) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
const ago = (iso) => relDays(Math.round((Date.parse(iso) - Date.now()) / 864e5));
const link = (url, label) => `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;

async function fillWidget(el, w) {
  if (!["money", "stock", "repo", "package", "media", "book", "game"].includes(w.type)) return;
  const slot = el.querySelector(".zehntage-widget-fill");
  if (!slot) return;
  try {
    let html = "";
    const src = el.querySelector(".zehntage-widget-src span");
    if (w.type === "repo") {
      const r = await extras({ kind: "repo", repo: w.repo });
      if (src) src.innerHTML = link(r.url, r.name);
      html = (r.description ? row(escapeHtml(r.description)) : "") +
        row(`★ ${escapeHtml(compact(r.stars))}${r.language ? " · " + escapeHtml(r.language) : ""}${r.license && r.license !== "NOASSERTION" ? " · " + escapeHtml(r.license) : ""} · pushed ${escapeHtml(ago(r.pushed))}${r.archived ? ' · <span class="zehntage-down">archived</span>' : ""}`, "zehntage-widget-dim");
    } else if (w.type === "package") {
      const p = await extras({ kind: "package", registry: w.registry, name: w.name });
      if (src) src.innerHTML = link(p.url, `${p.name} ${p.version}`) + ` <span class="zehntage-widget-dim">${escapeHtml(w.registry)}</span>`;
      html = (p.description ? row(escapeHtml(p.description)) : "") +
        (p.downloads ? row(`${escapeHtml(compact(p.downloads))} downloads / ${escapeHtml(p.period)}`, "zehntage-widget-dim") : "");
    } else if (w.type === "media") {
      const m = await extras({ kind: "media", media: w.media, title: w.title, year: w.year });
      if (src) src.innerHTML = link(m.wikipedia, m.title);
      html = (m.description ? row(escapeHtml(m.description), "zehntage-widget-dim") : "") +
        (m.scores.length ? row(m.scores.map((x) => `${escapeHtml(x.source)} <b>${escapeHtml(x.value)}</b>`).join(" · ")) : row("no review scores on Wikidata", "zehntage-widget-dim")) +
        row([m.imdb && link(m.imdb, "IMDb"), m.letterboxd && link(m.letterboxd, "Letterboxd")].filter(Boolean).join(" · "));
    } else if (w.type === "book") {
      const b = await extras({ kind: "book", title: w.title, author: w.author });
      if (src) src.innerHTML = link(b.url, b.title);
      html = row(escapeHtml([b.author, b.year].filter(Boolean).join(", ")), "zehntage-widget-dim") +
        row((b.rating ? `★ <b>${b.rating.toFixed(1)}</b>/5 <span class="zehntage-widget-dim">(${b.count} on Open Library)</span> · ` : "") + link(b.goodreads, "Goodreads"));
    } else if (w.type === "game") {
      const g = await extras({ kind: "game", title: w.title });
      if (src) src.innerHTML = link(g.url, g.name);
      const price = g.price
        ? g.price.final === 0 ? "free" : money(g.price.final, g.price.currency) + (g.price.initial > g.price.final ? ` <span class="zehntage-up">−${Math.round(100 - (g.price.final / g.price.initial) * 100)}%</span>` : "")
        : "";
      html = row([price && `Steam ${price}`, g.metascore && `Metacritic <b>${escapeHtml(g.metascore)}</b>`].filter(Boolean).join(" · ") || "on Steam");
    } else if (w.type === "money") {
      let base = w.currency;
      let amount = w.amount;
      let unitLine = "";
      let fx = CRYPTO.has(base) ? null : await extras({ kind: "fx", base }).catch(() => null);
      if (!fx) {
        // Crypto (or anything else the rate feed lacks): its USD price, then
        // the normal USD rates.
        const q = await extras({ kind: "stock", ticker: `${base}-USD` });
        amount = w.amount * q.price;
        unitLine = row(`1 ${escapeHtml(base)} ≈ ${escapeHtml(money(q.price, "USD"))}`, "zehntage-widget-dim");
        base = "USD";
        fx = await extras({ kind: "fx", base });
      }
      html = FX_TARGETS.filter((c) => c !== w.currency && fx.rates[c])
        .map((c) => row(`≈ ${escapeHtml(money(amount * fx.rates[c], c))}`)).join("") + unitLine;
    } else {
      const q = await extras({ kind: "stock", ticker: w.ticker });
      const pct = q.changePct == null ? "" : ` <span class="${q.changePct >= 0 ? "zehntage-up" : "zehntage-down"}">${q.changePct >= 0 ? "▲" : "▼"} ${Math.abs(q.changePct).toFixed(2)}%</span>`;
      html = `<div class="zehntage-widget-row"><span>${escapeHtml(q.name)}</span></div><div class="zehntage-widget-row"><span>${escapeHtml(money(q.price, q.currency))}${pct}</span></div>`;
      if (q.currency !== "EUR") {
        try {
          const { rates } = await extras({ kind: "fx", base: q.currency });
          if (rates.EUR) html += `<div class="zehntage-widget-row zehntage-widget-dim"><span>≈ ${escapeHtml(money(q.price * rates.EUR, "EUR"))}</span></div>`;
        } catch {}
      }
    }
    if (el.isConnected) slot.outerHTML = html || '<div class="zehntage-widget-dim">no data</div>';
  } catch (err) {
    if (el.isConnected) slot.textContent = err.message;
  }
}

// Dictionary links for a single word: DWDS + Duden for German, Wiktionary
// for everything else.
function dictionaryLinks(word, lang, isSingleWord, article) {
  if (!isSingleWord || word.length > 40) return "";
  const l = (lang || (article ? "de" : "")).slice(0, 2).toLowerCase();
  const a = (url, label) => `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  const w = encodeURIComponent(word);
  if (l === "de") return a(`https://www.dwds.de/wb/${w}`, "DWDS") + a(`https://www.duden.de/suchen/dudenonline/${w}`, "Duden");
  if (!l) return "";
  return a(`https://en.wiktionary.org/wiki/${w}#${{ en: "English", ru: "Russian", fr: "French", es: "Spanish", it: "Italian", ja: "Japanese", nl: "Dutch" }[l] || ""}`, "Wiktionary");
}

// Wikipedia article for the selection: the page's language first, then the
// word's own (from the model), then English.
const wikiCache = {};
function wikiLink(text, lang) {
  const pageLang = (document.documentElement.lang || "").slice(0, 2).toLowerCase();
  const langs = [...new Set([pageLang, (lang || "").slice(0, 2).toLowerCase(), "en"].filter(Boolean))];
  const key = langs.join(",") + ":" + text;
  if (!wikiCache[key]) {
    wikiCache[key] = extras({ kind: "wiki", text, langs })
      .then((page) => {
        if (page && !wikiFound[text]) wikiFound[text] = page;
        return page;
      })
      .catch(() => null);
  }
  return wikiCache[key];
}

// Articles already found, by selected text — drawn synchronously (in the
// streaming preview and the final popup alike) so the line doesn't shift.
const wikiFound = {};

function wikiHtml(page) {
  const title = `Wikipedia: ${page.title}${page.extract ? " — " + page.extract : ""}`;
  return `<a class="zehntage-wiki" href="${escapeAttr(page.url)}" target="_blank" rel="noopener noreferrer" title="${escapeAttr(title)}" aria-label="${escapeAttr("Wikipedia: " + page.title)}">${WIKI_ICON}</a>`;
}

const WIKI_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="currentColor" opacity=".18"/>' +
  '<text x="12" y="16.5" text-anchor="middle" font-family="Georgia,serif" font-size="13" font-weight="700" fill="currentColor">W</text></svg>';

async function attachWikiLink(el, word, lang) {
  const page = await wikiLink(word, lang);
  if (!page || !el.isConnected || el.querySelector(".zehntage-wiki")) return;
  const a = document.createElement("a");
  a.className = "zehntage-wiki";
  a.href = page.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.title = `Wikipedia: ${page.title}${page.extract ? " — " + page.extract : ""}`;
  a.setAttribute("aria-label", `Wikipedia: ${page.title}`);
  a.innerHTML = WIKI_ICON;
  // Always right after the word, single word or phrase alike.
  const anchor = el.querySelector(".word");
  if (anchor) anchor.after(a);
  else el.prepend(a);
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
  const wiki = wikiFound[word] ? wikiHtml(wikiFound[word]) : "";
  let html = `<span class="word">${escapeHtml(display).replace(/\n/g, "<br>")}</span>${wiki} → ${fmt("translation")}`;
  // The speaker sits where the final popup puts it; it works once lang is in.
  if (isSingleWord) html += ` <button class="btn-speak" disabled aria-label="Pronounce">${SPEAKER_ICON}</button>`;
  if (typeof fields.forms === "string" && fields.forms) html += `<div class="zehntage-forms">${fmt("forms")}</div>`;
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
  const sel = window.getSelection();
  const text = sel.toString().trim();

  // No real, non-collapsed selection → nothing to translate.
  if (!text || sel.rangeCount === 0 || sel.getRangeAt(0).collapsed) {
    if (IN_FRAME) dismissRemote();
    else removePopup();
    return;
  }

  const range = sel.getRangeAt(0);
  const r = range.getBoundingClientRect();
  const rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  const isSingleWord = /^\S+$/.test(text);

  // Get surrounding context
  const container = findBlockAncestor(range.commonAncestorContainer);
  const context = (container.textContent || "").substring(0, 500);

  if (IN_FRAME) {
    remotePopupOpen = true;
    postUp({ type: "lookup", text, context, isSingleWord, rect, url: pageUrl().substring(0, 200) });
    return;
  }
  return runLookup({ text, context, isSingleWord, rect });
}

// --- Subframes: the top frame shows the popup ---
// Each frame forwards to its parent; the parent finds the <iframe> the message
// came from, shifts the rect by that iframe's position, and passes it on until
// the top frame, which runs the lookup over the whole page.

function postUp(msg) {
  window.parent.postMessage({ zehntage: 1, ...msg }, "*");
}

function dismissRemote() {
  if (!remotePopupOpen) return;
  remotePopupOpen = false;
  postUp({ type: "dismiss" });
}

window.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.zehntage !== 1 || e.source === window) return;
  // Only messages from one of this document's own frames.
  const frame = [...document.querySelectorAll("iframe, frame")].find((f) => f.contentWindow === e.source);
  if (!frame) return;
  const msg = { ...d };
  if (d.type === "lookup" && d.rect) {
    const fr = frame.getBoundingClientRect();
    const dx = fr.left + frame.clientLeft;
    const dy = fr.top + frame.clientTop;
    msg.rect = { ...d.rect, left: d.rect.left + dx, right: d.rect.right + dx, top: d.rect.top + dy, bottom: d.rect.bottom + dy };
  }
  if (IN_FRAME) {
    if (d.type === "lookup") remotePopupOpen = true;
    else if (d.type === "dismiss") remotePopupOpen = false;
    window.parent.postMessage(msg, "*");
    return;
  }
  if (d.type === "lookup" && typeof d.text === "string" && d.text) {
    runLookup({ text: d.text.slice(0, 5000), context: String(d.context || "").slice(0, 500), isSingleWord: !!d.isSingleWord, rect: msg.rect, url: d.url });
  } else if (d.type === "dismiss") {
    requestSeq++;
    removePopup();
  } else if (d.type === "key" && d.key === "o") {
    const btn = popupRoot && popupRoot.querySelector(".btn-opus:not(:disabled)");
    if (btn) btn.click();
  }
});

async function runLookup({ text, context, isSingleWord, rect, url }) {
  // Measured from the moment a selection is acted on to the moment the full
  // answer is rendered — shown next to the result so slow responses are visible.
  const startTime = performance.now();
  const elapsedNow = () => formatElapsed(performance.now() - startTime);

  // A new selection supersedes any earlier in-flight lookup: tag this one so
  // a slow/out-of-order response from a previous selection can't overwrite it.
  const myGen = ++requestSeq;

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

  // The Wikipedia check needs no model — start it with the request so the
  // link is usually ready by the time the answer is drawn.
  wikiLink(text, "");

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
      c.model,
      "",
      { widget: c.widget, forms: c.forms }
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
            keepPopupInView();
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
        url: (url || pageUrl()).substring(0, 200),
        isSingleWord,
        startedAt: Date.now() - Math.round(performance.now() - startTime),
        sentAt: Date.now(), // epoch: comparable across page and service worker
      });
      // Only now draw the loading popup: building it forces a layout of the
      // whole page, which shouldn't delay the request. createPopup's
      // removePopup disconnects activeTranslatePort (the previous lookup), so
      // this port becomes the active one only afterwards — or it would cancel
      // its own request.
      showLoading(rect);
      activeTranslatePort = port;
      loadingEl = popupRoot ? popupRoot.querySelector(".zehntage-loading") : null;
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
      widget: result.widget || "",
      forms: result.forms || "",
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
      timingTitle,
      { widget: result.widget, forms: result.forms }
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
    if (IN_FRAME) dismissRemote();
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
    // The real target, also inside our shadow root (e.target is the host there).
    const t = e.composedPath ? e.composedPath()[0] : e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (IN_FRAME && remotePopupOpen) {
      e.preventDefault();
      e.stopImmediatePropagation();
      postUp({ type: "key", key: "o" });
      return;
    }
    const btn = popupRoot && popupRoot.querySelector(".btn-opus:not(:disabled)");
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
  } else if (IN_FRAME && remotePopupOpen) {
    // A click in this frame closes the popup the top frame is showing.
    dismissRemote();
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
    if (popupRoot && popupRoot.querySelector(".zehntage-save")) return;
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
    "cliModel",
  ]);
  updateAnswerModel(keys);
  apiKeyPresent = hasKeyForProvider(keys.provider || "claude", keys);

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
  if (changes.provider || changes.claudeModel || changes.cliModel) {
    chrome.storage.local.get(["provider", "claudeModel", "cliModel"]).then(updateAnswerModel);
  }
  if (["provider", "groqModel", "claudeModel", "cliModel"].some((k) => changes[k] && changes[k].oldValue !== changes[k].newValue)) {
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
        apiKeyPresent = hasKeyForProvider(keys.provider || "claude", keys);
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
