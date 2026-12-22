import type { IncomingMessage, ServerResponse } from "node:http";
import { sendError } from "./http.ts";

export type BodyResult = { ok: true; body: Buffer } | { ok: false };

/** Send an error and close the connection after it (used for 413: the rest of the body is not read). */
export function sendAndClose(req: IncomingMessage, res: ServerResponse, status: number, error: string): void {
  res.once("finish", () => req.socket.destroy());
  sendError(res, status, error, { Connection: "close" });
}

/** Read the whole body up to `limit` bytes. Over the limit: 413 with `error`, then close. */
export function readBody(req: IncomingMessage, res: ServerResponse, limit: number, error = "body too large"): Promise<BodyResult> {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      sendAndClose(req, res, 413, error);
      resolve({ ok: false });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        req.pause();
        sendAndClose(req, res, 413, error);
        resolve({ ok: false });
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve({ ok: true, body: Buffer.concat(chunks) });
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      resolve({ ok: false });
    });
  });
}

/** JSON.parse that returns undefined instead of throwing. */
export function parseJson(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return undefined;
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
