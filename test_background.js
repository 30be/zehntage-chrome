/**
 * Tests for background.js prompt building and response parsing.
 * Run with: node test_background.js
 *
 * These test the pure functions extracted from background.js without
 * needing the Chrome extension APIs.
 */

// --- Extract testable functions ---

function buildWordPrompt(word, context) {
  return `The learner is a native Russian speaker, fluent in English, learning German. They are studying the word "${word}", which appeared in the text below.

Provide four fields:
- article: if "${word}" is a German common noun, return its definite article ("der", "die", or "das"). Otherwise (verbs, adjectives, English/Russian words, anything that is not a noun) return an empty string.
- translation: "${word}" translated into Russian — or into English if the word is itself Russian. Expand abbreviations using the text. For Japanese words, append the pronunciation in brackets.
- notes: a short explanation, max ~25 words, that makes the word stick. When the translation alone loses nuance, say what the word actually means; always add a memory hook — a compound breakdown, a genuine cognate the learner already knows, a sound-alike, or a vivid image. Never leave this empty.
- context: the single sentence from the text below that best shows the word in use, trimmed to just that sentence, with the studied word wrapped in <b></b>. If the text below has no usable sentence, invent a short natural one.

Examples:
- "vollenden" → article: "", translation: "завершить", notes: "voll ('full') + enden ('to end') — to bring something fully to its end."
- "Handschuh" → article: "der", translation: "перчатка", notes: "Hand + Schuh ('shoe') — literally a 'shoe for the hand'."
- "Wetter" → article: "das", translation: "погода", notes: "the English cognate 'weather' — literally the same word."

Text:
${context}`;
}

function buildTranslatePrompt(text) {
  return `Translate the text between the === markers into Russian — or into English if it is already Russian. Expand abbreviations using the surrounding words. Translate only that text, nothing else.

===
${text}
===`;
}

function buildSummaryPrompt(text) {
  return `Summarize the text between the === markers in Russian — or in English if the text is itself in Russian. Keep the summary concise (a few sentences, max ~60 words). Summarize only that text, nothing else.

===
${text}
===`;
}

function countWords(text) {
  return (text.trim().match(/\S+/g) || []).length;
}

function parseGeminiResponse(responseText) {
  const cleaned = responseText
    .replace(/^```json\s*/, "")
    .replace(/```\s*$/, "")
    .trim();
  return JSON.parse(cleaned);
}

// Per-model Claude request knobs (see background.js).
function claudeReasoningParams(model) {
  if (model === "claude-haiku-5-5") {
    return { max_tokens: 1024, thinking: { type: "disabled" }, output_config: { effort: "low" } };
  }
  if (model === "claude-opus-5-5") {
    return { max_tokens: 4096, output_config: { effort: "low" }, speed: "fast" };
  }
  return { max_tokens: 4096 };
}

function buildContextWithBold(context, word) {
  const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return context.replace(new RegExp(`(${escapedWord})`, "gi"), "<b>$1</b>");
}

// --- Test runner ---

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  if (actual === expected) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${message}`);
    console.error(`    expected: ${JSON.stringify(expected)}`);
    console.error(`    actual:   ${JSON.stringify(actual)}`);
  }
}

function test(name, fn) {
  try {
    fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name} — ${err.message}`);
  }
}

// --- Tests ---

console.log("background.js tests:");

test("buildWordPrompt includes word and context", () => {
  const prompt = buildWordPrompt("Hund", "Der Hund ist groß");
  assert(prompt.includes('"Hund"'), "should contain the word");
  assert(prompt.includes("Der Hund ist groß"), "should contain context");
  assert(prompt.includes("translation"), "should mention translation field");
  assert(prompt.includes("notes"), "should mention notes field");
  assert(prompt.includes("context"), "should mention context field");
});

test("buildWordPrompt does not mention JSON or output format", () => {
  const prompt = buildWordPrompt("Hund", "Der Hund ist groß");
  assert(!prompt.includes("JSON"), "should not mention JSON");
  assert(!prompt.includes("===BEGIN==="), "should not contain old delimiters");
});

test("buildTranslatePrompt wraps text in === markers", () => {
  const prompt = buildTranslatePrompt("Der schnelle Fuchs");
  assert(prompt.includes("==="), "should have === markers");
  assert(prompt.includes("Der schnelle Fuchs"), "should contain the text");
  assert(!prompt.includes("notes"), "should not ask for notes");
  assert(!prompt.includes("JSON"), "should not mention JSON");
});

test("parseGeminiResponse handles clean JSON", () => {
  const result = parseGeminiResponse('{"translation":"dog","notes":"Common pet"}');
  assertEqual(result.translation, "dog", "translation");
  assertEqual(result.notes, "Common pet", "notes");
});

test("parseGeminiResponse strips markdown fences", () => {
  const result = parseGeminiResponse(
    '```json\n{"translation":"cat","notes":""}\n```'
  );
  assertEqual(result.translation, "cat", "translation");
});

test("parseGeminiResponse handles whitespace", () => {
  const result = parseGeminiResponse(
    '  \n{"translation":"bird","notes":"flies"}  \n'
  );
  assertEqual(result.translation, "bird", "translation");
});

test("parseGeminiResponse throws on invalid JSON", () => {
  let threw = false;
  try {
    parseGeminiResponse("not json at all");
  } catch {
    threw = true;
  }
  assert(threw, "should throw on invalid JSON");
});

test("buildContextWithBold highlights word case-insensitively", () => {
  const result = buildContextWithBold("Der Hund ist ein hund", "hund");
  assertEqual(
    result,
    "Der <b>Hund</b> ist ein <b>hund</b>",
    "should bold all occurrences"
  );
});

test("buildContextWithBold handles special regex chars", () => {
  const result = buildContextWithBold("test (word) here", "(word)");
  assertEqual(
    result,
    "test <b>(word)</b> here",
    "should handle parens in word"
  );
});

test("buildWordPrompt includes example translations", () => {
  const prompt = buildWordPrompt("test", "some context");
  assert(prompt.includes('"vollenden"'), "should include vollenden example");
  assert(prompt.includes('"Handschuh"'), "should include Handschuh example");
  assert(prompt.includes('article: "der"'), "should show 'der' article example");
  assert(prompt.includes('article: "das"'), "should show 'das' article example");
});

test("buildWordPrompt asks for the article field", () => {
  const prompt = buildWordPrompt("Hund", "Der Hund");
  assert(prompt.includes("article:"), "should mention the article field");
  assert(prompt.includes('"der", "die", or "das"'), "should list the three articles");
});

test("buildSummaryPrompt summarizes the marked text", () => {
  const prompt = buildSummaryPrompt("a very long passage");
  assert(prompt.includes("Summarize"), "should ask to summarize");
  assert(prompt.includes("a very long passage"), "should contain the text");
  assert(prompt.includes("===\na very long passage\n==="), "should wrap text in markers");
  assert(!prompt.includes("Translate"), "should not ask to translate");
});

test("countWords picks the right prompt at the 100-word threshold", () => {
  assertEqual(countWords("hello world"), 2, "two words");
  assertEqual(countWords("   "), 0, "whitespace only");
  const long = Array(105).fill("word").join(" ");
  assert(countWords(long) > 100, "should detect long passage");
});

test("buildTranslatePrompt translates only the marked text", () => {
  const prompt = buildTranslatePrompt("some text");
  assert(
    prompt.includes("Translate only that text, nothing else."),
    "should instruct to translate only the marked text"
  );
});

// --- Claude request params ---

test("claudeReasoningParams turns thinking off for Haiku 5.5", () => {
  const p = claudeReasoningParams("claude-haiku-5-5");
  assertEqual(p.thinking && p.thinking.type, "disabled", "thinking disabled");
  assertEqual(p.output_config && p.output_config.effort, "low", "low effort");
  assertEqual(p.max_tokens, 1024, "max_tokens");
});

test("claudeReasoningParams leaves other models' thinking alone, with headroom", () => {
  // Sonnet 5.5 / Opus 5.5 400 on thinking "disabled" — never send it to them.
  for (const m of ["claude-sonnet-5", "claude-sonnet-5-5", undefined]) {
    const p = claudeReasoningParams(m);
    assert(!("thinking" in p), `${m}: no thinking field`);
    assert(!("output_config" in p), `${m}: no output_config`);
    assert(!("speed" in p), `${m}: no fast mode`);
    assert(p.max_tokens >= 2048, `${m}: max_tokens leaves room for thinking`);
  }
});

test("claudeReasoningParams runs Opus 5.5 at low effort, never thinking disabled", () => {
  const p = claudeReasoningParams("claude-opus-5-5");
  assertEqual(p.speed, "fast", "fast mode");
  assert(!("thinking" in p), "no thinking field (disabled is a 400 on Opus 5.5)");
  assertEqual(p.output_config && p.output_config.effort, "low", "low effort");
  assert(p.max_tokens >= 2048, "max_tokens leaves room for thinking");
});

// --- Summary ---

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
