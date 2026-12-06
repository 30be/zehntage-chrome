const keyInput = document.getElementById("key");
const groqKeyInput = document.getElementById("groq-key");
const claudeKeyInput = document.getElementById("claude-key");
const cerebrasKeyInput = document.getElementById("cerebras-key");
const providerInput = document.getElementById("provider");
const ankiUrlInput = document.getElementById("anki-url");
const ankiKeyInput = document.getElementById("anki-key");
const sitesInput = document.getElementById("sites");
const saveBtn = document.getElementById("save");
const statusEl = document.getElementById("status");
const wordCountEl = document.getElementById("word-count");

// Load existing settings
chrome.storage.local.get(
  ["apiKey", "groqApiKey", "claudeApiKey", "cerebrasApiKey", "groqModel", "claudeModel", "cliModel", "provider", "ankiUrl", "ankiKey", "sitePatterns", "words"],
  ({ apiKey, groqApiKey, claudeApiKey, cerebrasApiKey, groqModel, claudeModel, cliModel, provider, ankiUrl, ankiKey, sitePatterns, words }) => {
    if (apiKey) {
      keyInput.value = apiKey;
      statusEl.textContent = "Key saved.";
    }
    if (groqApiKey) {
      groqKeyInput.value = groqApiKey;
    }
    if (claudeApiKey) {
      claudeKeyInput.value = claudeApiKey;
    }
    if (cerebrasApiKey) {
      cerebrasKeyInput.value = cerebrasApiKey;
    }
    providerInput.value =
      provider === "claude-cli"
        ? `cli-${cliModel || "haiku"}`
        : provider === "groq"
        ? groqModel === "qwen/qwen3.6-27b"
          ? "groq-qwen"
          : groqModel === "openai/gpt-oss-20b"
            ? "groq-20b"
            : "groq-120b"
        : !provider || provider === "claude"
          ? claudeModel === "claude-haiku-5-5"
            ? "claude-haiku"
            : !claudeModel || claudeModel === "claude-opus-5-5"
              ? "claude-opus"
              : "claude"
          : provider === "cerebras"
            ? "cerebras"
            : provider === "gemini" ? "gemini" : "codex";
    if (ankiUrl) {
      ankiUrlInput.value = ankiUrl;
    }
    if (ankiKey) {
      ankiKeyInput.value = ankiKey;
    }
    if (sitePatterns) {
      sitesInput.value = sitePatterns.join("\n");
    }
    const count = words ? Object.keys(words).length : 0;
    wordCountEl.textContent = `${count} word${count !== 1 ? "s" : ""} in list`;
  }
);

saveBtn.addEventListener("click", () => {
  const choice = providerInput.value;
  const provider = choice.startsWith("cli-")
    ? "claude-cli"
    : choice.startsWith("groq")
    ? "groq"
    : choice.startsWith("claude")
      ? "claude"
      : choice === "cerebras"
        ? "cerebras"
        : choice === "gemini" ? "gemini" : "codex";
  const cliModel = choice.startsWith("cli-") ? choice.slice(4) : undefined;
  const claudeModel =
    choice === "claude-haiku" ? "claude-haiku-5-5" : choice === "claude-opus" ? "claude-opus-5-5" : "claude-sonnet-5";
  const groqModel =
    choice === "groq-20b"
      ? "openai/gpt-oss-20b"
      : choice === "groq-qwen"
        ? "qwen/qwen3.6-27b"
        : "openai/gpt-oss-120b";
  const key = keyInput.value.trim();
  const groqKey = groqKeyInput.value.trim();
  const claudeKey = claudeKeyInput.value.trim();
  const cerebrasKey = cerebrasKeyInput.value.trim();
  if (provider === "gemini" && !key) {
    statusEl.textContent = "Enter the Gemini key first.";
    return;
  }
  if (provider === "groq" && !groqKey) {
    statusEl.textContent = "Enter the Groq key first.";
    return;
  }
  if (provider === "claude" && !claudeKey) {
    statusEl.textContent = "Enter the Anthropic key first.";
    return;
  }
  if (provider === "cerebras" && !cerebrasKey) {
    statusEl.textContent = "Enter the Cerebras key first.";
    return;
  }

  // Normalize the MCP URL: strip a trailing /mcp and any trailing slashes.
  const ankiUrl = ankiUrlInput.value
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/mcp$/, "")
    .replace(/\/+$/, "");
  const ankiKey = ankiKeyInput.value.trim();

  const sitePatterns = sitesInput.value
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  chrome.storage.local.set(
    { apiKey: key, groqApiKey: groqKey, claudeApiKey: claudeKey, cerebrasApiKey: cerebrasKey, provider, groqModel, claudeModel, ...(cliModel ? { cliModel } : {}), ankiUrl, ankiKey, sitePatterns },
    () => {
      ankiUrlInput.value = ankiUrl;
      statusEl.textContent = "Saved!";
      setTimeout(() => (statusEl.textContent = "Key saved."), 1500);
    }
  );
});

// --- Usage log (written by background.js logUsage) ---

const usageStatsEl = document.getElementById("usage-stats");
const usageExportBtn = document.getElementById("usage-export");
const usageClearBtn = document.getElementById("usage-clear");

function percentile(sorted, p) {
  if (sorted.length === 0) return "–";
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function spread(values) {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (v.length === 0) return "–";
  return `p50 ${percentile(v, 50)} · p90 ${percentile(v, 90)} · p99 ${percentile(v, 99)} · max ${v[v.length - 1]}`;
}

// Share of lookups that did not end in an answer, per selection-size bucket —
// where that climbs is a natural place for the selection limit.
function failureBySize(log) {
  const buckets = [100, 500, 2000, 8000, Infinity];
  const lines = [];
  let lo = 0;
  for (const hi of buckets) {
    const inBucket = log.filter((e) => e.selChars >= lo && e.selChars < hi);
    if (inBucket.length) {
      const bad = inBucket.filter((e) => e.outcome !== "ok").length;
      lines.push(`  <${hi === Infinity ? "∞" : hi} chars: ${inBucket.length} lookups, ${bad} not answered`);
    }
    lo = hi;
  }
  return lines.join("\n");
}

function renderUsage(log) {
  if (log.length === 0) {
    usageStatsEl.textContent = "No lookups logged yet.";
    return;
  }
  const main = log.filter((e) => e.model !== "Opus CLI");
  const counts = {};
  for (const e of main) counts[e.outcome] = (counts[e.outcome] || 0) + 1;
  usageStatsEl.textContent = [
    `${log.length} entries since ${log[0].t.slice(0, 10)}`,
    `outcomes: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(", ")}`,
    `over 2s: ${main.filter((e) => (e.totalMs ?? e.ms) > 2000).length}/${main.length}`,
    `answer time (ms): ${spread(main.map((e) => e.totalMs ?? e.ms))}`,
    `selection chars: ${spread(main.map((e) => e.selChars))}`,
    `selection words: ${spread(main.map((e) => e.selWords))}`,
    `input tokens: ${spread(main.map((e) => e.inTok))}`,
    `output tokens: ${spread(main.map((e) => e.outTok))}`,
    failureBySize(main),
  ].join("\n");
}

chrome.storage.local.get("usageLog", ({ usageLog = [] }) => renderUsage(usageLog));

usageExportBtn.addEventListener("click", async () => {
  const { usageLog = [] } = await chrome.storage.local.get("usageLog");
  const blob = new Blob([JSON.stringify(usageLog, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `zehntage-usage-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// Two clicks instead of confirm(): a native dialog can close the popup.
let clearArmed = false;
usageClearBtn.addEventListener("click", async () => {
  if (!clearArmed) {
    clearArmed = true;
    usageClearBtn.textContent = "Really clear?";
    setTimeout(() => {
      clearArmed = false;
      usageClearBtn.textContent = "Clear";
    }, 3000);
    return;
  }
  await chrome.storage.local.remove("usageLog");
  renderUsage([]);
  usageClearBtn.textContent = "Clear";
  clearArmed = false;
});

// "Serve PDF": reopen the tab's PDF in the bundled pdf.js viewer — the
// browser's own PDF viewer is a plugin content.js can't reach. Offered for any
// http(s)/file page that looks like a PDF (the plugin page gives no other hint).
const servePdfBtn = document.getElementById("serve-pdf");
const PDF_VIEWER = chrome.runtime.getURL("pdfjs/web/viewer.html");
chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
  const url = tab?.url || "";
  if (!/^(https?|file):/.test(url) || !/\.pdf($|[?#])/i.test(url)) return;
  servePdfBtn.hidden = false;
  servePdfBtn.addEventListener("click", async () => {
    await chrome.tabs.update(tab.id, { url: `${PDF_VIEWER}?src=${encodeURIComponent(url)}` });
    window.close();
  });
});

// Auto-serve (background.js): on unless explicitly turned off.
const autoServeInput = document.getElementById("auto-serve-pdf");
chrome.storage.local.get("autoServePdf", ({ autoServePdf }) => {
  autoServeInput.checked = autoServePdf !== false;
});
autoServeInput.addEventListener("change", () => {
  chrome.storage.local.set({ autoServePdf: autoServeInput.checked });
});
