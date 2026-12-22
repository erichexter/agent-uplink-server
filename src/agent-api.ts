// Agent routes (spec 3.1, 4.1, 4.5): POST|GET|DELETE /mcp (MCP Streamable HTTP, stateless) and the REST mirror
// /api/v1/*. Agent token with scopes (3.2). The signed download route is exempt from the bearer and from
// local-only: its URL is the credential (4.6 #8).
import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { requireAgent, setAuthLabel, type AgentAuth } from "./auth.ts";
import { isPlainObject, parseJson, readBody } from "./body.ts";
import { sendError, sendJson } from "./http.ts";
import type { AppContext } from "./server.ts";
import { callTool, checkLink, findTool, INSTRUCTIONS, TOOLS, ToolError, type ToolDef, type ToolOutput } from "./tools.ts";
import { SERVER_VERSION } from "./version.ts";
import { AGENT_FILE_RE, agentFileRoute } from "./files.ts";

export const MCP_BODY_LIMIT = 1_048_576;
export const KEEPALIVE_MS = 15_000;
const STATUS: Record<string, number> = { invalid_argument: 400, forbidden: 403, not_found: 404, conflict: 409, rate_limited: 429, internal: 500 };

function toolListing(t: ToolDef) {
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { readOnlyHint: t.readOnly, idempotentHint: t.readOnly },
  };
}

/** A tools/call to a waiting tool with wait_s > 0 answers as SSE (spec 4.1). Everything else is JSON. */
export function isWaitingCall(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => {
    if (!isPlainObject(m) || m.method !== "tools/call" || !isPlainObject(m.params)) return false;
    const t = findTool(String(m.params.name));
    const args = isPlainObject(m.params.arguments) ? m.params.arguments : {};
    return !!t && t.waiting && typeof args.wait_s === "number" && args.wait_s > 0;
  });
}

function errorResult(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: { code, message, ...extra } }) }] };
}

function okResult(out: ToolOutput) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
    { type: "text", text: JSON.stringify(out.json) },
  ];
  if (out.image) content.push({ type: "image", data: out.image.data, mimeType: out.image.mimeType });
  return { content };
}

function buildMcp(ctx: AppContext, agent: AgentAuth): McpServer {
  const server = new McpServer({ name: "uplink", version: ctx.version ?? SERVER_VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  // Only the tools the token's scopes allow (spec 3.2).
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.filter((t) => agent.scopes.includes(t.scope)).map(toolListing),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const t = findTool(request.params.name);
    if (!t) return errorResult("not_found", `no tool ${request.params.name}`);
    const token = request.params._meta?.progressToken;
    let timer: ReturnType<typeof setInterval> | undefined;
    if (t.waiting && token !== undefined) {
      let n = 0;
      timer = setInterval(() => {
        n++;
        void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: n } }).catch(() => {});
      }, KEEPALIVE_MS * (ctx.timeScale ?? 1));
    }
    try {
      return okResult(await callTool(t, request.params.arguments, { ctx, agent, signal: extra.signal }));
    } catch (err) {
      if (err instanceof ToolError) return errorResult(err.code, err.message, err.extra);
      ctx.log("agent", `tool ${t.name} failed: ${(err as Error).name}`);
      return errorResult("internal", "internal error");
    } finally {
      if (timer) clearInterval(timer);
    }
  });
  return server;
}

export async function handleMcp(req: IncomingMessage, res: ServerResponse, ctx: AppContext): Promise<void> {
  const agent = await requireAgent(req, res, ctx.store, null, { localOnly: ctx.config.env.agentRoutesLocalOnly });
  if (!agent) return;
  // Stateless server: no server-to-client stream. In stateless mode the SDK would open an empty SSE stream on GET
  // that never closes, one per connected agent session.
  if (req.method === "GET") {
    req.resume();
    return sendError(res, 405, "method not allowed", { Allow: "POST, DELETE" });
  }
  let body: unknown;
  if (req.method === "POST") {
    const r = await readBody(req, res, MCP_BODY_LIMIT);
    if (!r.ok) return;
    body = parseJson(r.body);
    if (body === undefined) {
      sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
      return;
    }
  }
  const server = buildMcp(ctx, agent);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless: no Mcp-Session-Id (spec 4.1)
    enableJsonResponse: !isWaitingCall(body),
    keepAliveMs: KEEPALIVE_MS * (ctx.timeScale ?? 1),
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

// ---------- REST mirror (spec 4.5) ----------

type RestRoute = { method: string; re: RegExp; tool: string; idParam?: boolean };
const REST: RestRoute[] = [
  { method: "GET", re: /^\/api\/v1\/where$/, tool: "where_is_user" },
  { method: "GET", re: /^\/api\/v1\/context$/, tool: "get_context" },
  { method: "GET", re: /^\/api\/v1\/history$/, tool: "location_history" },
  { method: "POST", re: /^\/api\/v1\/notify$/, tool: "notify_user" },
  { method: "POST", re: /^\/api\/v1\/ask$/, tool: "ask_user" },
  { method: "GET", re: /^\/api\/v1\/answers$/, tool: "get_answers" },
  { method: "GET", re: /^\/api\/v1\/uploads$/, tool: "list_uploads" },
  { method: "GET", re: /^\/api\/v1\/uploads\/([^/]+)$/, tool: "get_upload", idParam: true },
  { method: "POST", re: /^\/api\/v1\/uploads\/([^/]+)\/ack$/, tool: "ack_upload", idParam: true },
  { method: "POST", re: /^\/api\/v1\/heartbeat$/, tool: "heartbeat" },
  { method: "GET", re: /^\/api\/v1\/status$/, tool: "uplink_status" },
  { method: "GET", re: /^\/api\/v1\/asks$/, tool: "get_asks" },
  { method: "POST", re: /^\/api\/v1\/asks\/([^/]+)\/answer$/, tool: "answer_ask", idParam: true },
  { method: "PUT", re: /^\/api\/v1\/context-pack$/, tool: "put_context_pack" },
  { method: "GET", re: /^\/api\/v1\/diagnostics$/, tool: "list_diagnostics" },
  { method: "GET", re: /^\/api\/v1\/diagnostics\/([^/]+)$/, tool: "get_diagnostics", idParam: true },
  { method: "POST", re: /^\/api\/v1\/diagnostics\/([^/]+)\/ack$/, tool: "ack_diagnostics", idParam: true },
];
export const REST_ROUTES = REST;
const CONTENT_RE = /^\/api\/v1\/uploads\/([^/]+)\/content$/;

/** Query string to tool arguments, typed by the tool's JSON schema. Unknown keys stay (the strict schema refuses them). */
export function queryArgs(t: ToolDef, params: URLSearchParams): Record<string, unknown> {
  const props = (t.inputSchema.properties ?? {}) as Record<string, { type?: string }>;
  const out: Record<string, unknown> = {};
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    const type = props[key]?.type;
    const v = all[all.length - 1] as string;
    if (type === "array") out[key] = all.flatMap((x) => x.split(",")).filter((x) => x.length > 0);
    else if (type === "integer") out[key] = /^-?\d+$/.test(v) ? Number(v) : v;
    else if (type === "boolean") out[key] = v === "true" ? true : v === "false" ? false : v;
    else out[key] = v;
  }
  return out;
}

export function isAgentPath(path: string): boolean {
  return path === "/mcp" || path.startsWith("/api/v1/");
}

export async function handleAgentRoute(req: IncomingMessage, res: ServerResponse, ctx: AppContext, path: string, query: URLSearchParams): Promise<void> {
  if (path === "/mcp") {
    if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) {
      req.resume();
      return sendError(res, 405, "method not allowed");
    }
    return handleMcp(req, res, ctx);
  }
  const fm = AGENT_FILE_RE.exec(path);
  if (fm) return agentFileRoute(req, res, ctx, fm[1] as string);
  const dl = CONTENT_RE.exec(path);
  if (dl && req.method === "GET") return download(req, res, ctx, dl[1] as string, query);
  const route = REST.find((r) => r.re.test(path) && r.method === req.method);
  if (!route) {
    req.resume();
    return sendError(res, REST.some((r) => r.re.test(path)) ? 405 : 404, REST.some((r) => r.re.test(path)) ? "method not allowed" : "not found");
  }
  const t = findTool(route.tool) as ToolDef;
  const agent = await requireAgent(req, res, ctx.store, t.scope, { localOnly: ctx.config.env.agentRoutesLocalOnly });
  if (!agent) return;
  let args: Record<string, unknown>;
  if (req.method === "POST" || req.method === "PUT") {
    const r = await readBody(req, res, MCP_BODY_LIMIT);
    if (!r.ok) return;
    const doc = r.body.length === 0 ? {} : parseJson(r.body);
    if (!isPlainObject(doc)) return sendJson(res, 400, { error: { code: "invalid_argument", message: "body must be a JSON object" } });
    args = doc;
  } else {
    args = queryArgs(t, query);
  }
  if (route.idParam) {
    try {
      args.id = decodeURIComponent((route.re.exec(path) as RegExpExecArray)[1] as string);
    } catch {
      return sendJson(res, 400, { error: { code: "invalid_argument", message: "bad %-encoding in the path" } });
    }
  }
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  // A waiting call sends one space every 15 s once it has waited 15 s, so a proxy with a 60-100 s idle limit
  // keeps the connection (issue #8). JSON allows leading whitespace. Before the first space the status is still open,
  // so an early error (bad argument, rate_limited) keeps its HTTP status.
  let streaming = false;
  const tick = t.waiting
    ? setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        if (!streaming) {
          streaming = true;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        }
        res.write(" ");
      }, KEEPALIVE_MS * (ctx.timeScale ?? 1))
    : undefined;
  const finish = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    if (tick) clearInterval(tick);
    if (res.writableEnded || res.destroyed) return;
    if (streaming) res.end(JSON.stringify(status === 200 ? body : { ...(body as object), status }));
    else sendJson(res, status, body, headers);
  };
  try {
    const out = await callTool(t, args, { ctx, agent, signal: abort.signal });
    const json = out.image ? { ...(out.json as object), image: { mime_type: out.image.mimeType, data: out.image.data } } : out.json;
    finish(200, json);
  } catch (err) {
    if (err instanceof ToolError) {
      const retry: Record<string, string> = typeof err.extra.retry_after_s === "number" ? { "Retry-After": String(err.extra.retry_after_s) } : {};
      return finish(STATUS[err.code] ?? 500, { error: { code: err.code, message: err.message, ...err.extra } }, retry);
    }
    ctx.log("agent", `rest ${t.name} failed: ${(err as Error).name}`);
    finish(500, { error: { code: "internal", message: "internal error" } });
  }
}

/** GET /api/v1/uploads/{id}/content?exp=&sig=. No bearer, no local-only, no 401 wait. The query is never logged. */
function download(req: IncomingMessage, res: ServerResponse, ctx: AppContext, id: string, query: URLSearchParams): void {
  req.resume();
  setAuthLabel(req, "link");
  const v = checkLink(ctx.config.env.linkSecret, id, query.get("exp"), query.get("sig"));
  if (v !== "ok") return sendError(res, 403, v === "expired" ? "link expired" : "bad link");
  const u = ctx.store.db.prepare("SELECT stored_path, bytes, type, name FROM uploads WHERE id = ?").get(id) as
    | { stored_path: string; bytes: number; type: string | null; name: string }
    | undefined;
  if (!u) return sendError(res, 404, "not found");
  res.writeHead(200, {
    "Content-Type": u.type ?? "application/octet-stream",
    "Content-Length": u.bytes,
    "Cache-Control": "no-store",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(u.name)}`,
    "X-Content-Type-Options": "nosniff", // never let a browser sniff an upload as HTML (issue #8)
  });
  createReadStream(join(ctx.config.env.dataDir, u.stored_path))
    .on("error", () => res.destroy())
    .pipe(res);
}
