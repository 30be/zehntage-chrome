import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zehntage-native-test-'));
try {
  const cli = path.join(dir, 'codex');
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(args[0], 'exec');
assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.1-sol');
assert(args.includes('service_tier="fast"'));
assert(args.includes('features.fast_mode=true'));
assert(args.includes('model_reasoning_effort="low"'));
assert(args.includes('features.shell_tool=false'));
const instructionsArg = args.find(a => a.startsWith('model_instructions_file='));
assert(fs.readFileSync(JSON.parse(instructionsArg.split('=')[1]),'utf8').includes('translation assistant'));
assert(args.includes('--ephemeral'));
assert(args.includes('--ignore-user-config'));
assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
const schema = args[args.indexOf('--output-schema') + 1];
assert.equal(JSON.parse(fs.readFileSync(schema)).type, 'object');
fs.writeFileSync(process.env.TEST_SCHEMA_PATH, schema);
assert.equal(fs.readFileSync(0, 'utf8'), 'Translate Haus');
if (process.env.TEST_FAIL) {
  console.log(JSON.stringify({type:'turn.failed', error:{message:'Login required'}}));
  process.exit(1);
}
console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'{"translation":"дом"}'}}));
console.log(JSON.stringify({type:'turn.completed', usage:{input_tokens:100, cached_input_tokens:20, output_tokens:5}}));
`, { mode: 0o755 });
  function request(fail = false) {
    const body = Buffer.from(JSON.stringify({provider:'codex', prompt:'Translate Haus', schema:{type:'object'}}));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    const run = spawnSync(process.execPath, ['native/opus-host.mjs'], {
      input: Buffer.concat([head, body]),
      env: {...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_SCHEMA_PATH: path.join(dir, 'schema-path'), ...(fail ? {TEST_FAIL:'1'} : {})},
    });
    assert.equal(run.status, 0, run.stderr.toString());
    assert(run.stdout.length >= 4, JSON.stringify({stderr:run.stderr.toString(), stdout:run.stdout.toString(), error:run.error}));
    assert.equal(run.stdout.readUInt32LE(), run.stdout.length - 4);
    assert(!fs.existsSync(fs.readFileSync(path.join(dir, 'schema-path'), 'utf8')), 'temporary schema cleaned up');
    return JSON.parse(run.stdout.subarray(4));
  }
  assert.deepEqual(request(), {text:'{"translation":"дом"}', usage:{in:100, out:5}});
  assert.deepEqual(request(true), {error:'Login required'});
  fs.writeFileSync(path.join(dir, 'claude'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).fastMode, true);
assert.equal(args[args.indexOf('--effort') + 1], 'low');
assert.equal(fs.readFileSync(0, 'utf8'), 'Translate Haus');
console.log(JSON.stringify({result:'{ "translation":"дом" }', usage:{input_tokens:50,cache_read_input_tokens:10,output_tokens:4}}));
`, {mode:0o755});
  const opusBody = Buffer.from(JSON.stringify({prompt:'Translate Haus',system:'Return JSON'}));
  const opusHead = Buffer.alloc(4);
  opusHead.writeUInt32LE(opusBody.length);
  const opusRun = spawnSync(process.execPath, ['native/opus-host.mjs'], {
    input:Buffer.concat([opusHead,opusBody]),
    env:{...process.env,PATH:`${dir}:${process.env.PATH}`},
  });
  assert.ifError(opusRun.error);
  assert.equal(opusRun.status, 0);
  assert.deepEqual(JSON.parse(opusRun.stdout.subarray(4)), {text:'{ "translation":"дом" }',usage:{in:60,out:4}});
  console.log('Native Codex and Opus fast arguments, protocol, usage, errors and cleanup passed.');
} finally {
  fs.rmSync(dir, {recursive:true, force:true});
}

// Exercise the actual background routing and content key gate with empty settings.
let provider = "codex";
let nativeRequest;
const context = vm.createContext({
  chrome: {
    storage: {local: {get: async () => ({provider})}, onChanged: {addListener() {}}},
    runtime: {sendNativeMessage: async (host, message) => {
      nativeRequest = {host, ...message};
      return {text: '{"translation":"дом"}', usage: {in:10, out:2}};
    }},
  },
});
const background = fs.readFileSync('background.js', 'utf8');
vm.runInContext(background.slice(0, background.indexOf('function buildWordPrompt')), context);
const meta = {};
assert.equal((await context.callModel('Haus', {type:'OBJECT', properties:{translation:{type:'STRING'}}}, null, meta)).translation, 'дом');
assert.equal(nativeRequest.provider, 'codex');
assert.equal(nativeRequest.schema.type, 'object');
assert.equal(nativeRequest.schema.additionalProperties, false);
assert.deepEqual(meta.usage, {in:10, out:2});
assert.equal(await context.modelLabel(), 'Sol 6.1 (Codex exec)');
provider = 'codex';
assert.equal(await context.modelLabel(), 'Sol 6.1 (Codex exec)');
provider = 'gemini';
assert.equal(await context.modelLabel(), 'Gemini');
const content = fs.readFileSync('content.js', 'utf8');
vm.runInContext(content.match(/function hasKeyForProvider\(provider, keys\) \{[\s\S]*?\n\}/)[0], context);
context.isMobile = () => false;
assert.equal(context.hasKeyForProvider('codex', {}), true);
assert.equal(context.hasKeyForProvider('claude-cli', {}), true);
assert.equal(context.hasKeyForProvider('gemini', {}), false);
context.isMobile = () => true; // phone: CLI routes need a fallback API key
assert.equal(context.hasKeyForProvider('claude-cli', {}), false);
assert.equal(context.hasKeyForProvider('claude-cli', {apiKey: 'k'}), true);
context.isMobile = () => false;
console.log('Default routing, schema conversion, labels and API-key gating passed.');

provider = undefined;
assert.equal(await context.modelLabel(), 'Opus');
let defaultCalled = false;
context.callClaude = async () => {defaultCalled = true; return {translation:'дом'};};
await context.callModel('Haus', {type:'OBJECT'});
assert(defaultCalled, 'unset provider uses Opus API');
assert.equal(context.claudeReasoningParams('claude-opus-5-5').speed, 'fast');
vm.runInContext(content.match(/function formatElapsed\(ms\) \{[\s\S]*?\n\}/)[0], context);
assert.equal(context.formatElapsed(2000), '2.00s');
assert.equal(context.formatElapsed(2501), '2.50s');
vm.runInContext(background.slice(background.indexOf('const USAGE_LOG_MAX'), background.indexOf('function usageEntry')), context);
let storedLog;
context.chrome.storage.local.get = async () => ({usageLog:[]});
context.chrome.storage.local.set = async data => {storedLog = data.usageLog;};
await context.logUsage({ms:1000,totalMs:2001});
assert.equal(storedLog[0].overBudget, true);
assert.equal(storedLog[0].latencyBudgetMs, 2000);
await context.logUsage({ms:2000,totalMs:2000});
assert.equal(storedLog[0].overBudget, false);
console.log('Opus default, fast mode and 2-second timing boundary passed.');
