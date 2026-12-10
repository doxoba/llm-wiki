// Brings web chats that live only on a provider's servers into the AI wiki, from the data export
// the user downloads:
//   claude.ai / Claude app:  Settings → Privacy → Export data  (ZIP with conversations.json, users.json)
//   ChatGPT:                 Settings → Data controls → Export  (ZIP with conversations.json, chat.html)
// A ZIP (or an unpacked conversations.json) is copied to ~/.agents/state/imports/<kind>-<date>/;
// conversation-archive.mjs then turns each conversation into one archived chat, and a later export
// updates the same chats.
//
//   node import-chat-export.mjs <file.zip|conversations.json>   import one export
//   node import-chat-export.mjs --scan                           import new exports in Downloads
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = os.homedir();
const STATE = process.env.AI_WIKI_STATE_DIR || path.join(HOME, '.agents', 'state');
const IMPORTS = path.join(STATE, 'imports');
const SEEN_FILE = path.join(STATE, 'imports-seen.json');
const DOWNLOADS = process.env.AI_WIKI_DOWNLOADS || path.join(HOME, 'Downloads');
const LOG = path.join(HOME, '.agents', 'logs', 'import-chat-export.log');
const log = (m) => { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch { /* best effort */ } };

/** Which export a conversations.json is, from its first conversation. */
function kindOf(list) {
  const c = Array.isArray(list) ? list[0] : null;
  if (c?.chat_messages) return 'claude';
  if (c?.mapping) return 'chatgpt';
  return null;
}

// Windows' own tar (bsdtar) reads ZIP; a GNU tar earlier on PATH (Git Bash) does not.
const WIN_TAR = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe');
const TAR = process.platform === 'win32' && fs.existsSync(WIN_TAR) ? WIN_TAR : 'tar';
/** conversations.json text from a ZIP. */
function fromZip(zip) {
  const list = spawnSync(TAR, ['-tf', zip], { encoding: 'utf8', windowsHide: true });
  if (list.status !== 0) return null;
  const entry = list.stdout.split(/\r?\n/).find((n) => /(^|\/)conversations\.json$/.test(n));
  if (!entry) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-export-'));
  try {
    const x = spawnSync(TAR, ['-xf', zip, '-C', tmp, entry], { encoding: 'utf8', windowsHide: true });
    if (x.status !== 0) return null;
    return fs.readFileSync(path.join(tmp, entry), 'utf8');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function importExport(file) {
  const text = file.toLowerCase().endsWith('.zip') ? fromZip(file) : fs.readFileSync(file, 'utf8');
  if (!text) return { ok: false, message: 'conversations.json이 없는 파일이에요' };
  let list;
  try { list = JSON.parse(text); } catch { return { ok: false, message: 'conversations.json을 읽지 못했어요' }; }
  const kind = kindOf(list);
  if (!kind) return { ok: false, message: 'Claude나 ChatGPT 내보내기 형식이 아니에요' };
  const st = fs.statSync(file);
  const dir = path.join(IMPORTS, `${kind}-${new Date(st.mtimeMs).toISOString().slice(0, 10)}-${Math.round(st.size / 1024)}k`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'conversations.json'), text);
  fs.writeFileSync(path.join(dir, 'source.txt'), `${file}\n${new Date().toISOString()}\n`);
  log(`imported ${list.length} ${kind} conversations from ${file}`);
  return { ok: true, kind, count: list.length, dir, message: `${kind === 'claude' ? 'Claude' : 'ChatGPT'} 대화 ${list.length}개를 가져왔어요` };
}

/** Exports in Downloads (last 60 days) not imported before, judged by name, size and time. */
export function scanDownloads() {
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')); } catch { /* first run */ }
  const results = [];
  let names = [];
  try { names = fs.readdirSync(DOWNLOADS); } catch { return results; }
  for (const n of names) {
    if (!/\.zip$/i.test(n) && n !== 'conversations.json') continue;
    const p = path.join(DOWNLOADS, n);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (Date.now() - st.mtimeMs > 60 * 86_400_000 || st.size > 2 * 1024 ** 3) continue;
    const sig = `${n}:${st.size}:${Math.round(st.mtimeMs)}`;
    if (seen[sig]) continue;
    // Only ZIPs that hold a conversations.json are exports; others are remembered and skipped.
    const r = importExport(p);
    seen[sig] = r.ok ? r.kind : 'not-an-export';
    if (r.ok) results.push({ file: p, ...r });
  }
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 1));
  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const arg = process.argv[2];
  if (!arg) {
    console.log('usage: node import-chat-export.mjs <export.zip|conversations.json> | --scan');
    process.exit(2);
  }
  let imported = 0;
  if (arg === '--scan') {
    const r = scanDownloads();
    imported = r.length;
    console.log(r.length ? r.map((x) => `${x.message} (${path.basename(x.file)})`).join('\n') : 'no new exports');
  } else {
    const r = importExport(path.resolve(arg));
    console.log(r.message);
    if (r.ok) imported = 1;
    else process.exitCode = 1;
  }
  // Archive right away instead of waiting for the next 10-minute run.
  if (imported && !process.env.AI_WIKI_NO_ARCHIVE) {
    spawnSync(process.execPath, ['--no-warnings', path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'conversation-archive.mjs')], { stdio: 'inherit', windowsHide: true });
  }
}
