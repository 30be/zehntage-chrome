/**
 * Tests for content.js selection-gesture handling.
 * Run with: node test_content.js
 *
 * These test the pure function extracted from content.js without
 * needing the Chrome extension APIs.
 */

// --- Extract testable functions ---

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

console.log("content.js selection-gesture tests:");

test("normal selection (no prior popup) shows", () => {
  assert(isPureDismissal(false, "", "Hund") === false);
});

test("pure dismissal with no selection is suppressed", () => {
  assert(isPureDismissal(true, "foo", "") === true);
});

test("pure dismissal with stale unchanged selection is suppressed", () => {
  assert(isPureDismissal(true, "foo", "foo") === true);
});

test("BUG: new selection via press-drag while popup open must show", () => {
  assert(isPureDismissal(true, "", "And I am wound so tightly") === false);
});

test("BUG: multi-click then drag extends selection must show", () => {
  assert(
    isPureDismissal(
      true,
      "When it's at its darkest",
      "When it's at its darkest, it's my favourite bit\nAnd I am wound so tightly"
    ) === false
  );
});

test("dismiss then brand-new different selection must show", () => {
  assert(isPureDismissal(true, "alt", "neu") === false);
});

// Simulate the mouseup/dismiss sequencing protocol.
function makeSeq() {
  let seq = 0;
  return {
    startLookup: () => ++seq,      // a new selection begins a lookup
    dismiss: () => { seq++; },     // dismiss/Escape invalidates in-flight
    seq: () => seq,
  };
}

test("single lookup renders its own response", () => {
  const s = makeSeq();
  const gen = s.startLookup();
  assert(shouldRender(gen, s.seq()) === true);
});

test("RACE: out-of-order response from older selection is dropped", () => {
  const s = makeSeq();
  const genA = s.startLookup();
  const genB = s.startLookup();
  assert(shouldRender(genA, s.seq()) === false); // A is stale
  assert(shouldRender(genB, s.seq()) === true);  // B is current
});

test("RACE: response after dismissal does not re-open popup", () => {
  const s = makeSeq();
  const genA = s.startLookup();
  s.dismiss();
  assert(shouldRender(genA, s.seq()) === false);
});

// --- Streaming preview: partial JSON ---

// Load the real parser from content.js (the "Streaming preview" section up to
// previewHtml, which needs the DOM helpers) instead of a drifting copy.
const src = require("fs").readFileSync(__dirname + "/content.js", "utf8");
const section = src.slice(src.indexOf("// --- Streaming preview ---"), src.indexOf("// The popup body for a half-streamed"));
const { parsePartialJson } = new Function(section + "\nreturn { parsePartialJson };")();

// Every prefix of a full answer: never throws, every field is a prefix of its
// final value (nothing half-decoded ever shows), and the whole text parses
// exactly like JSON.parse.
function checkAllPrefixes(name, full) {
  test(`partial JSON: every prefix of ${name}`, () => {
    const final = JSON.parse(full.slice(full.indexOf("{"), full.lastIndexOf("}") + 1));
    let bad = 0;
    for (let n = 0; n <= full.length; n++) {
      const { fields } = parsePartialJson(full.slice(0, n));
      for (const [k, v] of Object.entries(fields)) {
        const f = final[k];
        const ok = typeof v === "string" ? typeof f === "string" && f.startsWith(v) : v === f;
        if (!ok && bad++ < 3) console.error(`    prefix ${n}: ${k}=${JSON.stringify(v)}`);
      }
    }
    assert(bad === 0, `${bad} prefixes produced a wrong field`);
    assert(JSON.stringify(parsePartialJson(full).fields) === JSON.stringify(final), "complete text equals JSON.parse");
  });
}

checkAllPrefixes(
  "a word answer",
  '{"article":"","translation":"важный","notes":"From Latin importare, \'to bring in\'","context":"an <b>important</b> problem"}'
);
checkAllPrefixes(
  "escapes, \\u and surrogate pairs",
  '{"translation":"\\u0436\\u0438\\u0442\\u044c \\"quoted\\" a\\\\b","notes":"line1\\nline2 \\ud83d\\ude00 end\\t/"}'
);
checkAllPrefixes("pretty-printed with numbers and booleans", '{\n  "translation": "x",\n  "n": -12.5e2,\n  "ok": true,\n  "z": null\n}');
checkAllPrefixes("a ```json fence around it", '```json\n{"translation":"перчатка","notes":"Hand + Schuh"}\n```');

test("partial JSON: open field is reported, closed ones are not", () => {
  assertEqual(parsePartialJson('{"translation":"важ').open, "translation", "open string");
  assertEqual(parsePartialJson('{"translation":"важный",').open, null, "closed string");
  assertEqual(parsePartialJson('{"translation":').open, "translation", "value not started");
  assertEqual(parsePartialJson('{"transl').open, null, "half a key is not a field");
});

test("partial JSON: half literals and half escapes are held back", () => {
  assertEqual(JSON.stringify(parsePartialJson('{"ok":tru').fields), "{}", "half true");
  assertEqual(JSON.stringify(parsePartialJson('{"n":12').fields), "{}", "number may continue");
  assertEqual(parsePartialJson('{"t":"a\\').fields.t, "a", "lone backslash");
  assertEqual(parsePartialJson('{"t":"a\\u04').fields.t, "a", "half \\u escape");
  assertEqual(parsePartialJson('{"t":"a\\ud83d').fields.t, "a", "high surrogate without its pair");
});

test("partial JSON: no object yet → nothing", () => {
  assertEqual(JSON.stringify(parsePartialJson("Sure! Here")), '{"fields":{},"open":null}', "chatter only");
});


// --- Converter widget (real code from content.js's "Answer extras" section) ---

const extrasSection = src.slice(src.indexOf("// --- Answer extras:"), src.indexOf("function money("));
const { parseWidget, timeRows, wallTimeToUtc, convertUnit } = new Function(
  extrasSection + "\nreturn { parseWidget, timeRows, wallTimeToUtc, convertUnit };"
)();

test("widget: time with explicit date, PT → Germany across midnight", () => {
  const w = parseWidget("time|2026-12-08 17:00|America/Los_Angeles");
  assertEqual(new Date(w.utc).toISOString(), "2026-12-09T01:00:00.000Z", "17:00 PST = 01:00Z");
  const rows = timeRows(w.utc, w.zone);
  assertEqual(rows.length, 2, "source + Germany (Pacific deduped)");
  assertEqual(rows[1].label, "Germany", "second row is Germany");
  assert(rows[1].when.includes("02:00"), "Germany shows 02:00, got " + rows[1].when);
  assertEqual(rows[1].dayShift, 1, "next day in Germany");
});

test("widget: DST — PDT in summer, and the gap weeks of March", () => {
  assertEqual(new Date(wallTimeToUtc(2026, 7, 1, 17, 0, "America/Los_Angeles")).toISOString(), "2026-07-02T00:00:00.000Z", "PDT is UTC-7");
  // 2026-03-20: US already on DST, Europe not yet → 8h apart instead of 9.
  const utc = wallTimeToUtc(2026, 3, 20, 9, 0, "America/Los_Angeles");
  assert(timeRows(utc, "America/Los_Angeles")[1].when.includes("17:00"), "9:00 PDT = 17:00 CET");
  assertEqual(new Date(wallTimeToUtc(2026, 10, 25, 3, 30, "Europe/Berlin")).toISOString(), "2026-10-25T02:30:00.000Z", "after fall-back");
});

test("widget: time without date uses today in that zone; third zone gets 3 rows", () => {
  const now = Date.UTC(2026, 11, 6, 12, 0);
  const w = parseWidget("time|9:30|Asia/Tokyo", now);
  assertEqual(new Date(w.utc).toISOString(), "2026-12-06T00:30:00.000Z", "Tokyo 9:30 today");
  const rows = timeRows(w.utc, w.zone);
  assertEqual(rows.map((r) => r.label).join(","), "Tokyo,Germany,Pacific", "labels");
  assertEqual(rows[2].dayShift, -1, "Pacific is the previous day");
});

test("widget: money, stock, junk", () => {
  assertEqual(JSON.stringify(parseWidget("money|2500000|usd")), '{"type":"money","amount":2500000,"currency":"USD"}', "money");
  assertEqual(JSON.stringify(parseWidget("stock|sap.de")), '{"type":"stock","ticker":"SAP.DE"}', "stock");
  assertEqual(parseWidget(""), null, "empty");
  assertEqual(parseWidget("time|25:00|Europe/Berlin"), null, "bad hour");
  assertEqual(parseWidget("time|17:00|Mars/Olympus"), null, "bad zone");
  assertEqual(parseWidget("money|lots|USD"), null, "bad amount");
  assertEqual(parseWidget("weather|sunny"), null, "unknown type");
});

test("widget: units convert to the other system's readable units", () => {
  const r = (a, u) => convertUnit(a, u).map(([v, x]) => `${Math.round(v * 10) / 10} ${x}`).join(" / ");
  assertEqual(r(72, "F"), "22.2 °C", "°F → °C");
  assertEqual(r(5, "mi"), "8 km / 8046.7 m", "miles → km, m");
  assertEqual(r(6, "ft"), "1.8 m / 182.9 cm", "feet → m, cm");
  assertEqual(r(180, "lb"), "81.6 kg / 81646.6 g", "pounds → kg");
  assertEqual(r(100, "km/h"), "62.1 mph", "km/h → mph");
  assertEqual(r(30, "mpg"), "7.8 l/100km", "mpg → l/100km");
  assertEqual(JSON.stringify(parseWidget("unit|1,500|sqft")), '{"type":"unit","amount":1500,"unit":"sqft"}', "comma thousands");
  assertEqual(parseWidget("unit|3|parsec"), null, "unknown unit");
});

// --- Summary ---

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
