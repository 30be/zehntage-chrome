// Live, uncached full-answer benchmark. Exit 1 for errors or answers over 2s.
// node benchmark.mjs <provider> [model] [samples=3]
//   provider: claude | groq | gemini | cerebras | opus-cli | codex
//   model:    haiku|sonnet|opus for claude-cli; claude-haiku-5-5, claude-opus-5-5, openai/gpt-oss-20b, ... ("-" = default)
// Keys come from ANTHROPIC_API_KEY, GROQ_API_KEY, GEMINI_API_KEY,
// CEREBRAS_API_KEY; the CLI routes use their normal saved logins.
// Writes benchmark-<provider>[-<model>].json.
import fs from 'node:fs';
import vm from 'node:vm';
import {spawn} from 'node:child_process';
import {performance} from 'node:perf_hooks';

const PROVIDERS = ['claude', 'claude-cli', 'groq', 'gemini', 'cerebras', 'opus-cli', 'codex'];
const provider = process.argv[2] || 'claude';
const model = process.argv[3] && process.argv[3] !== '-' ? process.argv[3] : null;
const samples = Number(process.argv[4] || 3);
if (!PROVIDERS.includes(provider) || !Number.isInteger(samples) || samples < 1 || samples > 20) {
  throw new Error(`Usage: node benchmark.mjs <${PROVIDERS.join('|')}> [model|-] [samples=1..20]`);
}
const env = process.env;
const needKey = {claude: 'ANTHROPIC_API_KEY', groq: 'GROQ_API_KEY', gemini: 'GEMINI_API_KEY', cerebras: 'CEREBRAS_API_KEY'}[provider];
if (needKey && !env[needKey]) throw new Error(`${needKey} is required for ${provider}`);

function nativeMessage(host, message) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['native/opus-host.mjs'], {stdio:['pipe','pipe','pipe']});
    const chunks = [];
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Benchmark timed out after 30s')); }, 30000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        const output = Buffer.concat(chunks);
        if (code !== 0 || output.length < 4) throw new Error(stderr.slice(0,300) || `Native host exited ${code}`);
        if (output.readUInt32LE() !== output.length - 4) throw new Error('Invalid native response length');
        resolve(JSON.parse(output.subarray(4).toString()));
      } catch (error) { reject(error); }
    });
    const body = Buffer.from(JSON.stringify(message));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    child.stdin.end(Buffer.concat([head, body]));
  });
}
// connectNative stand-in: one long-lived host, framed JSON over stdio.
let hostChild = null;
function connectNative() {
  const child = hostChild = spawn(process.execPath, ['native/opus-host.mjs'], {stdio:['pipe','pipe','inherit']});
  const listeners = [], gone = [];
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const len = buf.readUInt32LE(0);
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString());
      buf = buf.subarray(4 + len);
      listeners.forEach((f) => f(msg));
    }
  });
  child.on('close', () => gone.forEach((f) => f()));
  return {
    postMessage(msg) {
      const body = Buffer.from(JSON.stringify(msg)); const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
      child.stdin.write(Buffer.concat([head, body]));
    },
    onMessage: {addListener: (f) => listeners.push(f)},
    onDisconnect: {addListener: (f) => gone.push(f)},
  };
}
const storage = {
  provider,
  cliModel: provider === 'claude-cli' ? model || 'haiku' : undefined,
  claudeModel: provider === 'claude' ? model || undefined : undefined,
  groqModel: provider === 'groq' ? model || undefined : undefined,
  claudeApiKey: env.ANTHROPIC_API_KEY,
  groqApiKey: env.GROQ_API_KEY,
  apiKey: env.GEMINI_API_KEY,
  cerebrasApiKey: env.CEREBRAS_API_KEY,
};
const ctx = vm.createContext({performance, fetch, Date, TextDecoder, console, chrome: {
  storage:{local:{get:async () => storage}},
  runtime:{sendNativeMessage:nativeMessage, connectNative},
}});
ctx.chrome.storage.onChanged = {addListener(){}};
const source = fs.readFileSync('background.js','utf8');
vm.runInContext(source.slice(0,source.indexOf('// --- Usage log ---')),ctx);
// CASES='[["selection","context"],…]' replaces the built-in ones.
const cases = process.env.CASES ? JSON.parse(process.env.CASES) : [
  ['Haus', 'Das Haus steht am Ende der Straße.'],
  ['vollenden', 'Sie möchte das Werk noch in diesem Jahr vollenden.'],
  ['Handschuh', 'Er zog den Handschuh aus und öffnete die Tür.'],
  ['5 pm', 'The keynote starts at 5 pm PT on Tuesday in San Francisco.'],
];
if (provider === 'claude-cli') {
  // As in the browser: the worker warms the model at start, and lookups come
  // a moment apart, so each finds a booted process.
  await new Promise((r) => setTimeout(r, 3000));
}
let failed = false;
const rows = [];
for (let i=0; i<samples; i++) {
  const [word, context] = cases[i % cases.length];
  const single = /^\S+$/.test(word);
  const prompt = single ? ctx.buildWordPrompt(word,context,'https://example.com/article') : ctx.buildRefPrompt(word,context,'https://example.com/article');
  const schema = vm.runInContext(single ? 'WORD_SCHEMA' : 'REF_SCHEMA',ctx);
  const meta = {};
  const start = performance.now();
  let firstChunk = null;
  const onChunk = () => { firstChunk ??= Math.round(performance.now()-start); };
  try {
    const result = provider === 'opus-cli' ? await ctx.callOpusCli(prompt,schema,meta) : await ctx.callModel(prompt,schema,onChunk,meta);
    for (const key of single ? ['article','translation','notes','context','lang','widget'] : ['translation','notes','widget']) {
      if (typeof result[key] !== 'string') throw new Error(`Missing string field: ${key}`);
    }
    const ms = Math.round(performance.now()-start);
    const row = {provider,model,word,ms,firstChunkMs:firstChunk,pass:ms<=2000,reportedSpeed:meta.speed || null,usage:meta.usage,widget:result.widget,forms:result.forms};
    failed ||= !row.pass;
    rows.push(row);
    console.log(JSON.stringify(row));
    if (provider === 'claude-cli') await new Promise((r) => setTimeout(r, 1500));
  } catch (error) {
    failed = true;
    rows.push({provider,model,word,ms:Math.round(performance.now()-start),pass:false,error:error.message});
    console.log(JSON.stringify(rows.at(-1)));
    break;
  }
}
const ok = rows.filter(r => !r.error).map(r => r.ms).sort((a,b) => a-b);
const summary = ok.length ? {n: ok.length, p50: ok[Math.floor(ok.length/2)], min: ok[0], max: ok.at(-1)} : null;
console.log('summary', JSON.stringify(summary));
const report = {date:new Date().toISOString(),budgetMs:2000,measurement:'request to complete parsed answer, including native host and CLI startup; no extension cache',summary,rows};
const tag = model ? `-${model.replace(/[^\w.-]+/g,'_')}` : '';
fs.writeFileSync(`benchmark-${provider}${tag}.json`,JSON.stringify(report,null,2)+'\n');
process.exitCode = failed ? 1 : 0;
if (hostChild) hostChild.stdin.end();
