import { DurableObject } from "cloudflare:workers";
import { SupersetClient } from "./superset";
import { executeTool } from "./tools";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const PICK_DATASET_PROMPT = `You are choosing a Superset dataset for the user's dashboard request.

You will receive the user's request and a numbered list of datasets (id + table_name).
Pick the single dataset_id that best matches the user's intent.

Rules:
- If the user names a dataset, pick the exact match by table_name.
- If the user describes a topic, pick the dataset whose table_name most closely fits the topic.
- Prefer specific matches: "video_game_sales" over "international_sales" when the user says "video games".
- Output ONLY the JSON {dataset_id, reason}.`;

const PLAN_CHARTS_PROMPT = `You are planning Superset charts for the user on a specific dataset whose real columns are listed.

You will receive:
- the user's original request
- the dataset name
- the full list of columns with their types (e.g. "num (BIGINT)", "name (VARCHAR)")

Rules:
- Use ONLY columns that appear in the columns list. Never invent column names.
- For "count", "how many", "total <thing>", "number of <thing>" use aggregate=COUNT with metric_column="*".
- Use SUM/AVG/MIN/MAX ONLY on numeric columns. Numeric types are: INT, INTEGER, BIGINT, SMALLINT, TINYINT, FLOAT, DOUBLE, REAL, DECIMAL, NUMERIC.
- If a column is not numeric (VARCHAR, TEXT, TIMESTAMP, etc.), do not SUM or AVG it.
- Pick 2 to 4 charts that together answer the request.
- Chart types: big_number (single KPI), table (groupby + metric), bar (one categorical x_axis + metric).
- For type=table you MUST include group_by (use real column names).
- For type=bar you MUST include x_axis (a real column name).
- Keep chart names short (<=40 chars).

EXAMPLES:

User: "Total games, top platforms, top genres."
Dataset: video_game_sales
Columns: name (VARCHAR), platform (VARCHAR), year (BIGINT), genre (VARCHAR), publisher (VARCHAR), na_sales (DOUBLE), eu_sales (DOUBLE), jp_sales (DOUBLE), other_sales (DOUBLE), global_sales (DOUBLE), rank (BIGINT)
Plan:
{
  "title": "Video Game Sales",
  "charts": [
    {"type": "big_number", "name": "Total games", "metric_column": "*", "aggregate": "COUNT"},
    {"type": "table", "name": "Top platforms", "group_by": ["platform"], "metric_column": "*", "aggregate": "COUNT", "row_limit": 10},
    {"type": "table", "name": "Top genres", "group_by": ["genre"], "metric_column": "*", "aggregate": "COUNT", "row_limit": 10}
  ]
}

User: "Total births, top 10 names, breakdown by gender."
Dataset: birth_names
Columns: ds (TIMESTAMP), gender (VARCHAR), name (VARCHAR), num (BIGINT), state (VARCHAR), num_boys (BIGINT), num_girls (BIGINT), num_california (BIGINT)
Plan:
{
  "title": "Births Overview",
  "charts": [
    {"type": "big_number", "name": "Total births", "metric_column": "num", "aggregate": "SUM"},
    {"type": "table", "name": "Top 10 names", "group_by": ["name"], "metric_column": "num", "aggregate": "SUM", "row_limit": 10},
    {"type": "bar", "name": "Births by gender", "x_axis": "gender", "metric_column": "num", "aggregate": "SUM"}
  ]
}

End of examples. Output ONLY the JSON plan.`;

const DATASET_PICK_SCHEMA = {
  type: "object",
  properties: {
    dataset_id: { type: "integer" },
    reason: { type: "string" },
  },
  required: ["dataset_id"],
};

const PLAN_CHARTS_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    charts: {
      type: "array",
      minItems: 1,
      maxItems: 6,
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["big_number", "table", "bar"] },
          name: { type: "string" },
          group_by: { type: "array", items: { type: "string" } },
          x_axis: { type: "string" },
          metric_column: { type: "string" },
          aggregate: { type: "string", enum: ["COUNT", "SUM", "AVG", "MIN", "MAX"] },
          row_limit: { type: "integer" },
        },
        required: ["type", "name", "metric_column", "aggregate"],
      },
    },
  },
  required: ["title", "charts"],
};

interface DatasetPick {
  dataset_id: number;
  reason?: string;
}

interface ChartPlan {
  title: string;
  charts: PlannedChart[];
}

interface PlannedChart {
  type: "big_number" | "table" | "bar";
  name: string;
  group_by?: string[];
  x_axis?: string;
  metric_column: string;
  aggregate: "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";
  row_limit?: number;
}

interface DatasetSummary {
  id: number;
  table_name: string;
  database: string;
}

interface ColumnInfo {
  name: string;
  type: string;
}

interface Step {
  tool: string;
  ok: boolean;
  summary: string;
}

export class Agent extends DurableObject<Env> {
  private superset: SupersetClient | null = null;

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    const { message } = (await request.json()) as { message: string };
    const reply = await this.runTurn(message);
    return Response.json(reply);
  }

  private getClient(): SupersetClient {
    if (!this.superset) {
      this.superset = new SupersetClient(
        this.env.SUPERSET_URL,
        this.env.SUPERSET_USERNAME,
        this.env.SUPERSET_PASSWORD,
      );
    }
    return this.superset;
  }

  private async loadHistory(): Promise<{ role: string; content: string }[]> {
    return (await this.ctx.storage.get<{ role: string; content: string }[]>("history")) ?? [];
  }

  private async saveHistory(history: { role: string; content: string }[]): Promise<void> {
    await this.ctx.storage.put("history", history);
  }

  private async runTurn(userMessage: string): Promise<{
    reply: string;
    steps: Step[];
    dashboardUrl?: string;
  }> {
    const history = await this.loadHistory();
    history.push({ role: "user", content: userMessage });

    const steps: Step[] = [];
    const client = this.getClient();
    const finish = async (reply: string, dashboardUrl?: string) => {
      history.push({ role: "assistant", content: reply });
      await this.saveHistory(history);
      return { reply, steps, dashboardUrl };
    };

    // Step 1: full dataset list (no LLM yet)
    const datasetsResult = await executeTool("list_datasets", {}, client);
    steps.push({
      tool: "list_datasets",
      ok: datasetsResult.ok,
      summary: datasetsResult.ok
        ? `${(datasetsResult.data as any[]).length} datasets`
        : `error: ${datasetsResult.error}`,
    });
    if (!datasetsResult.ok) return finish(`Failed to list datasets: ${datasetsResult.error}`);
    const datasets = datasetsResult.data as DatasetSummary[];
    if (datasets.length === 0) return finish("No datasets available in Superset.");

    // Step 2: LLM picks the dataset
    let pick: DatasetPick;
    try {
      pick = await this.pickDataset(userMessage, datasets);
      steps.push({ tool: "pick_dataset", ok: true, summary: `id=${pick.dataset_id}${pick.reason ? ` (${pick.reason})` : ""}` });
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      steps.push({ tool: "pick_dataset", ok: false, summary: `error: ${err}` });
      return finish(`I couldn't pick a dataset: ${err}`);
    }
    const dataset = datasets.find((d) => d.id === pick.dataset_id);
    if (!dataset) {
      steps.push({ tool: "pick_dataset", ok: false, summary: `id ${pick.dataset_id} not in list` });
      return finish(`The model picked dataset id ${pick.dataset_id}, which isn't in the list.`);
    }

    // Step 3: get real columns
    const colsResult = await executeTool("get_dataset_columns", { dataset_id: dataset.id }, client);
    steps.push({
      tool: "get_dataset_columns",
      ok: colsResult.ok,
      summary: colsResult.ok ? `${dataset.table_name} (${(colsResult.data as any).columns.length} cols)` : "error",
    });
    if (!colsResult.ok) return finish(`Failed to load columns for ${dataset.table_name}.`);
    const columns = (colsResult.data as any).columns as ColumnInfo[];

    // Step 4: LLM plans charts knowing the real columns
    let plan: ChartPlan;
    try {
      plan = await this.planCharts(userMessage, dataset, columns);
      steps.push({ tool: "plan_charts", ok: true, summary: `${plan.charts.length} charts: "${plan.title}"` });
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      steps.push({ tool: "plan_charts", ok: false, summary: `error: ${err}` });
      return finish(`I couldn't plan the charts: ${err}`);
    }

    // Step 5: create each chart
    const chartIds: number[] = [];
    for (const c of plan.charts) {
      const sanitized = sanitizeChart(c, columns);
      const toolName =
        sanitized.type === "big_number"
          ? "create_big_number"
          : sanitized.type === "bar"
          ? "create_bar_chart"
          : "create_table_chart";
      const args = buildChartArgs(sanitized, dataset.id);
      const result = await executeTool(toolName, args, client);
      steps.push({
        tool: toolName,
        ok: result.ok,
        summary: result.ok ? `${sanitized.name} (id=${(result.data as any).id})` : `error: ${result.error}`,
      });
      if (result.ok) chartIds.push((result.data as any).id);
    }

    if (chartIds.length === 0) {
      return finish("Couldn't create any charts. See steps for errors.");
    }

    // Step 6: assemble dashboard
    const dashResult = await executeTool(
      "create_dashboard",
      { title: plan.title, chart_ids: chartIds },
      client,
    );
    steps.push({
      tool: "create_dashboard",
      ok: dashResult.ok,
      summary: dashResult.ok
        ? `${plan.title} (id=${(dashResult.data as any).id})`
        : `error: ${dashResult.error}`,
    });
    if (!dashResult.ok) {
      return finish(`Created ${chartIds.length} charts but the dashboard step failed.`);
    }
    const dashboardUrl = (dashResult.data as any).url as string;

    return finish(
      `Built "${plan.title}" with ${chartIds.length} chart${chartIds.length === 1 ? "" : "s"} on ${dataset.table_name}. ${dashboardUrl}`,
      dashboardUrl,
    );
  }

  private async pickDataset(userMessage: string, datasets: DatasetSummary[]): Promise<DatasetPick> {
    const list = datasets
      .map((d) => `  ${d.id}: ${d.table_name}`)
      .join("\n");
    const resp = (await this.env.AI.run(MODEL as any, {
      messages: [
        { role: "system", content: PICK_DATASET_PROMPT },
        {
          role: "user",
          content: `User request:\n${userMessage}\n\nAvailable datasets (id: table_name):\n${list}\n\nPick one dataset_id.`,
        },
      ],
      response_format: { type: "json_schema", json_schema: DATASET_PICK_SCHEMA },
    } as any)) as { response?: string | object };
    return parsePlanResponse<DatasetPick>(resp.response, "pickDataset");
  }

  private async planCharts(
    userMessage: string,
    dataset: DatasetSummary,
    columns: ColumnInfo[],
  ): Promise<ChartPlan> {
    const cols = columns.map((c) => `  ${c.name} (${c.type ?? "UNKNOWN"})`).join("\n");
    const resp = (await this.env.AI.run(MODEL as any, {
      messages: [
        { role: "system", content: PLAN_CHARTS_PROMPT },
        {
          role: "user",
          content: `User request:\n${userMessage}\n\nDataset: ${dataset.table_name}\nColumns:\n${cols}\n\nPlan the charts.`,
        },
      ],
      response_format: { type: "json_schema", json_schema: PLAN_CHARTS_SCHEMA },
    } as any)) as { response?: string | object };
    return parsePlanResponse<ChartPlan>(resp.response, "planCharts");
  }
}

function parsePlanResponse<T>(raw: unknown, label: string): T {
  if (raw && typeof raw === "object") return raw as T;
  if (typeof raw === "string") {
    const m = raw.match(/\{[\s\S]*\}/);
    return JSON.parse(m ? m[0] : raw) as T;
  }
  throw new Error(`${label} returned no response`);
}

const NUMERIC_TYPE_SUBSTRINGS = [
  "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT",
  "FLOAT", "DOUBLE", "REAL",
  "DECIMAL", "NUMERIC",
];

function isNumericType(t: string | null | undefined): boolean {
  if (!t) return false;
  const u = t.toUpperCase();
  return NUMERIC_TYPE_SUBSTRINGS.some((n) => u.includes(n));
}

function sanitizeChart(c: PlannedChart, columns: ColumnInfo[]): PlannedChart {
  const out: PlannedChart = { ...c };
  const colByName = new Map(columns.map((col) => [col.name, col]));
  const validNames = new Set(colByName.keys());

  if (out.metric_column !== "*") {
    const col = colByName.get(out.metric_column);
    if (!col) {
      out.metric_column = "*";
      out.aggregate = "COUNT";
    } else if (out.aggregate !== "COUNT" && !isNumericType(col.type)) {
      out.metric_column = "*";
      out.aggregate = "COUNT";
    }
  }

  if (out.group_by) {
    out.group_by = out.group_by.filter((n) => validNames.has(n));
  }
  if (out.type === "table" && (!out.group_by || out.group_by.length === 0)) {
    const first = [...validNames][0];
    out.group_by = first ? [first] : [];
  }
  if (out.type === "bar") {
    if (!out.x_axis || !validNames.has(out.x_axis)) {
      out.x_axis = out.group_by?.[0] ?? [...validNames][0] ?? "";
    }
  }
  return out;
}

function buildChartArgs(c: PlannedChart, datasetId: number): Record<string, any> {
  const base: Record<string, any> = {
    dataset_id: datasetId,
    name: c.name,
    metric_column: c.metric_column,
    aggregate: c.aggregate,
  };
  if (c.type === "table") {
    base.group_by = c.group_by ?? [];
    if (c.row_limit) base.row_limit = c.row_limit;
  } else if (c.type === "bar") {
    base.x_axis = c.x_axis;
    if (c.row_limit) base.row_limit = c.row_limit;
  }
  return base;
}
