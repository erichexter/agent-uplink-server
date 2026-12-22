import type { IncomingMessage, ServerResponse } from "node:http";

/** Common headers for every JSON answer (3.4). */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

export function sendError(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { error }, headers);
}

/** Client address for logs. With UPLINK_TRUST_PROXY, the first X-Forwarded-For address. Never used for auth. */
export function logAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "-";
}

/** Logged path: the query string is never logged (signed links carry their credential there). */
export function logPath(url: string | undefined): string {
  return (url ?? "/").split("?")[0] ?? "/";
}
