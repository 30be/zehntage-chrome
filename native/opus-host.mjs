#!/usr/bin/env node
// Native messaging host for the "Ask Opus" button: runs the prompt through the
// local Claude Code CLI (subscription auth), not the API. It also keeps the
// durable copy of the usage log. Chrome spawns this once per request and
// speaks length-prefixed JSON over stdin/stdout:
//   in:  { prompt, system }  → out: { text, usage: { in, out } } | { error }
//   in:  { usage: entry }    → out: { ok: true } | { error }
// stdout is the protocol channel — never log to it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Chrome discards the host's stderr, so failures land here instead.
const LOG = path.join(os.tmpdir(), "zehntage-opus-host.log");
const log = (line) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);

// Every lookup's usage entry, one JSON object per line, appended forever. The
// copy in storage.local is capped and dies with the extension's storage (a
// reinstall, "Clear", clearing site data); this file is the one to analyze.
const USAGE_FILE = path.join(
  process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
  "zehntage",
  "usage.jsonl"
);

function appendUsage(entry) {
  fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true });
  fs.appendFileSync(USAGE_FILE, JSON.stringify(entry) + "\n");
  return { ok: true };
}

function readMessage() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (c) => {
      chunks.push(c);
      const buf = Buffer.concat(chunks);
      if (buf.length < 4) return;
      const len = buf.readUInt32LE(0);
      if (buf.length >= 4 + len) resolve(JSON.parse(buf.subarray(4, 4 + len).toString("utf8")));
    });
    process.stdin.on("end", () => reject(new Error("stdin closed before a full message")));
  });
}

function writeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]), () => process.exit(0));
}

function runClaude(prompt, system) {
  // No tools, no MCP, no settings files (hooks), no saved session; run from the
  // temp dir so no project CLAUDE.md is picked up. --bare would also strip
  // these but forbids OAuth, i.e. the subscription.
  const args = [
    "-p",
    "--model", "opus",
    "--effort", "low", // thinking can't be turned off on Opus 5.5; low is the minimum
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
    "--output-format", "json",
    "--system-prompt", system,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      let res;
      try {
        res = JSON.parse(out);
      } catch {
        return reject(new Error(`claude exited ${code}: ${(err || out).trim().slice(0, 300)}`));
      }
      if (res.is_error) return reject(new Error(res.result || "claude reported an error"));
      const u = res.usage || {};
      resolve({
        text: res.result,
        usage: {
          in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
          out: u.output_tokens,
        },
      });
    });
    child.stdin.end(prompt);
  });
}

log(`start pid ${process.pid} argv ${JSON.stringify(process.argv.slice(2))} PATH=${process.env.PATH}`);
try {
  const msg = await readMessage();
  writeMessage(msg.usage ? appendUsage(msg.usage) : await runClaude(msg.prompt, msg.system));
} catch (e) {
  log(`error: ${e.message}`);
  writeMessage({ error: e.message });
}
