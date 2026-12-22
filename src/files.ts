// Device files: the agent stores a file for the phone; a device with pack access downloads it.
// First use: Earshot's offline trip map (a .pmtiles corridor, ~5-40 MB), named from the context pack.
// Agent:  PUT    /api/v1/files/{name}   raw body (any type), at most FILE_MAX_BYTES; replaces a file of that name.
//         DELETE /api/v1/files/{name}
// Device: GET    /files/{name}          ETag = sha256; If-None-Match -> 304; Range: bytes=a-b -> 206 (resume).
// The server never reads the bytes. Names are lower case [a-z0-9._-], 1..64, not starting with a dot.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { requireAgent } from "./auth.ts";
import { sendError, sendJson } from "./http.ts";
import type { AppContext } from "./server.ts";
import type { DeviceRow } from "./store.ts";
import { etagMatches } from "./asks.ts";

export const FILE_NAME = /^[a-z0-9_-][a-z0-9._-]{0,63}$/;
export const FILE_MAX_BYTES = 64 * 1024 * 1024;
export const AGENT_FILE_RE = /^\/api\/v1\/files\/([^/]+)$/;
export const DEVICE_FILE_RE = /^\/files\/([^/]+)$/;

type Meta = { bytes: number; sha256: string; stored_at: string; by: string };

function dir(ctx: AppContext): string {
  const d = join(ctx.config.env.dataDir, "files");
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function readMeta(ctx: AppContext, name: string): Meta | null {
  try {
    return JSON.parse(readFileSync(join(dir(ctx), name + ".meta.json"), "utf8")) as Meta;
  } catch {
    return null;
  }
}

/** Agent PUT / DELETE /api/v1/files/{name}. Needs scope "pack" (the same agents that publish the pack). */
export async function agentFileRoute(req: IncomingMessage, res: ServerResponse, ctx: AppContext, rawName: string): Promise<void> {
  if (req.method !== "PUT" && req.method !== "DELETE") {
    req.resume();
    return sendError(res, 405, "method not allowed");
  }
  const agent = await requireAgent(req, res, ctx.store, "pack", { localOnly: ctx.config.env.agentRoutesLocalOnly });
  if (!agent) return;
  const name = rawName;
  if (!FILE_NAME.test(name)) {
    req.resume();
    return sendJson(res, 400, { error: { code: "invalid_argument", message: "bad file name" } });
  }
  const d = dir(ctx);
  const path = join(d, name);
  if (req.method === "DELETE") {
    req.resume();
    const had = readMeta(ctx, name) !== null;
    rmSync(path, { force: true });
    rmSync(path + ".meta.json", { force: true });
    return sendJson(res, had ? 200 : 404, had ? { ok: true, name } : { error: { code: "not_found", message: `no file ${name}` } });
  }
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > FILE_MAX_BYTES) {
    req.resume();
    return sendJson(res, 413, { error: { code: "too_large", message: `at most ${FILE_MAX_BYTES} bytes` } });
  }
  const tmp = join(d, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  const hash = createHash("sha256");
  let bytes = 0;
  let failed: string | null = null;
  const out = createWriteStream(tmp, { mode: 0o600 });
  await new Promise<void>((resolve) => {
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > FILE_MAX_BYTES) {
        failed = "too_large";
        req.unpipe(out);
        out.destroy();
        return resolve();
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => req.resume());
      }
    });
    req.on("end", () => (failed ? resolve() : out.end(() => resolve())));
    req.on("error", () => {
      failed = "aborted";
      out.destroy();
      resolve();
    });
  });
  if (failed) {
    rmSync(tmp, { force: true });
    return sendJson(res, failed === "too_large" ? 413 : 400, { error: { code: failed, message: failed === "too_large" ? `at most ${FILE_MAX_BYTES} bytes` : "upload aborted" } });
  }
  const meta: Meta = { bytes, sha256: hash.digest("hex"), stored_at: new Date().toISOString(), by: agent.name };
  renameSync(tmp, path);
  writeFileSync(path + ".meta.json", JSON.stringify(meta), { mode: 0o600 });
  ctx.log("file", `agent=${agent.name} name=${name} bytes=${bytes}`);
  return sendJson(res, 200, { ok: true, name, bytes, sha256: meta.sha256 });
}

/** Device GET /files/{name}. Same gate as the pack: the device needs pack access. */
export function getDeviceFile(req: IncomingMessage, res: ServerResponse, ctx: AppContext, device: DeviceRow, name: string): void {
  req.resume();
  const flag = ctx.store.db.prepare("SELECT pack_access FROM devices WHERE id = ?").get(device.id) as { pack_access: number } | undefined;
  if (flag?.pack_access !== 1) return sendError(res, 403, "no pack access");
  const meta = FILE_NAME.test(name) ? readMeta(ctx, name) : null;
  const path = join(dir(ctx), name);
  let size = -1;
  try {
    size = statSync(path).size;
  } catch {}
  if (!meta || size !== meta.bytes) return sendError(res, 404, "no file");
  const tag = `"${meta.sha256}"`;
  const head = { ETag: tag, "Cache-Control": "no-store", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" };
  if (etagMatches(req.headers["if-none-match"], tag)) {
    res.writeHead(304, head);
    return void res.end();
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
  const ifRange = req.headers["if-range"];
  if (range && (ifRange === undefined || ifRange === tag)) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || end < start) {
      res.writeHead(416, { ...head, "Content-Range": `bytes */${size}` });
      return void res.end();
    }
    res.writeHead(206, { ...head, "Content-Type": "application/octet-stream", "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}` });
    createReadStream(path, { start, end }).on("error", () => res.destroy()).pipe(res);
    return;
  }
  res.writeHead(200, { ...head, "Content-Type": "application/octet-stream", "Content-Length": size });
  createReadStream(path).on("error", () => res.destroy()).pipe(res);
}
