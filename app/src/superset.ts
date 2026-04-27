export interface DatasetSummary {
  id: number;
  table_name: string;
  database: string;
}

export interface DatasetDetail {
  id: number;
  table_name: string;
  columns: { name: string; type: string }[];
  metrics: { metric_name: string; expression: string }[];
}

export interface CreatedChart {
  id: number;
  url: string;
}

export interface CreatedDashboard {
  id: number;
  url: string;
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class SupersetClient {
  private jwt: string | null = null;
  private csrf: string | null = null;
  private cookie: string | null = null;

  constructor(
    private baseUrl: string,
    private username: string,
    private password: string,
  ) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.username = username.trim();
    this.password = password.trim();
  }

  private async login(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v1/security/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: this.username,
        password: this.password,
        provider: "db",
        refresh: true,
      }),
    });
    if (!res.ok) {
      throw new Error(`Superset login failed: ${res.status} ${await res.text()}`);
    }
    const j = (await res.json()) as { access_token: string };
    this.jwt = j.access_token;
    this.csrf = null;
    this.cookie = null;
  }

  private async ensureCsrf(): Promise<void> {
    if (this.csrf && this.cookie) return;
    if (!this.jwt) await this.login();
    const res = await fetch(`${this.baseUrl}/api/v1/security/csrf_token/`, {
      headers: { Authorization: `Bearer ${this.jwt}` },
    });
    if (!res.ok) {
      throw new Error(`Superset csrf_token failed: ${res.status} ${await res.text()}`);
    }
    const j = (await res.json()) as { result: string };
    this.csrf = j.result;
    const setCookie = res.headers.get("set-cookie") ?? "";
    const m = /session=([^;]+)/.exec(setCookie);
    this.cookie = m ? `session=${m[1]}` : null;
  }

  private async send(path: string, init: RequestInit, retried = false): Promise<Response> {
    if (!this.jwt) await this.login();
    const method = (init.method ?? "GET").toUpperCase();
    const isMutation = MUTATING.has(method);
    if (isMutation) await this.ensureCsrf();

    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.jwt}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (isMutation) {
      headers.set("X-CSRFToken", this.csrf!);
      if (this.cookie) headers.set("Cookie", this.cookie);
    }

    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    if (res.status === 401 && !retried) {
      this.jwt = null;
      this.csrf = null;
      this.cookie = null;
      return this.send(path, init, true);
    }
    return res;
  }

  async request<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.send(path, init);
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Superset ${init.method ?? "GET"} ${path} → ${res.status}: ${body.slice(0, 500)}`);
    }
    return res.json() as Promise<T>;
  }

  async listDatasets(): Promise<DatasetSummary[]> {
    const j = await this.request<{ result: any[] }>(`/api/v1/dataset/?q=(page_size:100)`);
    return j.result.map((r) => ({
      id: r.id,
      table_name: r.table_name,
      database: r.database?.database_name ?? "",
    }));
  }

  async getDataset(id: number): Promise<DatasetDetail> {
    const j = await this.request<{ result: any }>(`/api/v1/dataset/${id}`);
    const r = j.result;
    return {
      id: r.id,
      table_name: r.table_name,
      columns: (r.columns ?? []).map((c: any) => ({
        name: c.column_name,
        type: c.type ?? "UNKNOWN",
      })),
      metrics: (r.metrics ?? []).map((m: any) => ({
        metric_name: m.metric_name,
        expression: m.expression,
      })),
    };
  }

  async createChart(input: {
    sliceName: string;
    vizType: string;
    datasetId: number;
    params: Record<string, unknown>;
    queryContext: Record<string, unknown>;
  }): Promise<CreatedChart> {
    const j = await this.request<{ id: number }>(`/api/v1/chart/`, {
      method: "POST",
      body: JSON.stringify({
        slice_name: input.sliceName,
        viz_type: input.vizType,
        datasource_id: input.datasetId,
        datasource_type: "table",
        params: JSON.stringify(input.params),
        query_context: JSON.stringify(input.queryContext),
      }),
    });
    return {
      id: j.id,
      url: `${this.baseUrl}/explore/?slice_id=${j.id}`,
    };
  }

  async createDashboard(input: {
    title: string;
    chartIds: number[];
  }): Promise<CreatedDashboard> {
    const created = await this.request<{ id: number }>(`/api/v1/dashboard/`, {
      method: "POST",
      body: JSON.stringify({
        dashboard_title: input.title,
        published: true,
      }),
    });

    for (const chartId of input.chartIds) {
      await this.request(`/api/v1/chart/${chartId}`, {
        method: "PUT",
        body: JSON.stringify({ dashboards: [created.id] }),
      });
    }

    if (input.chartIds.length > 0) {
      const positionJson = buildPositionJson(input.chartIds);
      await this.request(`/api/v1/dashboard/${created.id}`, {
        method: "PUT",
        body: JSON.stringify({
          position_json: JSON.stringify(positionJson),
        }),
      });
    }

    return {
      id: created.id,
      url: `${this.baseUrl}/superset/dashboard/${created.id}/`,
    };
  }
}

function buildPositionJson(chartIds: number[]): Record<string, unknown> {
  const layout: Record<string, any> = {
    DASHBOARD_VERSION_KEY: "v2",
    ROOT_ID: { type: "ROOT", id: "ROOT_ID", children: ["GRID_ID"] },
    GRID_ID: { type: "GRID", id: "GRID_ID", children: [], parents: ["ROOT_ID"] },
  };
  chartIds.forEach((chartId, i) => {
    const rowId = `ROW-${i}`;
    const chartCompId = `CHART-${chartId}`;
    layout[rowId] = {
      type: "ROW",
      id: rowId,
      children: [chartCompId],
      meta: { background: "BACKGROUND_TRANSPARENT" },
      parents: ["ROOT_ID", "GRID_ID"],
    };
    layout[chartCompId] = {
      type: "CHART",
      id: chartCompId,
      children: [],
      meta: { chartId, width: 12, height: 50 },
      parents: ["ROOT_ID", "GRID_ID", rowId],
    };
    layout.GRID_ID.children.push(rowId);
  });
  return layout;
}
