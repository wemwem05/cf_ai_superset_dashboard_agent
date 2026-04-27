# AI Prompts Used

Prompts I used while building this project, grouped by what they helped me with. The backend (Superset REST client, agent loop, structured-output planning) was mostly hand-written. I leaned on the AI for Cloudflare-specific patterns I hadn't used before, frontend polish, and a few targeted debugging questions where the docs were thin.

---

## Cloudflare platform questions

Things I needed to confirm before committing to a particular shape.

> Show me a minimal `wrangler.toml` that declares 1. the Workers AI binding, 2. a Durable Object class with SQLite-backed storage, and 3. an `[assets]` binding serving from `./public`. No env-specific stuff. I want to start from the smallest possible config and grow it.

> What's the migrations entry I need for a brand-new Durable Object class on the SQLite backend? I want the free-tier-friendly variant, not the legacy KV-backed one.

> Explain `idFromName(s)` vs `newUniqueId()` on a `DurableObjectNamespace`. I want one DO instance per chat session keyed by a session string the client provides — `idFromName` is right, yes? Confirm and explain why.

> On Workers AI, does `@cf/meta/llama-3.3-70b-instruct-fp8-fast` support `response_format: { type: "json_schema", json_schema: ... }`? Show me a `env.AI.run(...)` call that uses it.

> I'm getting `AI bindings always access remote resources` warning under `wrangler dev`. Is there a way to mock Workers AI locally, or do I just live with the dev-time charges? (Live with it is fine — just want to know.)

> `wrangler types` regenerates `worker-configuration.d.ts` from `wrangler.toml` and `.dev.vars`. After I rename a key in `.dev.vars`, do I need to re-run it? What's the smallest reproducible loop here.

> I want to serve my chat HTML from the same Worker as my API routes (`/api/*`). What's the cleanest pattern using the `[assets]` binding — the path-routing logic in the `fetch` handler?

> Quick sanity: Workers can't reach `localhost`. For development I want my Worker to talk to a Superset running on `localhost:8088`. Cloudflare Tunnel is the canonical answer, right? Walk me through the quick-tunnel option and what's ephemeral about it.

---

## Frontend / UI polish

This was the part I leaned on AI most. I'm comfortable with vanilla JS and CSS but slow at it; the AI was much faster at producing presentable dark-themed UI scaffolding.

> Generate a JS chat UI (no framework). Single HTML file. Requirements:
> - dark theme, GitHub-dark-ish palette via CSS variables
> - scrollable message log
> - fixed bottom input bar with a send button
> - `fetch` POST to `/api/chat?session=<random>` with `{message}` body
> - render the JSON response: render `reply` as the agent message body, and if `steps[]` is present render each step as a checklist item with green ✓ or red ✗

> Add a "thinking..." placeholder agent message that renders immediately on submit and gets replaced when the real response arrives. Disable the send button while in flight. Re-focus the input field after the response.

> When the agent's response includes a `dashboardUrl` field, render it as a callout card under the message — subtle accent-colored left border, a clickable link with target `_blank`. Should stand out without being noisy.

> Fix: my message log doesn't auto-scroll to bottom when a new message is added. The container is `overflow-y: auto` and has a fixed height. Just need a one-liner to scroll to bottom after appending.

> Help me with a CSS gradient that fades the bottom of the chat log behind the fixed input bar so messages appear to fade out rather than abruptly disappear. Pure CSS, no JS.

> Generate a small CSS palette of about six variables for a developer-tools dark theme: bg, panel, border, text, muted, accent, ok, err. I want something that reads well at default font size and doesn't strain the eyes.

> The chat input bar is `position: fixed; bottom: 0`. On mobile the iOS keyboard pushes content under it. What's the right viewport / safe-area handling?

---

## Workers AI behavior — what I learned the hard way

> I tried function calling on `@cf/meta/llama-3.3-70b-instruct-fp8-fast` with the standard `tools: [{ name, description, parameters }]` shape. It always emits a generic refusal in `response` and zero `tool_calls`. Same with the OpenAI-nested `{ type: "function", function: {...} }` shape. Are there Workers AI models that reliably emit structured `tool_calls`, and which?

> Same as above but on `@hf/nousresearch/hermes-2-pro-mistral-7b`: it emits one valid `tool_calls` entry on the first turn, then on subsequent turns it generates the next tool call as JSON inside the assistant `response` text instead of using the structured `tool_calls` field. Is this a known limitation? Should I switch to a different agent loop pattern, or use `runWithTools` from `@cloudflare/ai-utils`?

> Given those limitations, would you recommend `response_format: json_schema` (structured output, single planning call) over a tool-calling loop for a multi-step agent on Workers AI? My priority is reliability over flexibility — I'm planning then executing deterministically.

---

## Superset REST API — three issues that cost me hours

> I'm saving charts via `POST /api/v1/chart/` with a metric like `{ "expressionType": "SIMPLE", "column": null, "aggregate": "COUNT", "label": "COUNT(*)" }` for COUNT(*). The save succeeds but rendering the chart returns `Cannot compile Column object until its 'name' is assigned`. What's the right metric format for COUNT(*) on Superset's REST API?

> Same shape but for `SUM(num)` on a numeric column: `{ "expressionType": "SIMPLE", "column": { "column_name": "num" }, "aggregate": "SUM", ... }`. Save succeeds, render fails the same way. Do I need to pass the full column dict (with `id`, `type`, etc.) or is there a simpler universal form? I noticed example dashboards use string saved-metric references like `"sum__num"` — is the SQL adhoc form (`{ expressionType: "SQL", sqlExpression: "SUM(num)" }`) safer cross-dataset?

> I create a dashboard via `POST /api/v1/dashboard/` (returns id), then `PUT /api/v1/dashboard/{id}` with a `position_json` that references chart ids in CHART components. The dashboard renders but each container shows "no chart definition associated with this component, could it have been deleted?" The chart ids are real and saved. What field am I missing? (I suspect a many-to-many association that `position_json` doesn't write to.)

> Confirm Superset's auth flow for the REST API: `POST /api/v1/security/login` with `{username, password, provider:"db", refresh:true}` returns `{access_token, refresh_token}` (JWT). Then `GET /api/v1/security/csrf_token/` with `Authorization: Bearer <jwt>` returns `{result: <csrf>}` AND a `Set-Cookie: session=...`. For mutating requests I send `Authorization: Bearer`, `X-CSRFToken: <csrf>`, AND the `session` cookie back. Anything I'm missing?

---

## Build / debugging

> `pkill -f "wrangler dev"` doesn't seem to kill anything — I see no output and the processes still appear in `ps`. What's `pkill`'s exit code semantics, and is there a way to tell whether it actually matched? (Edit: figured it out — `pkill` is silent on success and `-9` is needed for stuck/stopped processes.)

> Cold start the next day: cloudflared was up, the URL was new, but DNS for the new tunnel hostname returns NXDOMAIN from my home router (`192.168.1.1`) while resolving fine from `8.8.8.8`. Cloudflare's log warns "it may take some time to be reachable." Can I force my router to clear that cache, or is the easier path to kill `cloudflared` and start a new tunnel with a different random hostname?

> Defensive coding question: what's the right place to `.trim()` the values coming out of `.dev.vars` so trailing whitespace in the file doesn't break URL construction? Constructor of the API client, or sanitize at the binding read site?

---

## Architecture / agent design

> My current planner is "blind" — the LLM emits the chart plan from just the user message and the system prompt, then deterministic code fetches the dataset list and column types and runs `sanitizeChart` to fix bad column references. Result: the model hallucinates column names like `life_expectancy` when the real column is `SP_DYN_LE00_IN`. Sanitization can fall back to COUNT(*) but can't recover the user's actual intent. What's the right refactor — feed the columns to the LLM before planning?

> If I go with "list datasets first, pick dataset, fetch columns, then plan with columns visible" — that's two LLM calls instead of one. Roughly doubles latency. Worth it? Or is a single planning call with a "review pass" cheaper. I'm leaning toward two grounded calls (cleaner architecture).

> When `list_datasets({name_contains: q})` returns multiple matches, picking `matches[0]` is fragile. What's a good scoring function for "best match" — exact > prefix > suffix > substring, with a length-difference penalty? Sketch the logic.

---

## Notes

I tried Llama 3.1 8B, Llama 3 8B, Hermes-2-Pro-Mistral-7B, and Mistral-Small-3.1-24B before settling on Llama 3.3 70B with structured outputs. 
