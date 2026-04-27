# Superset-AI — Cloudflare AI Dashboard Builder

A Cloudflare-hosted AI agent that creates Apache Superset dashboards from natural-language prompts.

This is a Cloudflare interview fast-track assignment. The Cloudflare brief calls for:
- **LLM** — Llama 3.3 on Workers AI (default) or external LLM
- **Workflow / coordination** — Workflows, Workers, or Durable Objects
- **User input** — chat (Pages) or voice (Realtime)
- **Memory / state** — persisted across turns

## Repo layout

```
superset-AI/
├── CLAUDE.md            # this file — keep architecture + decisions current
├── superset/            # apache/superset clone (reference only, do NOT modify)
└── app/                 # (TBD) Cloudflare Worker + Pages app — to be created
```

## Architecture (as built)

```
 Browser (chat UI in /app/public)
        │ fetch JSON
        ▼
 Cloudflare Worker (src/index.ts)
        │
        ├── /api/health         → simple JSON
        ├── /api/debug/*        → dev-only probes for Superset client + AI binding
        └── /api/chat           → routes to Durable Object by session name
                                    │
                                    ▼
                         Durable Object: Agent (src/agent.ts)
                           - state: chat history in this.ctx.storage
                           - plan: Workers AI (Llama 3.3) with response_format=json_schema
                           - execute: deterministic loop calling SupersetClient via tools.ts

 Cloudflare Tunnel: cloudflared --url http://localhost:8088
   trycloudflare URL → reverse proxy → local Superset Docker stack
```

**Why Durable Objects?** Each user session gets one DO instance keyed by session name. It owns chat history, the cached `SupersetClient` (with JWT/CSRF), and the in-flight plan. This is the "memory / state" requirement and avoids a separate KV/D1 round-trip per turn.

**Why Workers AI?** Llama 3.3 70B is available natively, no external key. We use it via `env.AI.run(...)`.

**Why structured outputs, not tool calling?** Initial design used Workers AI tool calls. We tested 5 models (`llama-3.3-70b-instruct-fp8-fast`, `llama-3.1-8b-instruct`, `llama-3-8b-instruct`, `hermes-2-pro-mistral-7b`, `mistral-small-3.1-24b-instruct`):
- Llama 3.3 70B: refused to emit `tool_calls` at all — only text refusals.
- Llama 3.1 / 3 8B: emitted malformed args or hallucinated tool calls inside text.
- Hermes 7B: emits one valid call then narrates instead of continuing — even with `runWithTools`.
- Mistral Small 24B: requires OpenAI-nested format `{type:"function", function:{...}}`.

We pivoted to **structured outputs** (`response_format: { type: "json_schema", json_schema: PLAN_SCHEMA }`). The LLM emits a single JSON plan; deterministic code executes the plan against Superset. This is more reliable, easier to debug, and still satisfies "LLM-driven" — the LLM does the hard part (parse intent, choose dataset, pick metrics) and the code does the rote API stitching.

The "tools" still exist (`src/tools.ts`) — they just get called by code, not the LLM directly.

## Locked-in decisions (2026-04-27)

1. **Superset hosting** — Local Docker (`docker compose` from `/superset`), exposed to the Worker via **Cloudflare Tunnel** (`cloudflared`). Free, native to Cloudflare, looks good in the interview.
2. **UI** — Chat over HTTP + SSE (Cloudflare Pages). Voice (Realtime + Whisper) is a stretch goal.
3. **Scope** — Minimum: agent picks an existing dataset, creates 2–4 charts, assembles a dashboard, returns the URL. Stretches: database connection, SQL generation, virtual datasets, voice.

## Working style

**The user is learning.** When introducing platform primitives (Workers, Durable Objects, Workflows, Workers AI, Pages, Tunnel, Wrangler) or non-trivial code, give a short "what it is and why we chose it" before showing config/code. Keep code itself comment-free; put explanation in chat or this file. Don't over-explain trivial syntax.

## Decisions log

- 2026-04-27 — repo scaffolding started; superset cloned for API reference.
- 2026-04-27 — locked: Cloudflare Tunnel + chat UI + minimum-scope dashboard creation.
- 2026-04-27 — toolchain: Homebrew & Docker present; Node, Wrangler, cloudflared to install.
- 2026-04-27 — toolchain installed: Node v25.9.0, npm 11.12.1, cloudflared 2026.3.0, wrangler 4.85.x.
- 2026-04-27 — Cloudflare account: `Madika050@gmail.com's Account` (ID `d9d918c5caddb188c2cff37c96e01ac6`); token scopes include `workers (write)`, `ai (write)`, `pages (write)`, `d1 (write)`, `workers_kv (write)`, `secrets_store (write)`.
- 2026-04-27 — Superset booted via `docker-compose-non-dev.yml`; `localhost:8088/health` → 200; default login `admin / admin`.
- 2026-04-27 — `/app` scaffolded by hand (no c3): wrangler.toml with `[ai]`, `[[durable_objects.bindings]] AGENT (Agent class)`, `[[migrations]] new_sqlite_classes`, `[assets]`. `src/index.ts` routes `/api/chat` → DO; everything else → ASSETS. `src/agent.ts` is a stub echo.
- 2026-04-27 — Cloudflare Tunnel quick-tunnel up: `https://***.trycloudflare.com` → `localhost:8088`. URL changes every `cloudflared` restart, so update `app/.dev.vars` SUPERSET_URL after each restart.
- 2026-04-27 — Superset auth flow confirmed: `POST /api/v1/security/login` with `{username, password, provider:"db", refresh:true}` → `{access_token, refresh_token}` (JWT, HS256). Write ops also need `GET /api/v1/security/csrf_token/` (with Bearer) → `X-CSRFToken` header AND the `session` cookie returned by that call.
- 2026-04-27 — Workers AI tool-calling experiments: tested 5 models with both flat and nested OpenAI shapes. Llama 3.3 70B refused; smaller Llamas hallucinated; Hermes worked once then narrated; Mistral Small wanted nested. Pivoted to `response_format: json_schema` with Llama 3.3 — works reliably.
- 2026-04-27 — End-to-end demo passed twice: video_game_sales → dashboard id 12, cleaned_sales_data → dashboard id 13. 7-step trace each: plan → list_datasets → get_dataset_columns → 3× create_chart → create_dashboard.

## Secrets / vars

- `app/.dev.vars` (gitignored) — local override for `wrangler dev`. Currently holds `SUPERSET_URL`, `SUPERSET_USERNAME`, `SUPERSET_PASSWORD`.
- For production: `npx wrangler secret put SUPERSET_USERNAME` etc. (encrypted, not in code).
- `worker-configuration.d.ts` is auto-generated and gitignored — regenerate with `npm run types` after editing `wrangler.toml` or `.dev.vars`.

## Running locally (cheat sheet)

```bash
# Terminal 1 — Superset (already up)
cd superset && docker compose -f docker-compose-non-dev.yml ps

# Terminal 2 — tunnel (already up). On restart, URL changes — update app/.dev.vars.
cloudflared tunnel --url http://localhost:8088

# Terminal 3 — Worker dev server (Pages assets + DO + AI)
cd app && npm run dev
```
