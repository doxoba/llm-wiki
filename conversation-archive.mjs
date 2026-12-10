// Raw layer of the AI wiki: archives every coding agent's conversations and work.
// Each PC writes only under raw/<PC name>/, so several PCs can share one synced wiki.
//
//   <WIKI>/raw/<PC>/conversations/<Agent>/<YYYY-MM>/<YYYY-MM-DD_HHmm>_<title>_<id>.md   one file per conversation
//   <WIKI>/raw/<PC>/worklog/<YYYY-MM-DD>.md     files changed / commands run, per project, per day
//   <WIKI>/raw/<PC>/목록.md                     every conversation, newest first
//   ~/.agents/state/                             per-PC bookkeeping (never synced)
//
// Sources: Claude Code, Codex (rollout files and the app's thread database), OpenCode, GitHub Copilot CLI, Gemini CLI (saved chats).
// Incremental: only sessions whose source changed are re-rendered. Archived files are
// never deleted when the agent itself cleans up its history (Claude deletes after 30 days).
// Common secret formats (API keys, tokens, private keys, password=...) are masked on write.
//
// Usage: node --no-warnings conversation-archive.mjs [--full]
//   AI_WIKI_DIR overrides the wiki folder, AI_WIKI_STATE_DIR the state folder.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { redact } from './lib/redact.mjs';

const HOME = os.homedir();
const HOST = (process.env.AI_WIKI_HOST || os.hostname()).replace(/[\\/:*?"<>|]/g, '_');
const WIKI = process.env.AI_WIKI_DIR || path.join(HOME, '.agents', 'wiki');   // also linked at Desktop/AI 위키
const OUT = path.join(WIKI, 'raw', HOST);
const CONV = 'conversations';
const STATE_DIR = process.env.AI_WIKI_STATE_DIR || path.join(HOME, '.agents', 'state');
const STATE_FILE = path.join(STATE_DIR, 'archive-state.json');
const PENDING_FILE = path.join(STATE_DIR, 'wiki-pending.json');
const LOCK_FILE = path.join(STATE_DIR, 'archive.lock');
const LOG_FILE = path.join(HOME, '.agents', 'logs', 'conversation-archive.log');
const FULL = process.argv.includes('--full');

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const ls = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function readJsonl(f) {
  const out = [];
  for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* partial line while the agent is writing */ }
  }
  return out;
}
function* walk(dir, test) {
  for (const n of ls(dir)) {
    const p = path.join(dir, n);
    if (isDir(p)) yield* walk(p, test);
    else if (test(n)) yield p;
  }
}
const toDate = (ts) => { const d = typeof ts === 'number' ? new Date(ts) : new Date(String(ts)); return isNaN(d) ? null : d; };
const fmt = (ts) => { const d = toDate(ts); return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : ''; };
const oneLine = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const safeName = (s) => oneLine(s, 200).replace(/[\\/:*?"<>|\x00-\x1f#%]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50).replace(/[. ]+$/, '') || '제목없음';
const sigOf = (p) => { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}`; };

function newSession(agent, folder, id) {
  return { agent, folder, id, title: '', cwd: '', start: null, end: null, resume: '', turns: [], files: new Set(), commands: [], toolCalls: 0 };
}
function add(s, role, ts, text) {
  if (!text) return;
  const d = toDate(ts);
  if (d) { if (!s.start || d < s.start) s.start = d; if (!s.end || d > s.end) s.end = d; }
  const last = s.turns[s.turns.length - 1];
  if (last && last.role === role) {
    const prev = last.parts[last.parts.length - 1];
    if (text.startsWith('- 🔧') && prev?.startsWith('- 🔧')) last.parts[last.parts.length - 1] = prev + '\n' + text;
    else last.parts.push(text);
  } else s.turns.push({ role, ts: d || ts, parts: [text] });
}
function toolLine(name, input) {
  let detail = '';
  if (input && typeof input === 'object') {
    for (const k of ['description', 'command', 'cmd', 'file_path', 'filePath', 'path', 'pattern', 'query', 'url', 'skill', 'prompt']) {
      if (input[k]) { detail = Array.isArray(input[k]) ? input[k].join(' ') : input[k]; break; }
    }
  } else if (typeof input === 'string') detail = input;
  detail = oneLine(detail, 120).replace(/`/g, "'");
  return `- 🔧 \`${name}\`${detail ? ' — ' + detail : ''}`;
}

// Work record: which files a session changed and which commands it ran.
const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|edit|write|multiedit|patch|str_replace_based_edit_tool|create_file)$/;
const SHELL_TOOLS = /^(Bash|PowerShell|bash|shell|shell_command|exec_command|exec|local_shell_call|run_command|powershell)$/;
function tool(s, ts, name, input) {
  add(s, 'assistant', ts, toolLine(name, input));
  s.toolCalls++;
  const obj = input && typeof input === 'object' ? input : {};
  const f = obj.file_path || obj.filePath || obj.notebook_path || obj.path;
  if (f && EDIT_TOOLS.test(name)) s.files.add(String(f));
  if (SHELL_TOOLS.test(name)) {
    const c = obj.description || (Array.isArray(obj.command) ? obj.command.join(' ') : obj.command || obj.cmd || '');
    if (c) s.commands.push(oneLine(c, 100));
  }
  const patch = typeof input === 'string' ? input : obj.patch || obj.input;
  if (/apply_patch/.test(name) && typeof patch === 'string') {
    for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
      const p = m[1].trim();
      s.files.add(path.isAbsolute(p) || !s.cwd ? p : path.join(s.cwd, p));
    }
  }
}

// ---------- Claude Code ----------
function cleanClaudeUser(t) {
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
       .replace(/<local-command-(stdout|stderr|caveat)>[\s\S]*?<\/local-command-\1>/g, '');
  const cmd = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return `\`${cmd[1].trim()}${args && args[1].trim() ? ' ' + args[1].trim() : ''}\``;
  }
  return t.trim();
}
function* claudeSources() {
  const root = path.join(HOME, '.claude', 'projects');
  for (const d of ls(root)) {
    const dir = path.join(root, d);
    if (!isDir(dir)) continue;
    for (const f of ls(dir)) {
      if (!f.endsWith('.jsonl')) continue;            // top-level sessions only; subagents live in subfolders
      const p = path.join(dir, f);
      yield { key: 'claude:' + p, sig: sigOf(p), load: () => parseClaude(p) };
    }
  }
}
function parseClaude(p) {
  const s = newSession('Claude Code', 'Claude', path.basename(p, '.jsonl'));
  let custom = '', ai = '';
  for (const o of readJsonl(p)) {
    if (o.type === 'custom-title' && o.customTitle) custom = o.customTitle;
    if (o.type === 'ai-title' && o.aiTitle) ai = o.aiTitle;
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta) continue;
    // Sessions *started* by `claude -p` / the SDK are automation, not conversations: entrypoint
    // sdk-*, or a `claude -p` launched from inside the desktop app, which inherits its
    // "claude-desktop" entrypoint but marks the turn as sdk-made (the app's own chats are "human").
    // Orca and VS Code chats also say turnOrigin "sdk" for real conversations, so only those two.
    // A normal session later resumed with `claude -p --resume` stays a conversation.
    if (!s.turns.length && (/^sdk/.test(o.entrypoint || '') || (o.entrypoint === 'claude-desktop' && o.turnOrigin === 'sdk'))) {
      s.automated = true;
      return s;
    }
    if (o.cwd && !s.cwd) s.cwd = o.cwd;
    const c = o.message?.content;
    const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
    if (o.type === 'user') {
      const texts = [];
      for (const b of blocks) {
        if (b.type === 'text') { const t = cleanClaudeUser(b.text || ''); if (t) texts.push(t); }
        else if (b.type === 'image') texts.push('_[이미지]_');
      }
      if (texts.length) add(s, 'user', o.timestamp, texts.join('\n\n'));
    } else {
      for (const b of blocks) {
        if (b.type === 'text' && b.text?.trim()) add(s, 'assistant', o.timestamp, b.text.trim());
        else if (b.type === 'tool_use') tool(s, o.timestamp, b.name, b.input);
      }
    }
  }
  s.title = custom || ai;
  s.resume = `claude --resume ${s.id}`;
  return s;
}

// ---------- Codex ----------
const codexNames = new Map();
for (const o of fs.existsSync(path.join(HOME, '.codex', 'session_index.jsonl')) ? readJsonl(path.join(HOME, '.codex', 'session_index.jsonl')) : []) {
  if (o.id && o.thread_name) codexNames.set(o.id, o.thread_name);
}
function* codexSources() {
  for (const sub of ['sessions', 'archived_sessions']) {
    for (const p of walk(path.join(HOME, '.codex', sub), (n) => n.endsWith('.jsonl'))) {
      yield { key: 'codex:' + path.basename(p), sig: sigOf(p), load: () => parseCodex(p) };
    }
  }
}
function parseCodex(p) {
  const s = newSession('Codex', 'Codex', path.basename(p, '.jsonl'));
  for (const o of readJsonl(p)) {
    const pl = o.payload || {};
    if (o.type === 'session_meta') {
      s.id = pl.id || s.id; s.cwd = pl.cwd || s.cwd;
      if (pl.source === 'exec') { s.automated = true; return s; }   // `codex exec`: a one-shot run, not a conversation
      continue;
    }
    if (o.type !== 'response_item') continue;
    if (pl.type === 'message' && (pl.role === 'user' || pl.role === 'assistant')) {
      const text = (pl.content || []).map((c) => c.text || '').join('\n').trim();
      if (!text) continue;
      if (pl.role === 'user' && (/^</.test(text) || /^# AGENTS\.md instructions/.test(text))) continue;  // injected context
      add(s, pl.role, o.timestamp, text);
    } else if (/call$/.test(pl.type || '')) {
      let input = pl.arguments ?? pl.input ?? pl.action;
      if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* keep string */ } }
      tool(s, o.timestamp, pl.name || pl.type, input);
    }
  }
  s.title = codexNames.get(s.id) || '';
  s.resume = `codex resume ${s.id}`;
  return s;
}

// ---------- SQLite-backed agents (OpenCode, Copilot) ----------
let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* old Node: skip these agents */ }
function openDb(f) {
  if (!DatabaseSync || !fs.existsSync(f)) return null;
  try { return new DatabaseSync(f, { readOnly: true }); } catch { return null; }
}

// ---------- Codex app database (threads whose rollout .jsonl is gone) ----------
// The Codex desktop app (also the ChatGPT app) keeps every thread in ~/.codex/state_5.sqlite (thread
// list) and ~/.codex/thread_history_1.sqlite (items) and prunes old rollout files. A thread whose
// rollout file still exists is read by codexSources; the rest are read here under the same key, so a
// conversation archived earlier from its .jsonl keeps its file. `codex exec` runs and subagent
// threads (guardian reviews) are not conversations.
const codexShell = (c) => String(c || '').replace(/^"?[^"\s]*?(?:pwsh|powershell)(?:\.exe)?"?\s+-(?:NoProfile\s+-)?Command\s+/i, '');
function* codexDbSources() {
  const st = openDb(path.join(HOME, '.codex', 'state_5.sqlite'));
  const hi = openDb(path.join(HOME, '.codex', 'thread_history_1.sqlite'));
  if (!st || !hi) return;
  const counts = new Map(hi.prepare('select thread_id, count(*) n, max(rollout_ordinal) o from thread_items group by thread_id').all()
    .map((r) => [r.thread_id, `${r.n}:${r.o}`]));
  for (const r of st.prepare("select id, rollout_path, cwd, coalesce(nullif(name, ''), title) title, updated_at_ms from threads where source = 'vscode'").all()) {
    if (!counts.has(r.id)) continue;
    if (r.rollout_path && fs.existsSync(r.rollout_path)) continue;   // read from the file instead
    const key = 'codex:' + (r.rollout_path ? path.basename(r.rollout_path) : r.id);
    yield { key, sig: `db:${r.updated_at_ms}:${counts.get(r.id)}`, load: () => parseCodexDb(hi, r) };
  }
}
function parseCodexDb(hi, r) {
  const s = newSession('Codex', 'Codex', r.id);
  s.cwd = String(r.cwd || '').replace(/^\\\\\?\\/, ''); s.resume = `codex resume ${r.id}`;
  s.title = codexNames.get(r.id) || r.title || '';
  for (const it of hi.prepare('select item_type, item_json, created_at_ms, started_at_ms from thread_items where thread_id = ? order by rollout_ordinal').all(r.id)) {
    let j; try { j = JSON.parse(it.item_json); } catch { continue; }
    const ts = it.created_at_ms || it.started_at_ms;
    switch (it.item_type) {
      case 'userMessage': {
        const texts = [];
        for (const c of j.content || []) {
          if (c.type === 'text') { const t = (c.text || '').trim(); if (t && !/^</.test(t) && !/^# AGENTS\.md instructions/.test(t)) texts.push(t); }
          else if (/image/i.test(c.type || '')) texts.push('_[이미지]_');
        }
        if (texts.some((t) => t !== '_[이미지]_')) add(s, 'user', ts, texts.join('\n\n'));
        break;
      }
      case 'agentMessage': if (j.text?.trim()) add(s, 'assistant', ts, j.text.trim()); break;
      case 'commandExecution': tool(s, ts, 'shell', { command: codexShell(j.command) }); break;
      case 'mcpToolCall': tool(s, ts, [j.server, j.tool].filter(Boolean).join('.'), j.arguments); break;
      case 'webSearch': tool(s, ts, 'web_search', { query: j.query || j.action?.query }); break;
      case 'fileChange': for (const c of j.changes || []) tool(s, ts, 'edit', { path: c.path }); break;
      case 'imageView': tool(s, ts, 'view_image', { path: j.path }); break;
      case 'imageGeneration': tool(s, ts, 'image_generation', { prompt: j.revisedPrompt }); break;
      default: break;   // reasoning, contextCompaction, sleep
    }
  }
  return s;
}

function* opencodeSources() {
  const db = openDb(path.join(HOME, '.local', 'share', 'opencode', 'opencode.db'));
  if (!db) return;
  for (const r of db.prepare('select id, directory, title, time_created, time_updated from session where parent_id is null').all()) {
    yield { key: 'opencode:' + r.id, sig: String(r.time_updated), load: () => parseOpencode(db, r) };
  }
}
function parseOpencode(db, r) {
  const s = newSession('OpenCode', 'OpenCode', r.id);
  s.cwd = r.directory; s.title = r.title || ''; s.resume = `opencode -s ${r.id}`;
  const parts = db.prepare('select message_id, data from part where session_id = ? order by time_created, id').all(r.id);
  for (const m of db.prepare('select id, time_created, data from message where session_id = ? order by time_created, id').all(r.id)) {
    const role = JSON.parse(m.data).role === 'user' ? 'user' : 'assistant';
    for (const pr of parts.filter((x) => x.message_id === m.id)) {
      const d = JSON.parse(pr.data);
      if (d.type === 'text' && !d.synthetic && d.text?.trim()) add(s, role, m.time_created, d.text.trim());
      else if (d.type === 'tool') tool(s, m.time_created, d.tool, d.state?.input);
    }
  }
  return s;
}

function* copilotSources() {
  const db = openDb(path.join(HOME, '.copilot', 'session-store.db'));
  if (!db) return;
  for (const r of db.prepare('select id, cwd, summary, created_at, updated_at from sessions').all()) {
    yield { key: 'copilot:' + r.id, sig: String(r.updated_at), load: () => parseCopilot(db, r) };
  }
}
function parseCopilot(db, r) {
  const s = newSession('GitHub Copilot', 'Copilot', r.id);
  s.cwd = r.cwd || ''; s.title = r.summary || ''; s.resume = `copilot --resume ${r.id}`;
  for (const t of db.prepare('select user_message, assistant_response, timestamp from turns where session_id = ? order by turn_index').all(r.id)) {
    add(s, 'user', t.timestamp, (t.user_message || '').trim());
    add(s, 'assistant', t.timestamp, (t.assistant_response || '').trim());
  }
  try {
    for (const f of db.prepare('select file_path, tool_name from session_files where session_id = ?').all(r.id)) {
      if (/edit|create|write/i.test(f.tool_name || '')) s.files.add(f.file_path);
    }
  } catch { /* older schema */ }
  return s;
}

// ---------- Cursor (desktop app chats, globalStorage/state.vscdb) ----------
// composerData:<id> holds the conversation header list; bubbleId:<id>:<bubble> holds each message
// (type 1 = user, 2 = assistant). Subagent composers and empty drafts are skipped. Cursor chats
// cannot be resumed from a CLI here, so there is no resume command (Orca can still open them).
function* cursorSources() {
  const db = openDb(process.env.CURSOR_STATE_DB || path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
  if (!db) return;
  const subagents = new Set();
  try { for (const r of db.prepare('select composerId from composerHeaders where isSubagent = 1').all()) subagents.add(r.composerId); } catch { /* older schema */ }
  for (const r of db.prepare("select key, length(value) len from cursorDiskKV where key like 'composerData:%'").all()) {
    const id = r.key.slice('composerData:'.length);
    if (subagents.has(id)) continue;
    yield { key: 'cursor:' + id, sig: String(r.len), load: () => parseCursor(db, id) };
  }
}
function parseCursor(db, id) {
  const s = newSession('Cursor', 'Cursor', id);
  let j = {};
  try { j = JSON.parse(db.prepare('select value from cursorDiskKV where key = ?').get('composerData:' + id)?.value || '{}'); } catch { return s; }
  s.title = j.name || '';
  s.cwd = j.workspaceIdentifier?.uri?.fsPath || '';
  const getBubble = db.prepare('select value from cursorDiskKV where key = ?');
  for (const h of j.fullConversationHeadersOnly || []) {
    let b;
    try { b = JSON.parse(getBubble.get(`bubbleId:${id}:${h.bubbleId}`)?.value || 'null'); } catch { b = null; }
    if (!b) continue;
    const ts = b.createdAt || j.createdAt;
    const role = b.type === 1 ? 'user' : 'assistant';
    if (b.text?.trim()) add(s, role, ts, b.text.trim());
    const t = b.toolFormerData;
    if (t?.name) {
      let input = t.rawArgs ?? t.params;
      if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* keep string */ } }
      tool(s, ts, t.name, input);
    }
  }
  if (!s.start && j.createdAt) add(s, 'user', j.createdAt, '');
  return s;
}

// ---------- Gemini CLI ----------
// Every session is saved on its own: ~/.gemini/tmp/<project>/chats/session-*.jsonl (a header line,
// then one line per message; type user | gemini | info | error; "$set" lines update the header).
// Older versions wrote one .json per saved chat. The project's folder is in ../.project_root.
function* geminiSources() {
  for (const p of walk(path.join(HOME, '.gemini', 'tmp'), (n) => n.endsWith('.json') || n.endsWith('.jsonl'))) {
    if (!/[\\/]chats[\\/]/.test(p)) continue;
    yield { key: 'gemini:' + p, sig: sigOf(p), load: () => parseGemini(p) };
  }
}
const geminiText = (c) => (Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('\n') : String(c ?? ''))
  .replace(/<session_context>[\s\S]*?<\/session_context>/g, '').trim();
function parseGemini(p) {
  const jsonl = p.endsWith('.jsonl');
  const lines = jsonl ? readJsonl(p) : [];
  const j = jsonl ? lines.find((o) => o.sessionId) || {} : readJson(p) || {};
  const s = newSession('Gemini', 'Gemini', j.sessionId || path.basename(p).replace(/\.jsonl?$/, ''));
  try { s.cwd = fs.readFileSync(path.join(path.dirname(path.dirname(p)), '.project_root'), 'utf8').trim(); } catch { /* unknown folder */ }
  s.resume = s.cwd ? 'gemini --resume latest' : '';
  const messages = jsonl ? lines.filter((o) => o.type) : Array.isArray(j.messages) ? j.messages : Array.isArray(j) ? j : [];
  for (const m of messages) {
    if (m.type === 'info' || m.type === 'error' || m.type === 'warning') continue;
    const role = m.type === 'user' || m.role === 'user' ? 'user' : 'assistant';
    for (const t of m.toolCalls || []) tool(s, m.timestamp, t.name || t.displayName || 'tool', t.args);
    add(s, role, m.timestamp || j.startTime, geminiText(m.content ?? m.parts));
  }
  return s;
}

// ---------- VS Code: GitHub Copilot chat ----------
// %APPDATA%\Code\User\workspaceStorage\<ws>\chatSessions\<id>.jsonl is a log of changes to one
// chat: kind 0 = the whole state, kind 1 = set the value at path k, kind 2 = append to the array
// at path k (from index i when given). Replaying it gives { requests: [{ message, response, ... }] }.
// Older sessions are one .json with the state itself. The workspace's folder is in workspace.json.
function* vscodeSources() {
  const appdata = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
  for (const product of ['Code', 'Code - Insiders']) {
    const user = path.join(appdata, product, 'User');
    const dirs = [path.join(user, 'globalStorage', 'emptyWindowChatSessions'),
      ...ls(path.join(user, 'workspaceStorage')).map((w) => path.join(user, 'workspaceStorage', w, 'chatSessions'))];
    for (const dir of dirs) {
      for (const f of ls(dir)) {
        if (!/\.jsonl?$/.test(f)) continue;
        const p = path.join(dir, f);
        yield { key: 'vscode:' + p, sig: sigOf(p), load: () => parseVscode(p) };
      }
    }
  }
}
function setAt(root, keys, value, append, index) {
  if (!keys?.length) return value;
  let o = root;
  for (const k of keys.slice(0, -1)) { if (o[k] == null) o[k] = typeof k === 'number' ? [] : {}; o = o[k]; }
  const last = keys[keys.length - 1];
  if (!append) o[last] = value;
  else {
    const arr = Array.isArray(o[last]) ? o[last] : (o[last] = []);
    if (typeof index === 'number') arr.length = Math.min(arr.length, index);   // items from i on are replaced
    arr.push(...(Array.isArray(value) ? value : [value]));
  }
  return root;
}
function vscodeState(p) {
  if (p.endsWith('.json')) return readJson(p);
  let st = null;
  for (const op of readJsonl(p)) {
    if (op.kind === 0) st = op.v;
    else if (st && op.kind === 1) st = setAt(st, op.k, op.v, false);
    else if (st && op.kind === 2) st = setAt(st, op.k, op.v, true, op.i);
  }
  return st;
}
function vscodeFolder(p) {
  const ws = readJson(path.join(path.dirname(path.dirname(p)), 'workspace.json'));
  const uri = ws?.folder || ws?.workspace || '';
  if (!uri.startsWith('file:')) return '';
  try { return decodeURIComponent(uri.replace(/^file:\/\/\//, '').replace(/^file:\/\//, '')).replace(/\//g, '\\').replace(/^([a-z]):/, (m, d) => d.toUpperCase() + ':'); } catch { return ''; }
}
function parseVscode(p) {
  const st = vscodeState(p) || {};
  const s = newSession('VS Code Copilot', 'VSCode-Copilot', st.sessionId || path.basename(p).replace(/\.jsonl?$/, ''));
  s.cwd = vscodeFolder(p);
  s.title = st.customTitle || '';
  for (const r of st.requests || []) {
    const ts = r.timestamp || st.creationDate;
    const msg = typeof r.message === 'string' ? r.message : r.message?.text || (r.message?.parts || []).map((x) => x.text || '').join('');
    add(s, 'user', ts, String(msg || '').trim());
    const text = [];
    for (const part of r.response || []) {
      if (!part || part.kind === 'thinking' || part.kind === 'prepareToolInvocation') continue;
      if (part.kind === 'toolInvocationSerialized' || part.kind === 'toolInvocation') {
        const label = part.invocationMessage?.value ?? part.invocationMessage ?? part.toolId ?? 'tool';
        tool(s, ts, String(part.toolId || 'tool').replace(/^copilot_/, ''), oneLine(typeof label === 'string' ? label : JSON.stringify(label), 120));
        continue;
      }
      if (part.kind === 'textEditGroup' && part.uri) { const f = part.uri.fsPath || part.uri.path || ''; if (f) s.files.add(f); continue; }
      const v = typeof part.value === 'string' ? part.value : part.value?.value ?? part.content?.value;
      if (typeof v === 'string' && (!part.kind || part.kind === 'markdownContent' || part.kind === 'markdownVuln')) text.push(v);
    }
    add(s, 'assistant', ts, text.join('').trim());
  }
  return s;
}

// ---------- Antigravity ----------
// Its conversations are protobuf, but its search index (conversation_summaries.db, SQLite) keeps
// every conversation's user and agent text: conversations_fts rows per chunk with user_body /
// agent_body and JSON [[step, byteOffset], ...] marking where each step's text starts. Chunk -1
// holds the title; conversation_summaries has the folder and times.
function* antigravitySources() {
  // The app, its IDE and its CLI (agy) each keep their own data folder, and one conversation can be
  // in more than one of them with slightly different times. Read each conversation once, from the
  // copy with the most steps (then the latest change); otherwise the copies take turns being "newer"
  // and the same chat is rewritten, pushed and re-queued on every run.
  const best = new Map();
  for (const dir of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    const db = openDb(path.join(HOME, '.gemini', dir, 'conversation_summaries.db'));
    if (!db) continue;
    let rows = [];
    try { rows = db.prepare('select conversation_id id, cast(last_modified_time as text) t, step_count n from conversation_summaries').all(); } catch { continue; }
    for (const r of rows) {
      const b = best.get(r.id);
      if (!b || r.n > b.r.n || (r.n === b.r.n && String(r.t) > String(b.r.t))) best.set(r.id, { db, r });
    }
  }
  for (const { db, r } of best.values()) yield { key: 'antigravity:' + r.id, sig: `${r.t}:${r.n}`, load: () => parseAntigravity(db, r.id) };
}
function splitSteps(body, offsetsJson) {
  let marks = [];
  try { marks = JSON.parse(offsetsJson || '[]'); } catch { return []; }
  const buf = Buffer.from(String(body || ''), 'utf8');
  return marks.map(([step, at], i) => ({ step: Number(step), text: buf.subarray(Number(at), i + 1 < marks.length ? Number(marks[i + 1][1]) : buf.length).toString('utf8').trim() }));
}
function parseAntigravity(db, id) {
  const s = newSession('Antigravity', 'Antigravity', id);
  const sum = db.prepare('select title, preview, workspace_uris w, cast(last_modified_time as text) t, cast(last_user_input_time as text) u from conversation_summaries where conversation_id = ?').get(id) || {};
  try { const w = JSON.parse(sum.w || '[]')[0] || ''; s.cwd = w ? decodeURIComponent(w.replace(/^file:\/\/\//, '')).replace(/\//g, '\\') : ''; } catch { /* no folder */ }
  const chunks = db.prepare('select cast(chunk_index as integer) c, title, cast(user_step_byte_offsets as text) uo, cast(agent_step_byte_offsets as text) ao, user_body, agent_body from conversations_fts where conversation_id = ? order by cast(chunk_index as integer)').all(id);
  s.title = chunks.find((c) => c.c === -1)?.title || sum.title || sum.preview || '';
  const when = toDate(String(sum.t || '').replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/\+00:00$/, 'Z')) || null;
  const steps = [];
  for (const c of chunks.filter((x) => x.c >= 0)) {
    for (const u of splitSteps(c.user_body, c.uo)) steps.push({ ...u, role: 'user' });
    for (const a of splitSteps(c.agent_body, c.ao)) steps.push({ ...a, role: 'assistant' });
  }
  steps.sort((a, b) => a.step - b.step || (a.role === 'user' ? -1 : 1));
  for (const st of steps) add(s, st.role, when, st.text);
  // Not in the search index yet (Antigravity indexes some conversations only): keep at least the
  // first request it shows as the preview, so the chat is still listed and can be found.
  if (!steps.length && sum.preview) add(s, 'user', when, `${sum.preview}\n\n_(Antigravity가 본문을 아직 색인하지 않아 첫 요청만 기록됨)_`);
  return s;
}

// ---------- web chats from data exports (claude.ai, ChatGPT) ----------
// Their chats live on the provider's servers, not on this PC. import-chat-export.mjs unpacks the
// export ZIP the user downloads (Settings → Export data) into ~/.agents/state/imports/<name>/
// conversations.json; each conversation in it becomes one archived chat, updated when a later
// export has more messages.
const IMPORTS = path.join(STATE_DIR, 'imports');
function* exportSources() {
  for (const d of ls(IMPORTS)) {
    const p = path.join(IMPORTS, d, 'conversations.json');
    const list = fs.existsSync(p) ? readJson(p) : null;
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      if (c.chat_messages) {
        const id = c.uuid;
        yield { key: 'claude-web:' + id, sig: `${c.updated_at}:${c.chat_messages.length}`, load: () => parseClaudeWeb(c) };
      } else if (c.mapping) {
        const id = c.conversation_id || c.id;
        yield { key: 'chatgpt:' + id, sig: `${c.update_time}:${Object.keys(c.mapping).length}`, load: () => parseChatgpt(c) };
      }
    }
  }
}
function parseClaudeWeb(c) {
  const s = newSession('Claude (웹·앱 채팅)', 'Claude-Chat', c.uuid);
  s.title = c.name || '';
  for (const m of c.chat_messages || []) {
    const text = (Array.isArray(m.content) && m.content.length
      ? m.content.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_use' ? `- 🔧 \`${b.name}\`` : '')).filter(Boolean).join('\n\n')
      : m.text) || ''
    add(s, m.sender === 'human' ? 'user' : 'assistant', m.created_at, String(text).trim());
  }
  return s;
}
function parseChatgpt(c) {
  const s = newSession('ChatGPT', 'ChatGPT', c.conversation_id || c.id);
  s.title = c.title || '';
  // The visible thread: from current_node back to the root through parent links.
  const chain = [];
  for (let id = c.current_node; id && c.mapping[id]; id = c.mapping[id].parent) chain.unshift(c.mapping[id]);
  for (const n of chain) {
    const m = n.message;
    const role = m?.author?.role;
    if (!m || (role !== 'user' && role !== 'assistant') || m.metadata?.is_visually_hidden_from_conversation) continue;
    const parts = (m.content?.parts || []).filter((x) => typeof x === 'string').join('\n').trim();
    add(s, role, m.create_time ? m.create_time * 1000 : c.create_time * 1000, parts);
  }
  return s;
}

// ---------- chats an app saved itself through the ai-wiki MCP tool ----------
// Apps whose chats this PC cannot read (the Claude app's own chat, any MCP client) call
// conversation_save, which writes ~/.agents/state/saved-chats/<id>.json; saving again with the same
// id updates the same archived chat.
const SAVED = path.join(STATE_DIR, 'saved-chats');
function* savedSources() {
  for (const f of ls(SAVED)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(SAVED, f);
    yield { key: 'saved:' + f.replace(/\.json$/, ''), sig: sigOf(p), load: () => parseSaved(p) };
  }
}
function parseSaved(p) {
  const j = readJson(p) || {};
  const app = String(j.app || 'AI 앱').slice(0, 40);
  const s = newSession(app, 'Saved-' + safeName(app).replace(/\s+/g, '-'), j.id || path.basename(p, '.json'));
  s.title = j.title || '';
  s.cwd = j.cwd || '';
  for (const m of j.messages || []) add(s, m.role === 'user' ? 'user' : 'assistant', m.at || j.savedAt, String(m.text || '').trim());
  return s;
}

// ---------- render ----------
function render(s) {
  const L = [`# ${s.title}`, '', `- 에이전트: ${s.agent}`, `- 작업 폴더: ${s.cwd || '-'}`,
    `- 기간: ${fmt(s.start)} ~ ${fmt(s.end)}`, `- 세션 ID: \`${s.id}\``];
  if (s.resume) L.push(`- 이어하기: \`${s.resume}\``);
  if (s.files.size || s.commands.length) {
    L.push('', '## 🛠️ 작업 요약', '');
    if (s.files.size) L.push(`**수정·생성한 파일 (${s.files.size})**`, '', ...[...s.files].map((f) => `- \`${f}\``), '');
    if (s.commands.length) L.push(`**실행한 명령: ${s.commands.length}개**`);
  }
  L.push('', '---', '');
  for (const t of s.turns) {
    L.push(t.role === 'user' ? `## 👤 나 · ${fmt(t.ts)}` : `## 🤖 ${s.agent} · ${fmt(t.ts)}`, '', t.parts.join('\n\n'), '');
  }
  return L.join('\n');
}

function writeIndex(state) {
  const rows = Object.values(state.sessions).filter((e) => e.file).sort((a, b) => String(b.end).localeCompare(String(a.end)));
  const esc = (t) => String(t).replace(/\|/g, '\\|');
  const L = ['# AI 대화 기록', '', `자동 생성 · 마지막 갱신 ${fmt(Date.now())} · 총 ${rows.length}개 대화`, '',
    '| 마지막 대화 | 에이전트 | 제목 | 작업 폴더 |', '|---|---|---|---|'];
  for (const e of rows) L.push(`| ${fmt(e.end)} | ${e.agent} | [${esc(e.title)}](<${e.file}>) | ${esc(e.cwd || '-')} |`);
  fs.writeFileSync(path.join(OUT, '목록.md'), redact(L.join('\n')) + '\n');
}

// One page per day: every conversation whose last activity was that day, grouped by project folder.
function writeWorklog(state, days) {
  const byDay = {};
  for (const e of Object.values(state.sessions)) {
    const day = e.file && dayOf(e.end);
    if (day && days.has(day)) (byDay[day] ||= []).push(e);
  }
  fs.mkdirSync(path.join(OUT, 'worklog'), { recursive: true });
  for (const [day, list] of Object.entries(byDay)) {
    const byCwd = {};
    for (const e of list) (byCwd[e.cwd || '(폴더 미상)'] ||= []).push(e);
    const L = [`# 작업 기록 · ${day}`, '', `자동 생성. 이날 마지막으로 활동한 대화 ${list.length}개를 작업 폴더별로 모았습니다.`, ''];
    for (const [cwd, items] of Object.entries(byCwd).sort()) {
      L.push(`## 📁 ${cwd}`, '');
      for (const e of items.sort((a, b) => String(a.start).localeCompare(String(b.start)))) {
        L.push(`### ${fmt(e.start).slice(11)}–${fmt(e.end).slice(11)} · ${e.agent} · [${e.title}](<../${e.file}>)`, '');
        if (e.files?.length) L.push(`- 수정·생성한 파일 (${e.files.length}): ` + e.files.slice(0, 15).map((f) => `\`${f}\``).join(', ') + (e.files.length > 15 ? ' …' : ''));
        if (e.commands) L.push(`- 실행한 명령 ${e.commands}개` + (e.commandSample?.length ? ': ' + e.commandSample.join(' / ') : ''));
        L.push(`- 대화 ${e.turns}턴`, '');
      }
    }
    fs.writeFileSync(path.join(OUT, 'worklog', `${day}.md`), redact(L.join('\n')));
  }
}
function dayOf(iso) {
  const d = iso && toDate(iso);
  return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : null;
}

function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const old = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).slice(-300) : [];
    fs.writeFileSync(LOG_FILE, [...old, `${new Date().toISOString()} ${line}`].join('\n') + '\n');
  } catch { /* logging must never fail the run */ }
}

// ---------- main ----------
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });
// Lock holds the owner's pid. A lock whose process is gone (killed mid-run) is taken over at once;
// a live one makes this run skip, or with --full wait for it (up to a minute).
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
for (let waited = 0; ; waited += 500) {
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
    break;
  } catch {
    const owner = Number(fs.readFileSync(LOCK_FILE, { encoding: 'utf8', flag: 'r' }).trim() || 0);
    const age = Date.now() - (fs.statSync(LOCK_FILE, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    if ((owner && !alive(owner)) || (!owner && age > 2 * 60 * 1000) || age > 15 * 60 * 1000) {
      fs.rmSync(LOCK_FILE, { force: true });           // stale: its run died
      continue;
    }
    if (!FULL || waited >= 60_000) { log('skip: another run in progress'); process.exit(0); }
    await new Promise((r) => setTimeout(r, 500));
  }
}

// State survives a corrupt write (falls back to the last good copy). --full re-renders every
// session that still exists but keeps the entries of sessions whose source is already gone
// (Claude purges after 30 days), so they stay in the index and worklogs.
const state = readJson(STATE_FILE) || readJson(STATE_FILE + '.bak') || { sessions: {} };
state.dirtyDays ||= [];
const pending = new Set(readJson(PENDING_FILE) || []);
const touchedDays = new Set(state.dirtyDays);
let wrote = 0;
const errors = [];
// Another process reading the target at that instant (the history panel, an indexer) makes the
// rename fail with EPERM/EBUSY on Windows: wait a moment and retry before giving up.
const writeAtomic = (f, data) => {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, f); return; } catch (e) {
      if (i >= 9 || !/^(EPERM|EBUSY|EACCES)$/.test(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (i + 1));
    }
  }
};
try {
  for (const gen of [claudeSources, codexSources, codexDbSources, opencodeSources, copilotSources, geminiSources, cursorSources, vscodeSources, antigravitySources, exportSources, savedSources]) {
    let iter;
    try { iter = [...gen()]; } catch (e) { errors.push(`${gen.name}: ${e.message}`); continue; }
    for (const src of iter) {
      const prev = state.sessions[src.key];
      if (!FULL && prev && prev.sig === src.sig && (prev.skip || (prev.file && fs.existsSync(path.join(OUT, prev.file))))) continue;
      try {
        const s = src.load();
        if (s.automated) {
          // Started as automation (judged by its first message only): drop what an older rule archived.
          if (prev?.file) fs.rmSync(path.join(OUT, prev.file), { force: true });
          state.sessions[src.key] = { sig: src.sig, skip: true };
          continue;
        }
        if (!s.turns.some((t) => t.role === 'user')) {
          // Never let an empty reading erase an entry that already has an archived file.
          if (!prev?.file) state.sessions[src.key] = { sig: src.sig, skip: true };
          continue;
        }
        if (s.cwd) s.cwd = path.normalize(s.cwd);   // OpenCode stores C:/..., others C:\...
        const firstUser = s.turns.find((t) => t.role === 'user');
        s.title = redact(oneLine(s.title || firstUser.parts[0].replace(/[`#*_>]/g, ''), 60));
        // The file name is fixed the first time a session is archived, so wiki links to it never break
        // when the agent renames the conversation later. The current title is in the file and the index.
        let rel = prev?.file;
        if (!rel) {
          const d = s.start || new Date();
          rel = `${CONV}/${s.folder}/${d.getFullYear()}-${pad(d.getMonth() + 1)}/` +
            `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}_${safeName(s.title)}_${String(s.id).slice(-8)}.md`;
        }
        fs.mkdirSync(path.join(OUT, path.dirname(rel)), { recursive: true });
        const body = redact(render(s));
        writeAtomic(path.join(OUT, rel), body);
        state.sessions[src.key] = { sig: src.sig, file: rel, agent: s.agent, title: s.title, cwd: s.cwd, id: s.id, resume: s.resume,
          start: s.start?.toISOString(), end: s.end?.toISOString(), turns: s.turns.length, chars: body.length,
          toolCalls: s.toolCalls, files: [...s.files].slice(0, 200), commands: s.commands.length, commandSample: s.commands.slice(0, 5) };
        for (const iso of [prev?.end, s.end?.toISOString()]) { const day = dayOf(iso); if (day) touchedDays.add(day); }
        pending.add(src.key);
        wrote++;
      } catch (e) { errors.push(`${src.key}: ${e.message}`); }
    }
  }
  if (FULL) for (const e of Object.values(state.sessions)) { const day = dayOf(e.end); if (day) touchedDays.add(day); }
  // Queue first, then state: if anything below fails, the next run still finds these sessions queued.
  writeAtomic(PENDING_FILE, JSON.stringify([...pending].filter((k) => state.sessions[k]?.file)));
  state.dirtyDays = [...touchedDays];          // retried next run if the worklog write fails
  state.host = HOST;                           // raw/<host>/ folder name, read by the agent-history pane
  if (fs.existsSync(STATE_FILE)) fs.copyFileSync(STATE_FILE, STATE_FILE + '.bak');
  writeAtomic(STATE_FILE, JSON.stringify(state));
  try { writeIndex(state); } catch (e) { errors.push(`index: ${e.message}`); }
  try {
    writeWorklog(state, touchedDays);
    state.dirtyDays = [];
    writeAtomic(STATE_FILE, JSON.stringify(state));
  } catch (e) { errors.push(`worklog: ${e.message}`); }
} catch (e) {
  errors.push(`fatal: ${e.message}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(LOCK_FILE, { force: true });
}
const total = Object.values(state.sessions).filter((e) => e.file).length;
log(`ok: updated ${wrote}, total ${total}, errors ${errors.length}${errors.length ? ' | ' + errors.slice(0, 5).join(' | ') : ''}`);
console.log(`updated ${wrote} · total ${total} · errors ${errors.length}`);
for (const e of errors.slice(0, 10)) console.log('  ! ' + e);
