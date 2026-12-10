// Builds the browsable "wiki" pages of your private GitHub data repo (created by setup-this-pc.ps1):
//   README.md                          home: AI wiki, conversations per agent, work logs, skills, automation
//   skills/README.md                   every shared skill with its description and source
//   wiki/raw/<PC>/summary.json         this PC's numbers, read by the home page on every PC
//   wiki/raw/<PC>/agents/<agent>.md    this PC's conversations per agent, newest first
// Files are rewritten only when their content changes, so git sees no churn.
// GitHub renders all of it in the repo view (private repos on the free plan have no Wiki tab).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const HUB = process.env.AI_HUB_DIR || path.join(HOME, '.agents');
const WIKI = path.join(HUB, 'wiki');
const RAW = path.join(WIKI, 'raw');
const SKILLS = path.join(HUB, 'skills');
const statePath = path.join(HUB, 'state', 'archive-state.json');

const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const ls = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
const pad = (n) => String(n).padStart(2, '0');
const fmt = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const esc = (t) => String(t ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const link = (text, rel) => `[${esc(text).replace(/[[\]]/g, '')}](<${rel.replace(/\\/g, '/')}>)`;
let written = 0;
function write(file, text) {
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (old === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  written++;
}

// ---------- this PC: summary + per-agent lists ----------
const state = readJson(statePath, { sessions: {} });
const host = state.host || os.hostname();
const entries = Object.values(state.sessions || {}).filter((e) => e && e.file);
const byAgent = {};
for (const e of entries) (byAgent[e.agent] ||= []).push(e);
const agentSlug = (a) => a.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-').replace(/^-|-$/g, '');
const days = [...new Set(ls(path.join(RAW, host, 'worklog')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)))].sort().reverse();

if (fs.existsSync(path.join(RAW, host))) {
  for (const [agent, list] of Object.entries(byAgent)) {
    list.sort((a, b) => String(b.end).localeCompare(String(a.end)));
    const L = [`# ${agent} 대화 기록 · ${host}`, '', `대화 ${list.length}개, 최근 순. [홈으로](<../../../../README.md>)`, '',
      '| 마지막 대화 | 제목 | 작업 폴더 | 턴 |', '|---|---|---|---|'];
    for (const e of list) L.push(`| ${fmt(e.end)} | ${link(e.title, '../' + e.file)} | ${esc(e.cwd || '-')} | ${e.turns ?? ''} |`);
    write(path.join(RAW, host, 'agents', `${agentSlug(agent)}.md`), L.join('\n') + '\n');
  }
  const summary = {
    host,
    agents: Object.fromEntries(Object.entries(byAgent).map(([a, list]) => [a, {
      count: list.length,
      last: list.reduce((m, e) => (String(e.end) > m ? String(e.end) : m), ''),
      page: `wiki/raw/${host}/agents/${agentSlug(a)}.md`
    }])),
    days: days.slice(0, 60)
  };
  write(path.join(RAW, host, 'summary.json'), JSON.stringify(summary, null, 1) + '\n');
}

// ---------- skills catalog ----------
const skipCursor = new Set((fs.existsSync(path.join(HUB, 'claude-skip.txt')) ? fs.readFileSync(path.join(HUB, 'claude-skip.txt'), 'utf8') : '')
  .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
const ORCA = new Set(['orca-cli', 'orchestration', 'orca-computer-use']);
const skills = [];
for (const name of ls(SKILLS)) {
  const md = path.join(SKILLS, name, 'SKILL.md');
  if (!fs.existsSync(md)) continue;
  const text = fs.readFileSync(md, 'utf8');
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let desc = '';
  if (fm) {
    const m = fm[1].match(/^description:\s*(?:>-?\s*\r?\n)?([\s\S]*?)(?=\r?\n[a-zA-Z_-]+:|$)/m);
    if (m) desc = m[1].replace(/\s+/g, ' ').replace(/^["']|["']$/g, '').trim();
  }
  const source = fs.existsSync(path.join(SKILLS, name, '.from-claude')) ? 'Claude 공식 (복사본)'
    : ORCA.has(name) ? 'Orca' : skipCursor.has(name) ? 'Cursor 기본' : '직접 만든 것';
  skills.push({ name, desc, source });
}
skills.sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
{
  const L = ['# 공유 스킬', '', `모든 에이전트(Claude Code, Codex, Gemini, OpenCode, Copilot, Cursor)가 폴더로 함께 쓰고, Claude 앱·VS Code·Antigravity는 ai-wiki MCP(\`skills_list\`·\`skill_read\`)로 쓰는 스킬 ${skills.length}개. 위치: \`~/.agents/skills\`. [홈으로](<../README.md>)`, ''];
  for (const src of [...new Set(skills.map((s) => s.source))]) {
    L.push(`## ${src}`, '', '| 스킬 | 하는 일 |', '|---|---|');
    for (const s of skills.filter((x) => x.source === src)) L.push(`| ${link(s.name, `${s.name}/SKILL.md`)} | ${esc(s.desc.length > 220 ? s.desc.slice(0, 217) + '…' : s.desc)} |`);
    L.push('');
  }
  write(path.join(SKILLS, 'README.md'), L.join('\n'));
}

// ---------- home (all PCs) ----------
const pcs = ls(RAW).map((pc) => readJson(path.join(RAW, pc, 'summary.json'))).filter(Boolean);
const wikiPages = [];
for (const sub of ['projects', 'topics', 'daily']) for (const f of ls(path.join(WIKI, 'wiki', sub))) if (f.endsWith('.md')) wikiPages.push(sub);
const logLines = (fs.existsSync(path.join(WIKI, 'log.md')) ? fs.readFileSync(path.join(WIKI, 'log.md'), 'utf8') : '')
  .split(/\r?\n/).filter((l) => l.startsWith('## [')).slice(-8).reverse();
{
  const L = [
    '# LLM 위키', '',
    '여러 PC에서 쓰는 코딩 에이전트의 **대화 기록 · 작업 기록 · AI 위키 · 공유 스킬 · 자동화**를 한곳에 모은 비공개 저장소입니다. 각 PC가 실시간으로 기록하고 몇 분마다 여기에 올립니다.', '',
    '## 📚 AI 위키', '',
    `LLM이 대화를 읽고 정리한 위키입니다. ${link('목차 (index.md)', 'wiki/index.md')} · ${link('변경 기록 (log.md)', 'wiki/log.md')} · ${link('운영 규칙 (AGENTS.md)', 'wiki/AGENTS.md')}`, '',
    `프로젝트 ${wikiPages.filter((s) => s === 'projects').length}개 · 주제 ${wikiPages.filter((s) => s === 'topics').length}개 · 일일 기록 ${wikiPages.filter((s) => s === 'daily').length}개`, '',
  ];
  if (logLines.length) { L.push('최근 정리:', ''); for (const l of logLines) L.push(`- ${l.replace(/^## /, '')}`); L.push(''); }

  L.push('## 💬 대화 기록 (에이전트별)', '', '| PC | 에이전트 | 대화 | 마지막 대화 |', '|---|---|---|---|');
  for (const pc of pcs) {
    for (const [agent, a] of Object.entries(pc.agents).sort((x, y) => String(y[1].last).localeCompare(String(x[1].last)))) {
      L.push(`| ${esc(pc.host)} | ${link(agent, a.page)} | ${a.count} | ${fmt(a.last)} |`);
    }
  }
  L.push('', `PC별 전체 목록: ${pcs.map((pc) => link(pc.host, `wiki/raw/${pc.host}/목록.md`)).join(' · ')}`, '');

  L.push('## 🛠️ 작업 기록 (최근)', '', '하루에 고친 파일과 실행한 명령을 작업 폴더별로 모은 기록입니다.', '');
  for (const pc of pcs) {
    L.push(`**${esc(pc.host)}**: ` + pc.days.slice(0, 14).map((d) => link(d.slice(5), `wiki/raw/${pc.host}/worklog/${d}.md`)).join(' · ') + (pc.days.length > 14 ? ` · ${link('전체', `wiki/raw/${pc.host}/worklog`)}` : ''), '');
  }

  L.push('## 🧩 공유 스킬', '', `${link(`스킬 ${skills.length}개 전체 보기`, 'skills/README.md')} (모든 에이전트가 함께 씀)`, '');
  for (const src of [...new Set(skills.map((s) => s.source))]) {
    L.push(`- **${src}**: ` + skills.filter((s) => s.source === src).map((s) => link(s.name, `skills/${s.name}/SKILL.md`)).join(', '));
  }

  L.push('', '## ⚙️ 자동화', '',
    '| 파일 | 하는 일 |', '|---|---|',
    `| ${link('live-archiver.mjs', 'live-archiver.mjs')} | 모든 에이전트 대화 저장소를 감시해 몇 초 안에 기록, 몇 분마다 이 저장소에 업로드 (로그온 시 자동 시작) |`,
    `| ${link('conversation-archive.mjs', 'conversation-archive.mjs')} | 대화 → 마크다운 원본·작업 기록 (비밀값 가림) |`,
    `| ${link('wiki-ingest.mjs', 'wiki-ingest.mjs')} | 2시간마다 대화 8개씩 LLM이 위키에 정리 |`,
    `| ${link('wiki-rag.mjs', 'wiki-rag.mjs')} | 위키 검색(키워드+임베딩)과 에이전트 훅 |`,
    `| ${link('wiki-mcp.mjs', 'wiki-mcp.mjs')} | 모든 AI 앱에 위키·스킬을 주는 MCP 서버 \`ai-wiki\` |`,
    `| ${link('import-chat-export.mjs', 'import-chat-export.mjs')} | claude.ai·ChatGPT 내보내기 ZIP 가져오기 |`,
    `| ${link('wiki-home.mjs', 'wiki-home.mjs')} | 이 홈 페이지와 에이전트별 목록 생성 |`,
    `| ${link('skills-sync.ps1', 'skills-sync.ps1')} | 공유 스킬을 Claude Code에 연결 |`,
    `| ${link('cloud-sync.ps1', 'cloud-sync.ps1')} | 이 저장소와 동기화 |`,
    `| ${link('setup-this-pc.ps1', 'setup-this-pc.ps1')} | 새 PC 설치 한 번에 |`, '');
  write(path.join(HUB, 'README.md'), L.join('\n'));
}
console.log(`wiki-home: ${written} file(s) changed`);
