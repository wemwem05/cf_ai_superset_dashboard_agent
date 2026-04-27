import { SupersetClient } from "./superset";

export type Aggregate = "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";

export const toolDefinitions = [
  {
    name: "list_datasets",
    description: "Find datasets in Superset. Always call this first when the user asks to build a dashboard. If they named a dataset, pass its name (or part of it) as name_contains so you only see the relevant match.",
    parameters: {
      type: "object",
      properties: {
        name_contains: {
          type: "string",
          description: "Substring filter on table_name (case-insensitive). Highly recommended.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_dataset_columns",
    description: "Inspect a dataset to see its columns and types. Call this before creating any chart so you only reference real column names.",
    parameters: {
      type: "object",
      properties: {
        dataset_id: { type: "integer", description: "Dataset id from list_datasets" },
      },
      required: ["dataset_id"],
    },
  },
  {
    name: "create_table_chart",
    description: "Create a table chart that groups by one or more columns and aggregates a metric. Returns the chart id.",
    parameters: {
      type: "object",
      properties: {
        dataset_id: { type: "integer" },
        name: { type: "string", description: "Display name for the chart" },
        group_by: { type: "array", items: { type: "string" }, description: "Columns to group by" },
        metric_column: { type: "string", description: 'Column to aggregate. Use "*" for COUNT(*).' },
        aggregate: { type: "string", enum: ["COUNT", "SUM", "AVG", "MIN", "MAX"] },
        row_limit: { type: "integer" },
      },
      required: ["dataset_id", "name", "group_by", "metric_column", "aggregate"],
    },
  },
  {
    name: "create_big_number",
    description: "Create a single big-number chart showing one aggregated metric.",
    parameters: {
      type: "object",
      properties: {
        dataset_id: { type: "integer" },
        name: { type: "string" },
        metric_column: { type: "string", description: 'Column to aggregate. Use "*" for COUNT(*).' },
        aggregate: { type: "string", enum: ["COUNT", "SUM", "AVG", "MIN", "MAX"] },
      },
      required: ["dataset_id", "name", "metric_column", "aggregate"],
    },
  },
  {
    name: "create_bar_chart",
    description: "Create a bar chart with one categorical x-axis and one aggregated metric.",
    parameters: {
      type: "object",
      properties: {
        dataset_id: { type: "integer" },
        name: { type: "string" },
        x_axis: { type: "string", description: "Categorical column for the x-axis" },
        metric_column: { type: "string", description: 'Column to aggregate. Use "*" for COUNT(*).' },
        aggregate: { type: "string", enum: ["COUNT", "SUM", "AVG", "MIN", "MAX"] },
        row_limit: { type: "integer" },
      },
      required: ["dataset_id", "name", "x_axis", "metric_column", "aggregate"],
    },
  },
  {
    name: "create_dashboard",
    description: "Assemble previously-created charts into a dashboard. Returns a URL the user can open. Call this LAST.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        chart_ids: { type: "array", items: { type: "integer" }, minItems: 1 },
      },
      required: ["title", "chart_ids"],
    },
  },
] as const;

type MetricRef =
  | string
  | {
      expressionType: "SQL";
      sqlExpression: string;
      label: string;
      optionName: string;
    };

function buildMetric(column: string, aggregate: Aggregate): MetricRef {
  const isStar = !column || column === "*";
  if (isStar) return "count";
  const sql = `${aggregate}(${column})`;
  return {
    expressionType: "SQL",
    sqlExpression: sql,
    label: sql,
    optionName: `metric_${sql}`,
  };
}

function tableConfig(args: {
  datasetId: number;
  groupBy: string[];
  metricColumn: string;
  aggregate: Aggregate;
  rowLimit: number;
}) {
  const metric = buildMetric(args.metricColumn, args.aggregate);
  const params = {
    datasource: `${args.datasetId}__table`,
    viz_type: "table",
    query_mode: "aggregate",
    groupby: args.groupBy,
    metrics: [metric],
    adhoc_filters: [],
    row_limit: args.rowLimit,
    order_desc: true,
    server_pagination: false,
  };
  const queryContext = {
    datasource: { id: args.datasetId, type: "table" },
    force: false,
    queries: [
      {
        filters: [],
        metrics: [metric],
        groupby: args.groupBy,
        row_limit: args.rowLimit,
        orderby: [[metric, false]],
      },
    ],
    result_format: "json",
    result_type: "full",
  };
  return { params, queryContext };
}

function bigNumberConfig(args: {
  datasetId: number;
  metricColumn: string;
  aggregate: Aggregate;
}) {
  const metric = buildMetric(args.metricColumn, args.aggregate);
  const params = {
    datasource: `${args.datasetId}__table`,
    viz_type: "big_number_total",
    metric,
    adhoc_filters: [],
    header_font_size: 0.4,
    subheader_font_size: 0.15,
  };
  const queryContext = {
    datasource: { id: args.datasetId, type: "table" },
    force: false,
    queries: [{ filters: [], metrics: [metric], row_limit: 1 }],
    result_format: "json",
    result_type: "full",
  };
  return { params, queryContext };
}

function barConfig(args: {
  datasetId: number;
  xAxis: string;
  metricColumn: string;
  aggregate: Aggregate;
  rowLimit: number;
}) {
  const metric = buildMetric(args.metricColumn, args.aggregate);
  const params = {
    datasource: `${args.datasetId}__table`,
    viz_type: "echarts_timeseries_bar",
    x_axis: args.xAxis,
    groupby: [],
    metrics: [metric],
    adhoc_filters: [],
    row_limit: args.rowLimit,
    order_desc: true,
    show_value: true,
  };
  const queryContext = {
    datasource: { id: args.datasetId, type: "table" },
    force: false,
    queries: [
      {
        filters: [],
        metrics: [metric],
        columns: [args.xAxis],
        row_limit: args.rowLimit,
        orderby: [[metric, false]],
      },
    ],
    result_format: "json",
    result_type: "full",
  };
  return { params, queryContext };
}

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export async function executeTool(
  name: string,
  args: Record<string, any>,
  client: SupersetClient,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "list_datasets": {
        const all = await client.listDatasets();
        const q = (args.name_contains ?? "").toString().toLowerCase().trim();
        const filtered = q
          ? all.filter((d) => d.table_name.toLowerCase().includes(q))
          : all;
        return { ok: true, data: filtered };
      }
      case "get_dataset_columns": {
        const d = await client.getDataset(args.dataset_id);
        return {
          ok: true,
          data: { id: d.id, table_name: d.table_name, columns: d.columns, metrics: d.metrics },
        };
      }
      case "create_table_chart": {
        const { params, queryContext } = tableConfig({
          datasetId: args.dataset_id,
          groupBy: args.group_by,
          metricColumn: args.metric_column,
          aggregate: args.aggregate,
          rowLimit: args.row_limit ?? 100,
        });
        const c = await client.createChart({
          sliceName: args.name,
          vizType: "table",
          datasetId: args.dataset_id,
          params,
          queryContext,
        });
        return { ok: true, data: c };
      }
      case "create_big_number": {
        const { params, queryContext } = bigNumberConfig({
          datasetId: args.dataset_id,
          metricColumn: args.metric_column,
          aggregate: args.aggregate,
        });
        const c = await client.createChart({
          sliceName: args.name,
          vizType: "big_number_total",
          datasetId: args.dataset_id,
          params,
          queryContext,
        });
        return { ok: true, data: c };
      }
      case "create_bar_chart": {
        const { params, queryContext } = barConfig({
          datasetId: args.dataset_id,
          xAxis: args.x_axis,
          metricColumn: args.metric_column,
          aggregate: args.aggregate,
          rowLimit: args.row_limit ?? 50,
        });
        const c = await client.createChart({
          sliceName: args.name,
          vizType: "echarts_timeseries_bar",
          datasetId: args.dataset_id,
          params,
          queryContext,
        });
        return { ok: true, data: c };
      }
      case "create_dashboard": {
        const d = await client.createDashboard({
          title: args.title,
          chartIds: args.chart_ids,
        });
        return { ok: true, data: d };
      }
      default:
        return { ok: false, error: `unknown tool: ${name}` };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
