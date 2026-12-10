// Adds the AI-wiki retrieval hook (wiki-rag.mjs) to every agent whose hooks can inject context,
// without touching anything else in their settings. Safe to run again: an entry already there
// is left alone. Run by setup-this-pc.ps1 and by the 10-minute maintenance task, so a tool that
// rewrites its hook file gets the entry back.
//
//   Claude Code  ~/.claude/settings.json   SessionStart + UserPromptSubmit
//   Codex CLI    ~/.codex/hooks.json       SessionStart + UserPromptSubmit
//   Gemini CLI   ~/.gemini/settings.json   SessionStart + BeforeAgent (timeouts in ms)
//   Antigravity  ~/.gemini/config/hooks.json (app, CLI and IDE)   SessionStart + PreInvocation
//                (own format: named hooks; other tools may keep their own hooks in the same file)
// Cursor and Copilot hooks cannot add context to a prompt; those agents use the ai-wiki skill.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const RAG = path.join(HOME, '.agents', 'wiki-rag.mjs').replace(/\\/g, '/');
const cmd = (agent) => `node --no-warnings "${RAG}" hook --agent ${agent}`;
const MARK = 'wiki-rag.mjs';
function merge(file, events, entry) {
  if (!fs.existsSync(path.dirname(file))) return `${file}: agent not installed, skipped`;
  let json = {};
  if (fs.existsSync(file)) {
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return `${file}: not valid JSON, left alone`; }
  }
  json.hooks ??= {};
  let added = 0;
  for (const ev of events) {
    json.hooks[ev] ??= [];
    if (JSON.stringify(json.hooks[ev]).includes(MARK)) continue;
    json.hooks[ev].push({ hooks: [entry] });
    added++;
  }
  if (!added) return `${file}: already set`;
  save(file, json);
  return `${file}: added ${added} hook(s)`;
}

function save(file, json) {
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-wiki-rag');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// Antigravity's hooks.json: { "<hook name>": { "<Event>": [handler, ...] } }. Ours is "ai-wiki".
function mergeAntigravity(file) {
  if (!fs.existsSync(path.dirname(file))) return `${file}: Antigravity not installed, skipped`;
  let json = {};
  if (fs.existsSync(file)) {
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return `${file}: not valid JSON, left alone`; }
  }
  if (JSON.stringify(json).includes(MARK)) return `${file}: already set`;
  const handler = { type: 'command', command: cmd('antigravity'), timeout: 10 };
  json['ai-wiki'] = { SessionStart: [handler], PreInvocation: [handler] };
  save(file, json);
  return `${file}: Antigravity hook ai-wiki added`;
}

// ---------- MCP server "ai-wiki" (wiki_search / wiki_project / wiki_read) for every agent ----------
import { spawnSync } from 'node:child_process';
const MCP = path.join(HOME, '.agents', 'wiki-mcp.mjs').replace(/\\/g, '/');
const MCP_ARGS = ['--no-warnings', MCP];
function stripJsonc(t) { return t.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,(\s*[}\]])/g, '$1'); }
function mergeMcp(file, place, jsonc = false) {
  if (!fs.existsSync(path.dirname(file))) return `${file}: agent not installed, skipped`;
  let json = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    try { json = raw.trim() ? JSON.parse(jsonc ? stripJsonc(raw) : raw) : {}; } catch { return `${file}: could not parse, left alone`; }
    if (jsonc && /^\s*\/\/|\/\*/m.test(raw)) return `${file}: has comments, add ai-wiki by hand (see wiki-mcp.mjs)`;   // a URL's "//" is not a comment
  }
  if (!place(json)) return `${file}: ai-wiki already set`;
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-wiki-rag');
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
  return `${file}: ai-wiki MCP added`;
}
const sh = (cmd) => spawnSync(cmd, { shell: true, encoding: 'utf8', timeout: 60_000 });
const mcpResults = [
  mergeMcp(path.join(HOME, '.cursor', 'mcp.json'), (j) => { j.mcpServers ??= {}; if (j.mcpServers['ai-wiki']) return false; j.mcpServers['ai-wiki'] = { command: 'node', args: MCP_ARGS }; return true; }),
  mergeMcp(path.join(HOME, '.copilot', 'mcp-config.json'), (j) => { j.mcpServers ??= {}; if (j.mcpServers['ai-wiki']) return false; j.mcpServers['ai-wiki'] = { type: 'local', command: 'node', args: MCP_ARGS, tools: ['*'] }; return true; }),
  mergeMcp(path.join(HOME, '.config', 'opencode', 'opencode.jsonc'), (j) => { j.mcp ??= {}; if (j.mcp['ai-wiki']) return false; j.mcp['ai-wiki'] = { type: 'local', command: ['node', ...MCP_ARGS], enabled: true }; return true; }, true),
  mergeMcp(path.join(HOME, '.gemini', 'settings.json'), (j) => { j.mcpServers ??= {}; if (j.mcpServers['ai-wiki']) return false; j.mcpServers['ai-wiki'] = { command: 'node', args: MCP_ARGS, timeout: 30000 }; return true; }),
  (() => {
    if (sh('codex --version').status !== 0) return 'codex: not installed, skipped';
    if (sh('codex mcp get ai-wiki').status === 0) return 'codex: ai-wiki already set';
    const r = sh(`codex mcp add ai-wiki -- node --no-warnings "${MCP}"`);
    return r.status === 0 ? 'codex: ai-wiki MCP added' : `codex: add failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
  })(),
  (() => {
    if (sh('claude --version').status !== 0) return 'claude: not installed, skipped';
    if (sh('claude mcp get ai-wiki').status === 0) return 'claude: ai-wiki already set';
    const r = sh(`claude mcp add -s user ai-wiki -- node --no-warnings "${MCP}"`);
    return r.status === 0 ? 'claude: ai-wiki MCP added' : `claude: add failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
  })(),
];

const results = [
  ...mcpResults,
  merge(path.join(HOME, '.claude', 'settings.json'), ['SessionStart', 'UserPromptSubmit'], { type: 'command', command: cmd('claude'), timeout: 10 }),
  merge(path.join(HOME, '.codex', 'hooks.json'), ['SessionStart', 'UserPromptSubmit'], { type: 'command', command: cmd('codex'), timeout: 10 }),
  merge(path.join(HOME, '.gemini', 'settings.json'), ['SessionStart', 'BeforeAgent'], { type: 'command', command: cmd('gemini'), timeout: 10000 }),
  mergeAntigravity(path.join(HOME, '.gemini', 'config', 'hooks.json')),
];
for (const r of results) console.log(r);

// AI apps that are not coding-agent CLIs (Claude app, VS Code Copilot chat, Antigravity): ai-wiki
// MCP (wiki, shared skills, saving chats), VS Code agent skills and instructions.
const { ensureApps } = await import('./lib/app-links.mjs');
for (const r of ensureApps()) console.log(r);
