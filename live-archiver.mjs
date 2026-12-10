// Live recorder: keeps the conversation archive (and the GitHub copy) current within seconds,
// for every agent, whether or not Orca is open. Started hidden at logon by the
// "AI-Agents-Live" scheduled task; only one copy runs (pid lock in ~/.agents/state).
//
//   change in an agent's conversation store
//     -> conversation-archive.mjs (incremental, < 1 s)            at most every 5 s
//     -> wiki-home.mjs (GitHub home pages) + cloud-sync push      at most every 3 min, only after changes
//
// Watched: Claude Code (~/.claude/projects), Codex (~/.codex/sessions and the app's thread_history db), OpenCode (opencode.db),
// Copilot CLI (session-store.db), Gemini CLI (~/.gemini/tmp), Cursor (globalStorage/state.vscdb).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const HOME = os.homedir();
const HUB = path.join(HOME, '.agents');
const STATE = path.join(HUB, 'state');
const LOCK = path.join(STATE, 'live-archiver.pid');
const LOG = path.join(HUB, 'logs', 'live-archiver.log');
const ARCHIVE_EVERY_MS = 5_000;
const PUSH_EVERY_MS = 3 * 60_000;
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const WATCHES = [
  { dir: path.join(HOME, '.claude', 'projects'), recursive: true, match: /\.jsonl$/ },
  { dir: path.join(HOME, '.codex', 'sessions'), recursive: true, match: /\.jsonl$/ },
  // Codex desktop app (the ChatGPT app): threads live in thread_history_<n>.sqlite (+ -wal). Not -shm:
  // our own read-only reads touch it, which would re-trigger the archive forever.
  { dir: path.join(HOME, '.codex'), recursive: false, match: /^thread_history_\d+\.sqlite(-wal)?$/ },
  // SQLite stores: the db and its -wal only. Reading a db (as the archive does) touches its -shm,
  // so matching -shm made every archive run trigger the next one, every 5 s, forever.
  { dir: path.join(HOME, '.local', 'share', 'opencode'), recursive: false, match: /^opencode\.db(-wal)?$/ },
  { dir: path.join(HOME, '.copilot'), recursive: false, match: /^session-store\.db(-wal)?$/ },
  { dir: path.join(HOME, '.gemini', 'tmp'), recursive: true, match: /chats[\\/].*\.jsonl?$/ },
  { dir: path.join(APPDATA, 'Cursor', 'User', 'globalStorage'), recursive: false, match: /^state\.vscdb(-wal)?$/ },
  // VS Code's GitHub Copilot chat (each chat is a .jsonl under a workspace's chatSessions)
  { dir: path.join(APPDATA, 'Code', 'User', 'workspaceStorage'), recursive: true, match: /chatSessions[\\/].*\.jsonl?$/ },
  { dir: path.join(APPDATA, 'Code', 'User', 'globalStorage', 'emptyWindowChatSessions'), recursive: false, match: /\.jsonl?$/ },
  // Antigravity: its search index holds every conversation's text
  { dir: path.join(HOME, '.gemini', 'antigravity'), recursive: false, match: /^conversation_summaries\.db(-wal)?$/ },
  // chats an app saved itself with the ai-wiki MCP tool conversation_save
  { dir: path.join(STATE, 'saved-chats'), recursive: false, match: /\.json$/, create: true },
  // claude.ai / ChatGPT data exports land in Downloads as ZIPs: imported, then archived
  { dir: path.join(HOME, 'Downloads'), recursive: false, match: /\.zip$|^conversations\.json$/, onChange: () => scheduleImport() },
];

// ---- web chat exports in Downloads (throttled; a download grows for a while) ----
let importTimer = null;
function scheduleImport() {
  if (importTimer) clearTimeout(importTimer);
  importTimer = setTimeout(async () => {
    importTimer = null;
    const r = await run(process.execPath, ['--no-warnings', path.join(HUB, 'import-chat-export.mjs'), '--scan'], 120_000, { AI_WIKI_NO_ARCHIVE: '1' });
    if (!r.ok) log(`export import failed: ${r.err.slice(0, 300)}`);
    else if (!/^no new exports/.test(r.out)) { log(`export import: ${r.out.replace(/\n/g, ' | ')}`); poke(); }
  }, 15_000);
}

function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    const old = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).slice(-400) : [];
    fs.writeFileSync(LOG, [...old, `${new Date().toISOString()} ${line}`].join('\n') + '\n');
  } catch { /* never fail on logging */ }
}

// ---- single instance ----
fs.mkdirSync(STATE, { recursive: true });
try {
  const pid = Number(fs.readFileSync(LOCK, 'utf8'));
  if (pid && pid !== process.pid) { process.kill(pid, 0); process.exit(0); }   // alive: leave it running
} catch { /* no lock, or a dead pid */ }
fs.writeFileSync(LOCK, String(process.pid));
const release = () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.rmSync(LOCK); } catch { /* gone */ } };
process.on('exit', release);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => process.exit(0));

const run = (file, args, timeout, env) => new Promise((resolve) => {
  execFile(file, args, { timeout, windowsHide: true, cwd: HUB, env: env ? { ...process.env, ...env } : process.env }, (err, stdout, stderr) =>
    resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || err?.message || '').trim() }));
});

// ---- archive (throttled) ----
let timer = null, busy = false, again = false, dirty = false, lastPush = 0, pushTimer = null;
function poke() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; void archive(); }, ARCHIVE_EVERY_MS);
}
async function archive() {
  if (busy) { again = true; return; }
  busy = true;
  try {
    do {
      again = false;
      const r = await run(process.execPath, ['--no-warnings', path.join(HUB, 'conversation-archive.mjs')], 120_000);
      if (!r.ok) log(`archive failed: ${r.err.slice(0, 300)}`);
      else if (!/^updated 0 /.test(r.out)) { dirty = true; schedulePush(); }
    } while (again);
  } finally { busy = false; }
}

// ---- GitHub (throttled, only after changes) ----
function schedulePush() {
  if (pushTimer) return;
  const wait = Math.max(0, lastPush + PUSH_EVERY_MS - Date.now());
  pushTimer = setTimeout(() => { pushTimer = null; void push(); }, wait);
}
async function push() {
  if (!dirty) return;
  dirty = false;
  lastPush = Date.now();
  const home = await run(process.execPath, ['--no-warnings', path.join(HUB, 'wiki-home.mjs')], 60_000);
  if (!home.ok) log(`wiki-home failed: ${home.err.slice(0, 300)}`);
  const r = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HUB, 'cloud-sync.ps1'), 'push'], 120_000);
  if (!r.ok) log(`push failed: ${r.err.slice(0, 300)}`);
}

// ---- watch ----
let watching = 0;
for (const w of WATCHES) {
  if (w.create) fs.mkdirSync(w.dir, { recursive: true });
  if (!fs.existsSync(w.dir)) continue;
  try {
    fs.watch(w.dir, { recursive: w.recursive }, (_e, name) => {
      if (!name || w.match.test(String(name))) (w.onChange || poke)();
    });
    watching++;
  } catch (err) {
    log(`watch failed ${w.dir}: ${err.message}`);
  }
}
log(`started pid ${process.pid}, watching ${watching} stores`);

// Similarity search for the AI wiki (local embedding model), when installed on this PC.
if (fs.existsSync(path.join(HUB, 'rag', 'node_modules', '@huggingface', 'transformers'))) {
  import('./rag/service.mjs')
    .then((m) => m.start(log))
    .catch((err) => log(`rag service failed: ${String(err.message || err).slice(0, 300)}`));
}
void archive();                       // catch up on anything written while we were not running
scheduleImport();                     // and on exports downloaded meanwhile
setInterval(() => { /* keep alive; fs.watch handles holds the loop open too */ }, 60 * 60_000);
