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
const { parseWidget, timeRows, wallTimeToUtc, convertUnit, evalArithmetic, localWidgets, convertSize, convertCook, parseFraction } = new Function(
  extrasSection + "\nreturn { parseWidget, timeRows, wallTimeToUtc, convertUnit, evalArithmetic, localWidgets, convertSize, convertCook, parseFraction };"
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

test("calc: precedence, percent, commas, junk", () => {
  assertEqual(evalArithmetic("2+3*4"), 14, "precedence");
  assertEqual(evalArithmetic("(2+3)*4"), 20, "parens");
  assertEqual(evalArithmetic("2^3^2"), 512, "right-assoc power");
  assertEqual(evalArithmetic("15% * 2,400"), 360, "percent + thousands comma");
  assertEqual(evalArithmetic("2,5 × 4"), 10, "German decimal comma, ×");
  assertEqual(evalArithmetic("-3 - -2"), -1, "unary minus");
  assertEqual(evalArithmetic("2+"), null, "dangling operator");
  assertEqual(evalArithmetic("alert(1)"), null, "not arithmetic");
});

test("model widget: new types", () => {
  assertEqual(JSON.stringify(parseWidget("date|2026-12-22")), '{"type":"date","y":2026,"m":12,"d":22}', "date");
  assertEqual(parseWidget("calc|0.15*2400").value, 360, "calc");
  assertEqual(parseWidget("place|Osaka, Japan|Asia/Tokyo").zone, "Asia/Tokyo", "place");
  assertEqual(parseWidget("flight|LH 400").url, "https://www.flightradar24.com/data/flights/lh400", "flight");
  assertEqual(parseWidget("parcel|1Z999AA10123456784").type, "link", "parcel");
  assertEqual(parseWidget("abbr|Bundesministerium").full, "Bundesministerium", "abbr");
  assertEqual(parseWidget("date|2026-13-01"), null, "bad month");
});

test("local widgets: recognized without the model", () => {
  const types = (t) => localWidgets(t).map((w) => w.type + (w.icon ? ":" + w.icon : "")).join(",");
  assertEqual(types("#ff8800"), "color", "hex color");
  assertEqual(localWidgets("10.1038/nature12373")[0].url, "https://doi.org/10.1038/nature12373", "DOI");
  assertEqual(localWidgets("arXiv:2401.01234v2")[0].url, "https://arxiv.org/abs/2401.01234v2", "arXiv");
  assertEqual(localWidgets("ISBN 978-3-16-148410-0")[0].url, "https://openlibrary.org/isbn/9783161484100", "ISBN-13");
  assertEqual(types("978-3-16-148410-1"), "", "ISBN with wrong check digit");
  assertEqual(types("1796515351"), "time", "unix seconds");
  assertEqual(localWidgets("DE89 3704 0044 0532 0130 00")[0].valid, true, "valid IBAN");
  assertEqual(localWidgets("DE89 3704 0044 0532 0130 01")[0].valid, false, "IBAN typo");
  assertEqual(localWidgets("52.5200, 13.4050")[0].icon, "📍", "coordinates");
  assertEqual(localWidgets("§ 823 BGB")[0].url, "https://www.gesetze-im-internet.de/bgb/__823.html", "§ BGB");
  assertEqual(localWidgets("Art. 5 GG")[0].url, "https://www.gesetze-im-internet.de/gg/art_5.html", "Art. GG");
  assertEqual(localWidgets("cve-2024-3094")[0].title, "CVE-2024-3094", "CVE");
  assertEqual(localWidgets("RFC 9110")[0].url, "https://www.rfc-editor.org/rfc/rfc9110", "RFC");
  assertEqual(localWidgets("12 * 7.5")[0].value, 90, "arithmetic");
  assertEqual(types("2026-12-06"), "", "ISO date is not arithmetic");
  assertEqual(types("24/7"), "", "24/7 is not arithmetic");
  assertEqual(types("030-1234567"), "", "phone number is not arithmetic");
  assertEqual(types("Handschuh"), "", "plain word");
});

test("sizes and cooking", () => {
  assertEqual(JSON.stringify(convertSize("shoe-men", "US", 10)), '[["EU",43],["UK",9]]', "men's US 10");
  assertEqual(JSON.stringify(convertSize("shoe-women", "EU", 39)), '[["UK",5.5],["US",7.5]]', "women's EU 39");
  assertEqual(JSON.stringify(convertSize("dress", "US", 8)), '[["EU",38],["UK",10]]', "dress US 8");
  assertEqual(Math.round(convertCook(2, "cup", "flour")[0][0]), 250, "2 cups flour = 250 g");
  assertEqual(Math.round(convertCook(1, "stick", "butter")[0][0]), 113, "stick of butter");
  assertEqual(convertCook(1, "cup", "unobtainium")[0][1], "ml", "unknown ingredient → ml only");
  assertEqual(parseFraction("1 1/2"), 1.5, "mixed fraction");
  assertEqual(parseFraction("¾"), 0.75, "unicode fraction");
  assertEqual(parseWidget("cook|1 1/2|cup|brown sugar").amount, 1.5, "cook widget");
  assertEqual(parseWidget("size|shoe-men|us|10").system, "US", "size widget");
});

test("code, media and phone widgets", () => {
  assertEqual(JSON.stringify(localWidgets("npm install --save-dev @types/node")[0]), '{"type":"package","registry":"npm","name":"@types/node"}', "npm install");
  assertEqual(localWidgets("pip install -U requests")[0].name, "requests", "pip install");
  assertEqual(localWidgets("cargo add serde")[0].registry, "crates", "cargo add");
  assertEqual(localWidgets("https://github.com/denoland/deno/issues/1")[0].repo, "denoland/deno", "GitHub URL");
  const ph = localWidgets("+49 30 1234567")[0];
  assertEqual(ph.country + "|" + ph.zone, "Germany|Europe/Berlin", "German phone");
  assertEqual(localWidgets("+380 44 123 4567")[0].country, "Ukraine", "3-digit code");
  assertEqual(parseWidget("movie|Dune: Part Two|2024").year, "2024", "movie");
  assertEqual(parseWidget("series|Severance|2022").media, "series", "series");
  assertEqual(parseWidget("book|Dune|Frank Herbert").author, "Frank Herbert", "book");
  assertEqual(parseWidget("package|pypi|requests").registry, "pypi", "package");
  assertEqual(parseWidget("package|maven|x"), null, "unknown registry");
});

// --- Summary ---

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
