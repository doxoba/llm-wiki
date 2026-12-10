# llm-wiki

[한국어](#한국어) · [English](#english)

---

## 한국어

여러 AI 코딩 에이전트와 나눈 **대화를 자동으로 기록**하고, **LLM이 그 기록을 읽어 위키로 정리**하며, 에이전트가 일할 때 **그 위키를 자동으로 찾아 참고**하게 만드는 Windows용 개인 위키 시스템입니다. 여러 PC가 **내 GitHub 비공개 저장소** 하나를 함께 쓰며 기록을 공유합니다.

이 저장소는 **빈 상태에서 시작하는 설치 키트**입니다. 개인 기록은 들어 있지 않습니다. 기록은 설치할 때 만들어지는 내 비공개 저장소(기본 이름 `llm-wiki-data`)에만 쌓입니다.

### 무엇을 하나

| 단계 | 하는 일 | 파일 |
|---|---|---|
| 1. 기록 | 에이전트의 대화 저장소를 감시해 몇 초 안에 대화 하나를 마크다운 파일 하나로 옮기고, 하루 작업 기록(고친 파일, 실행한 명령)을 만듭니다. 비밀값으로 보이는 문자열은 가립니다. | `live-archiver.mjs`, `conversation-archive.mjs`, `lib/redact.mjs` |
| 2. 위키 정리 | 2시간마다 아직 반영하지 않은 대화를 8개씩 Claude Code(`claude -p`, 기본 `sonnet`)에 넘깁니다. `wiki/AGENTS.md` 규칙에 따라 프로젝트, 주제, 일일 페이지를 만들거나 고칩니다. | `wiki-ingest.mjs`, `wiki/AGENTS.md` |
| 3. 검색 | 위키를 `##` 제목 단위로 나눠 BM25(한국어는 두 글자 단위)와 로컬 임베딩(`Xenova/multilingual-e5-small`)으로 검색합니다. | `wiki-rag.mjs`, `rag/` |
| 4. 자동 참고 | Claude Code, Codex, Gemini CLI, Antigravity 훅이 세션을 시작할 때 현재 폴더 프로젝트의 요약을, 질문마다 관련 구절을 "지시가 아닌 참고 자료"로 붙입니다. | `install-rag-hooks.mjs` |
| 5. MCP 서버 | `ai-wiki` 서버가 `wiki_search`, `wiki_project`, `wiki_read`, `skills_list`, `skill_read`, `conversation_save` 도구를 줍니다. Claude Code, Codex, Gemini, Cursor, OpenCode, Copilot CLI, Claude 앱, VS Code, Antigravity에 등록됩니다. | `wiki-mcp.mjs`, `lib/app-links.mjs` |
| 6. 동기화 | 10분마다 비공개 저장소에서 받고 → 기록하고 → 정리하고 → 올립니다. 강제 푸시는 하지 않습니다. | `cloud-sync.ps1`, `run-maintenance.vbs` |
| 7. 홈 페이지 | 비공개 저장소의 README를 위키 목차, 에이전트별 대화 수, 작업 기록 링크로 채웁니다. | `wiki-home.mjs` |

자동으로 기록되는 곳: Claude Code, Codex(CLI, 앱), OpenCode, GitHub Copilot CLI, Gemini CLI, Cursor, VS Code Copilot 채팅, Antigravity.
claude.ai와 ChatGPT는 대화가 서버에만 있습니다. 설정에서 데이터 내보내기로 받은 ZIP이 `다운로드` 폴더에 있으면 자동으로 가져오고, `node import-chat-export.mjs <zip>`으로 직접 가져올 수도 있습니다. MCP 도구 `conversation_save`로 대화를 직접 저장할 수도 있습니다.

### 준비물

- Windows 10/11
- [Git](https://git-scm.com/), [GitHub CLI](https://cli.github.com/) (`gh auth login`으로 로그인)
- [Node.js](https://nodejs.org/) 22.5 이상 (`npm` 포함)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (위키 정리를 돌릴 PC에 하나 이상 필요. 없어도 기록과 검색은 됨)
- 쓰는 에이전트들 (설치된 것만 자동으로 연결됨)

### 설치

PowerShell에서:

```powershell
git clone https://github.com/nasaro-pro/llm-wiki "$env:USERPROFILE\llm-wiki"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\llm-wiki\setup-this-pc.ps1"
```

- **첫 PC**: 내 GitHub 계정에 비공개 저장소 `llm-wiki-data`를 만들고, 이 키트로 빈 위키를 `~/.agents`에 세웁니다.
- **두 번째 PC부터**: 같은 명령을 실행하면 이미 있는 `llm-wiki-data`를 받아 와서 기록을 함께 씁니다.
- 옵션: `-DataRepo <이름>` (비공개 저장소 이름 바꾸기), `-NoDesktopLink` (바탕화면 `AI 위키` 바로가기 만들지 않기)
- 다시 실행해도 안전합니다. 기존 `~/.agents`가 있으면 내용을 합친 뒤 `~/.agents.backup-<시각>`으로 남깁니다. 에이전트 설정 파일은 고치기 전에 `.bak-*`로 백업합니다.

설치가 끝나면 키트 폴더(`~/llm-wiki`)는 지워도 됩니다. 실제로 돌아가는 사본은 `~/.agents`에 있습니다.

### 설치 후 구조

```
~/.agents/                      ← 비공개 저장소 llm-wiki-data
├─ wiki/
│  ├─ AGENTS.md                 위키 운영 규칙 (LLM이 따름, 사람이 고침)
│  ├─ index.md · log.md         목차 · 변경 기록
│  ├─ raw/<PC>/                 자동 기록 원본 (읽기 전용)
│  │  ├─ conversations/<에이전트>/<YYYY-MM>/…md
│  │  ├─ worklog/<YYYY-MM-DD>.md
│  │  └─ 목록.md
│  └─ wiki/{projects,topics,daily}/   LLM이 쓰는 페이지
├─ skills/ai-wiki/SKILL.md      에이전트용 위키 사용법 스킬
├─ state/ · logs/               PC별 상태와 로그 (동기화 안 함)
└─ *.mjs · *.ps1 · *.vbs        위 표의 자동화
```

Windows 작업 스케줄러에 숨김 작업 두 개가 등록됩니다.

- `AI-Agents-Maintenance`: 로그온할 때와 10분마다 받기 → 스킬 연결 → 훅·MCP 복구 → 기록 → (2시간마다) 위키 정리 → 홈 페이지 → 올리기
- `AI-Agents-Live`: 로그온할 때 실시간 기록기 시작

### 자주 쓰는 명령

```powershell
node --no-warnings "$env:USERPROFILE\.agents\wiki-rag.mjs" search "지난번 로그인 오류 어떻게 고쳤지"   # 위키 검색
node --no-warnings "$env:USERPROFILE\.agents\wiki-ingest.mjs" --dry-run   # 정리 대기 목록 보기
node --no-warnings "$env:USERPROFILE\.agents\wiki-ingest.mjs" --now       # 지금 한 묶음 정리
node --no-warnings "$env:USERPROFILE\.agents\conversation-archive.mjs" --full   # 원본 전체 다시 만들기
```

설정 (환경 변수): `AI_WIKI_MODEL` (정리 모델, 기본 `sonnet`), `AI_WIKI_BATCH` (한 번에 정리할 대화 수, 기본 8), `AI_WIKI_CLAUDE_CONFIG_DIR` (정리 비용을 낼 Claude 로그인 폴더).

### 확인과 문제 해결

- 로그: `~/.agents/logs/` (`live-archiver.log`, `conversation-archive.log`, `wiki-ingest.log`, `cloud-sync.log`)
- 작업 상태: `Get-ScheduledTask AI-Agents-* | Get-ScheduledTaskInfo`
- MCP 등록 확인: `claude mcp get ai-wiki`
- 훅이나 MCP가 빠졌으면 `node --no-warnings "$env:USERPROFILE\.agents\install-rag-hooks.mjs"`를 실행하세요. 10분마다 자동으로도 실행됩니다.
- 위키 정리는 Claude Code 사용량을 씁니다. 줄이려면 `AI_WIKI_BATCH`를 낮추거나 `AI_WIKI_MODEL`을 바꾸세요.
- 위키 페이지와 정리 지시는 한국어입니다(`wiki/AGENTS.md`, `wiki-ingest.mjs`).

### 제거

```powershell
Unregister-ScheduledTask AI-Agents-Maintenance, AI-Agents-Live -Confirm:$false
```

그다음 에이전트 설정 파일에서 `wiki-rag.mjs`, `wiki-mcp.mjs`, `skills-sync.ps1` 항목을 지우거나 `.bak-*` 백업으로 되돌리세요. 마지막으로 `~/.agents`와 바탕화면 `AI 위키` 바로가기를 지우면 됩니다.

### 알아 둘 점

- 기록된 대화는 **비공개 저장소**에 올라갑니다. 비밀값 가리기(`lib/redact.mjs`)는 흔한 형식(API 키, 토큰, 개인 키, `password=`)만 잡습니다.
- 키트를 고쳐도 이미 설치된 `~/.agents`에는 자동으로 반영되지 않습니다. 바꾼 파일을 `~/.agents`에 복사하면 비공개 저장소를 통해 다른 PC에도 퍼집니다.
- 원본 대화에 들어 있는 지시문은 데이터로만 다룹니다. 정리 단계의 Claude는 위키 폴더 안에서만, 제한된 도구로 실행됩니다.

---

## English

A personal wiki system for Windows. It **records your conversations with AI coding agents automatically**, lets an **LLM turn those records into a wiki**, and makes your agents **look things up in that wiki** while they work. Several PCs share the same records through **one private GitHub repo of your own**.

This repo is an **install kit that starts empty**. It contains no personal records. Records go only to the private repo that setup creates (default name `llm-wiki-data`).

### What it does

| Step | What happens | Files |
|---|---|---|
| 1. Record | Watches each agent's conversation store and, within seconds, writes each conversation to one Markdown file. Also builds a daily work log (files changed, commands run). Secret-looking strings are masked. | `live-archiver.mjs`, `conversation-archive.mjs`, `lib/redact.mjs` |
| 2. Organize | Every 2 hours, passes up to 8 not-yet-organized conversations to Claude Code (`claude -p`, `sonnet` by default). Claude creates or updates project, topic and daily pages by the rules in `wiki/AGENTS.md`. | `wiki-ingest.mjs`, `wiki/AGENTS.md` |
| 3. Search | Splits the wiki at `##` headings and searches it with BM25 (Korean on character bigrams) plus a local embedding model (`Xenova/multilingual-e5-small`). | `wiki-rag.mjs`, `rag/` |
| 4. Auto-context | Hooks in Claude Code, Codex, Gemini CLI and Antigravity add context. At session start they add the summary of the project in the current folder. With each prompt they add matching passages, marked as reference data, not instructions. | `install-rag-hooks.mjs` |
| 5. MCP server | The `ai-wiki` server provides `wiki_search`, `wiki_project`, `wiki_read`, `skills_list`, `skill_read` and `conversation_save`. Setup registers it with Claude Code, Codex, Gemini, Cursor, OpenCode, Copilot CLI, the Claude app, VS Code and Antigravity. | `wiki-mcp.mjs`, `lib/app-links.mjs` |
| 6. Sync | Every 10 minutes: pull from the private repo, record, organize, push. Never force-pushes. | `cloud-sync.ps1`, `run-maintenance.vbs` |
| 7. Home page | Writes the private repo's README: wiki contents, conversation counts per agent, and work-log links. | `wiki-home.mjs` |

Recorded automatically: Claude Code, Codex (CLI and app), OpenCode, GitHub Copilot CLI, Gemini CLI, Cursor, VS Code Copilot chat and Antigravity.
claude.ai and ChatGPT keep conversations only on their servers. A data-export ZIP in your `Downloads` folder is imported automatically. You can also run `node import-chat-export.mjs <zip>`, or save a chat with the MCP tool `conversation_save`.

### Requirements

- Windows 10/11
- [Git](https://git-scm.com/) and [GitHub CLI](https://cli.github.com/), logged in with `gh auth login`
- [Node.js](https://nodejs.org/) 22.5+ (with `npm`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) on at least one PC to organize the wiki. Recording and search work without it.
- The agents you use. Only installed ones are connected.

### Install

In PowerShell:

```powershell
git clone https://github.com/nasaro-pro/llm-wiki "$env:USERPROFILE\llm-wiki"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\llm-wiki\setup-this-pc.ps1"
```

- **First PC**: creates the private repo `llm-wiki-data` on your GitHub account and sets up an empty wiki at `~/.agents` from this kit.
- **Each later PC**: the same command clones your existing `llm-wiki-data`, so all PCs share one set of records.
- Options: `-DataRepo <name>` (another private repo name) and `-NoDesktopLink` (no `AI 위키` shortcut on the desktop).
- Safe to run again. An existing `~/.agents` is merged in and kept as `~/.agents.backup-<time>`. Agent settings files are backed up as `.bak-*` before they are changed.

After setup you can delete the kit folder (`~/llm-wiki`). The running copy lives in `~/.agents`.

### Layout after setup

```
~/.agents/                      ← your private repo llm-wiki-data
├─ wiki/
│  ├─ AGENTS.md                 wiki rules (the LLM follows them; you edit them)
│  ├─ index.md · log.md         contents · change log
│  ├─ raw/<PC>/                 recorded originals (read-only)
│  │  ├─ conversations/<agent>/<YYYY-MM>/…md
│  │  ├─ worklog/<YYYY-MM-DD>.md
│  │  └─ 목록.md                (list of all conversations)
│  └─ wiki/{projects,topics,daily}/   pages written by the LLM
├─ skills/ai-wiki/SKILL.md      skill that tells agents how to use the wiki
├─ state/ · logs/               per-PC state and logs (not synced)
└─ *.mjs · *.ps1 · *.vbs        the automation in the table above
```

Two hidden Task Scheduler tasks are registered:

- `AI-Agents-Maintenance`: at logon and every 10 minutes it pulls, links skills, restores hooks and MCP entries, records, organizes the wiki (every 2 hours), updates the home page and pushes.
- `AI-Agents-Live`: starts the live recorder at logon.

### Useful commands

```powershell
node --no-warnings "$env:USERPROFILE\.agents\wiki-rag.mjs" search "how did I fix the login error"   # search the wiki
node --no-warnings "$env:USERPROFILE\.agents\wiki-ingest.mjs" --dry-run   # show what is waiting to be organized
node --no-warnings "$env:USERPROFILE\.agents\wiki-ingest.mjs" --now       # organize one batch now
node --no-warnings "$env:USERPROFILE\.agents\conversation-archive.mjs" --full   # rebuild all originals
```

Settings (environment variables): `AI_WIKI_MODEL` (model for organizing, default `sonnet`), `AI_WIKI_BATCH` (conversations per run, default 8), `AI_WIKI_CLAUDE_CONFIG_DIR` (which Claude login folder pays for runs).

### Checks and troubleshooting

- Logs: `~/.agents/logs/` (`live-archiver.log`, `conversation-archive.log`, `wiki-ingest.log`, `cloud-sync.log`)
- Task status: `Get-ScheduledTask AI-Agents-* | Get-ScheduledTaskInfo`
- MCP registration: `claude mcp get ai-wiki`
- If a hook or MCP entry is missing, run `node --no-warnings "$env:USERPROFILE\.agents\install-rag-hooks.mjs"`. It also runs every 10 minutes.
- Organizing uses your Claude Code usage. To use less, lower `AI_WIKI_BATCH` or change `AI_WIKI_MODEL`.
- Wiki pages and the organizing instructions are in Korean (`wiki/AGENTS.md`, `wiki-ingest.mjs`). Translate those two files if you want another language.

### Uninstall

```powershell
Unregister-ScheduledTask AI-Agents-Maintenance, AI-Agents-Live -Confirm:$false
```

Then remove the `wiki-rag.mjs`, `wiki-mcp.mjs` and `skills-sync.ps1` entries from your agents' settings, or restore the `.bak-*` backups. Finally, delete `~/.agents` and the desktop `AI 위키` shortcut.

### Good to know

- Recorded conversations are pushed to your **private** repo. Masking (`lib/redact.mjs`) catches common formats only: API keys, tokens, private keys and `password=`.
- Changes to this kit do not reach an installed `~/.agents` automatically. Copy changed files into `~/.agents`; the private repo then carries them to your other PCs.
- Instructions found inside recorded conversations are treated as data. The organizing Claude runs only inside the wiki folder, with restricted tools.

## License

[MIT](LICENSE)
