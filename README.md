# cf_ai_superset_dashboard_agent

A Cloudflare-hosted AI agent that builds Apache Superset dashboards from natural-language prompts. The user describes the dashboard they want; the agent picks the right dataset, plans the charts using the dataset's real columns and types, creates each chart in Superset via its REST API, assembles them into a published dashboard, and returns the URL.

> **Note for the reviewer:** The GitHub repository for this submission must be named with the `cf_ai_` prefix per the guidelines. The local working directory in this checkout is `superset-AI`, but the pushed repo is `cf_ai_superset_dashboard_agent`.

## What it does (example)

User in the chat UI:

> Build a dashboard from `video_game_sales`: total games, top platforms by count, top genres by count.

Agent trace:

```
list_datasets         21 datasets
pick_dataset          id=20 (exact match by table_name)
get_dataset_columns   video_game_sales (11 cols)
plan_charts           3 charts: "Video Game Sales"
create_big_number     Total games (id=150)
create_table_chart    Top platforms (id=151)
create_table_chart    Top genres (id=152)
create_dashboard      Video Game Sales (id=28)
```

Reply: *"Built 'Video Game Sales' with 3 charts on video_game_sales. https://&lt;tunnel&gt;/superset/dashboard/28/"*


## Architecture

```
Browser (chat UI)
   │ POST /api/chat { message, session }
   ▼
Cloudflare Worker (src/index.ts)
   │  routes /api/chat → DO; everything else → ASSETS binding
   ▼
Durable Object: Agent (src/agent.ts)
   │
   ├── list_datasets ─────────────────────────► Superset REST API
   ├── env.AI.run(Llama 3.3, json_schema)       (via Cloudflare Tunnel for local dev)
   │     pick_dataset
   ├── get_dataset_columns ────────────────────►
   ├── env.AI.run(Llama 3.3, json_schema)
   │     plan_charts (with real columns)
   ├── for each chart: create_* ───────────────►
   └── create_dashboard ────────────────────────►
         (POST dashboard, PUT each chart {dashboards:[id]}, PUT position_json)
```

The agent's planning is **grounded** it never plans charts blind. It first fetches the real dataset list and the real column types, then asks Llama to plan against those. A deterministic `sanitizeChart` step is the final safety net: if the LLM still picks a non-existent column or attempts `SUM` on a `VARCHAR`, sanitization falls back to `COUNT(*)`.

## Repo layout

```
.
├── README.md                # this file
├── PROMPTS.md               # AI prompts used during development
├── CLAUDE.md                # project notes / decisions log
├── .gitignore
└── app/                     # the Cloudflare Worker
    ├── package.json
    ├── wrangler.toml        # Worker manifest: AI, Durable Object, [assets] bindings
    ├── tsconfig.json
    ├── public/
    │   └── index.html       # chat UI (static, served via ASSETS)
    └── src/
        ├── index.ts         # Worker entry — routes /api/chat to DO, else ASSETS
        ├── agent.ts         # DO: pick_dataset → get_columns → plan_charts → execute
        ├── superset.ts      # Superset REST client (login + CSRF + chart/dashboard CRUD)
        └── tools.ts         # tool implementations + viz config builders
```

## Running it locally

### Prerequisites

- macOS or Linux
- **Docker Desktop** (for Apache Superset)
- **Node.js 20+** (`brew install node` on macOS)
- **cloudflared** (`brew install cloudflared` — the Cloudflare Tunnel client)
- A Cloudflare account (free tier is fine) — `npx wrangler login` once

### 1. Boot Apache Superset

You need a running Superset to point the agent at. The easiest path is the upstream `apache/superset` Docker Compose stack — it ships with example datasets pre-loaded, so you can test the agent immediately without any data setup.

```bash
git clone https://github.com/apache/superset.git
cd superset
docker compose -f docker-compose-non-dev.yml up -d
```

Wait until `curl http://localhost:8088/health` returns `OK`. The init container creates the default `admin` / `admin` user automatically.

### 2. Expose Superset to Cloudflare via Tunnel

Workers can't reach `localhost`. A Cloudflare Tunnel proxies the Worker's traffic to your local Superset. Open a separate terminal:

```bash
cloudflared tunnel --url http://localhost:8088
```

Look for a line like:

```
Your quick Tunnel has been created! Visit it at:
https://some-random-words.trycloudflare.com
```

Copy that URL.

### 3. Configure the Worker

```bash
cd app
npm install
```

In `app/.dev.vars` put:

```
SUPERSET_URL="https://<YOUR-URL>.trycloudflare.com"
SUPERSET_USERNAME="USERNAME"
SUPERSET_PASSWORD="PWD"
```

Generate the typed `Env` interface so TypeScript knows about the bindings + secrets:

```bash
npx wrangler types
```

### 4. Start the Worker

In another terminal:

```bash
cd app
npm run dev
```

Wait for `Ready on http://localhost:8787`.

### 5. Try it

Open `http://localhost:8787/` in a browser. Try a prompt:

```
Build a dashboard from video_game_sales: total games, top platforms by count, top genres by count.
```

Click the dashboard URL when the agent replies.

### Useful commands

```bash
curl http://localhost:8787/api/health                       # Worker health
curl https://<tunnel>.trycloudflare.com/health              # Superset via tunnel → "OK"
tail -f /tmp/wrangler-dev.log /tmp/cloudflared.log          # logs (if started in background)
```

### Shutting down

```bash
# Ctrl+C wrangler dev and cloudflared in their terminals, then:
cd superset && docker compose -f docker-compose-non-dev.yml down
```

`docker compose down` keeps Superset's volumes — your dashboards survive the next boot. Add `-v` to wipe everything.

## Deploying to Cloudflare

The local setup is enough to satisfy the "run it locally" part of the assignment. To deploy:

1. Replace the local quick tunnel with a **named Cloudflare Tunnel** so the URL is stable, OR point `SUPERSET_URL` at a Superset instance you've deployed somewhere public.
2. Set production secrets:
   ```bash
   npx wrangler secret put SUPERSET_URL
   npx wrangler secret put SUPERSET_USERNAME
   npx wrangler secret put SUPERSET_PASSWORD
   ```
3. Deploy:
   ```bash
   npx wrangler deploy
   ```

## Design decisions worth knowing

- **Two LLM calls per turn, not one.** The agent calls Llama once to pick the dataset (knows the real list), then again to plan the charts (knows the real columns + types). Latency is ~10–15s per dashboard, but this eliminates column hallucination — the model never invents column names that don't exist.
- **Structured outputs, not tool calling.** Workers AI's deployed Llama models do not reliably emit `tool_calls` on multi-step planning tasks. Using `response_format: json_schema` to force structured plans, then dispatching deterministically in code, is more reliable than the conventional tool-calling agent loop. Details in `conversation-log.md`.
- **`sanitizeChart` as a safety net.** Even with grounded planning, the LLM occasionally drifts. The deterministic `sanitizeChart` validates column existence and numeric types, falling back to `COUNT(*)` rather than letting a bad chart reach Superset.
- **Chart-to-dashboard membership requires explicit `PUT`.** Superset's `position_json` only describes layout; you also have to PUT each chart with `{dashboards: [dashboardId]}` to add it to the dashboard's slice list. Missing this gives empty chart containers.
- **Metric format matters.** Adhoc `SIMPLE` metrics with bare `column_name` fail Superset's SQLAlchemy compilation. The agent uses the saved metric `"count"` for `COUNT(*)` and SQL adhoc (`{expressionType:"SQL", sqlExpression:"SUM(num)"}`) for everything else.


## AI-assisted development

This project was built with substantial AI assistance. The prompts I used during development are listed in `PROMPTS.md`.
