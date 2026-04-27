export { Agent } from "./agent";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, ts: Date.now() });
    }

    if (url.pathname.startsWith("/api/chat")) {
      const sessionId = url.searchParams.get("session") ?? "default";
      const id = env.AGENT.idFromName(sessionId);
      const stub = env.AGENT.get(id);
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
