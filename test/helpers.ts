import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import { dbPath, openDb } from "../src/db.ts";
import { CONFIG_TEMPLATE } from "../src/init.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { silentLogger } from "../src/util.ts";

export const MAIN = new URL("../src/main.ts", import.meta.url).pathname;
export const PUBLIC_URL = "https://uplink.example.com";

export function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "uplink-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A complete environment for a server in `dir` (config file written from the init template). */
export function testEnv(dir: string, extra: Record<string, string> = {}, yaml: string = CONFIG_TEMPLATE): NodeJS.ProcessEnv {
  const configFile = join(dir, "uplink.yaml");
  writeFileSync(configFile, yaml);
  return {
    PATH: process.env.PATH,
    UPLINK_PUBLIC_URL: PUBLIC_URL,
    UPLINK_UID: String(process.getuid?.() ?? 0),
    UPLINK_GID: String(process.getgid?.() ?? 0),
    UPLINK_DATA_DIR: dir,
    UPLINK_CONFIG_FILE: configFile,
    UPLINK_APNS_KEY_FILE: join(dir, "no-such-apns.p8"),
    // A key made for this test run only.
    UPLINK_LINK_SECRET: randomBytes(32).toString("base64url"),
    ...extra,
  };
}

export type Running = { url: string; store: Store; config: Config; server: Server };

export async function startApp(
  t: { after: (fn: () => void | Promise<void>) => void },
  env?: NodeJS.ProcessEnv,
  opts: { timeScale?: number } = {},
): Promise<Running> {
  const dir = tempDir(t);
  const config = loadConfig(env ?? testEnv(dir));
  const store = new Store(openDb(dbPath(config.env.dataDir)));
  const server = createApp({ config, store, log: silentLogger, startedAt: Date.now(), timeScale: opts.timeScale });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => {
          store.db.close();
          r();
        });
      }),
  );
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, store, config, server };
}

export type CliResult = { code: number; stdout: string; stderr: string };

/** Run the real CLI (`node src/main.ts ...`) as a child process. */
export function cli(args: string[], env: NodeJS.ProcessEnv): CliResult {
  const r = spawnSync(process.execPath, [MAIN, ...args], { env, encoding: "utf8", timeout: 30_000 });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

/** The same, without blocking this process (for a CLI that talks to a server in this test process). */
export async function cliAsync(args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [MAIN, ...args], { env });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    const kill = setTimeout(() => c.kill(), 30_000);
    c.on("close", (code) => {
      clearTimeout(kill);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** The token line of `agent add` / `agent rotate`. */
export function tokenFrom(out: string): string {
  const m = /^token: (upa_[A-Za-z0-9_-]{43})$/m.exec(out);
  if (!m || !m[1]) throw new Error(`no token line in output:\n${out}`);
  return m[1];
}

// Spec 3.2 as amended 2026-12-12: Forwarded, Via, X-Real-IP, True-Client-IP, CF-Connecting-IP, any X-Forwarded-*,
// any Tailscale-*. Mixed case on the wire; node:http gives lower case.
export const PROXY_HEADER_FORMS: [string, string][] = [
  ["Forwarded", "for=203.0.113.9"],
  ["Via", "1.1 proxy.example.com"],
  ["X-Real-IP", "203.0.113.9"],
  ["True-Client-IP", "203.0.113.9"],
  ["CF-Connecting-IP", "203.0.113.9"],
  ["X-Forwarded-For", "203.0.113.9"],
  ["X-Forwarded-Host", "uplink.example.com"],
  ["X-Forwarded-Proto", "https"],
  ["Tailscale-Funnel-Request", "?1"],
  ["Tailscale-User-Login", "user@example.com"],
];

export type Captured = { status: number; headers: Record<string, unknown>; body: string };

export function stubRes(): { res: ServerResponse; out: Captured } {
  const out: Captured = { status: 0, headers: {}, body: "" };
  const res = {
    headersSent: false,
    writeHead(status: number, headers: Record<string, unknown>) {
      out.status = status;
      out.headers = headers;
      return this;
    },
    end(body?: string) {
      out.body = body ?? "";
    },
  };
  return { res: res as unknown as ServerResponse, out };
}

// ---------- URL shapes (spec 3.3: every suite runs in the root shape and in the prod shape) ----------

export type Shape = {
  name: "root" | "prod";
  /** The send URL the phone uses (`.../location`). */
  send: string;
  /** Where the phone sends a request for `leaf` (ServerPaths: the send path + "/" + leaf). */
  leaf: (leaf: string) => string;
  /** The server's own root in this shape (root: origin; prod: origin + /uplink). */
  base: string;
};

/** A proxy that serves the app under /uplink and strips it, as Tailscale Funnel --set-path does. */
export async function startStripProxy(t: { after: (fn: () => void | Promise<void>) => void }, target: string): Promise<string> {
  const { createServer, request } = await import("node:http");
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (!(url === "/uplink" || url.startsWith("/uplink/") || url.startsWith("/uplink?"))) {
      res.writeHead(404).end();
      req.resume();
      return;
    }
    const path = url.slice("/uplink".length) || "/";
    const headers = { ...req.headers, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
    const up = request(target + path, { method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function shapes(t: { after: (fn: () => void | Promise<void>) => void }, app: Running): Promise<Shape[]> {
  const proxy = await startStripProxy(t, app.url);
  const mk = (name: Shape["name"], base: string): Shape => ({
    name,
    base,
    send: `${base}/location`,
    leaf: (leaf) => `${base}/location/${leaf.replace(/^\//, "")}`,
  });
  return [mk("root", app.url), mk("prod", `${proxy}/uplink`)];
}

/** A test alert row (alerts arrive through agent tools in S3). */
export function insertAlert(
  store: Store,
  a: { id: string; kind?: string; title?: string; body?: string; choices?: string[] | null; level?: string; sent_at?: string; expires_at?: string | null },
): void {
  store.db
    .prepare(
      "INSERT INTO alerts (id, kind, title, body, choices_json, level, requested_by, sent_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'test', ?, ?)",
    )
    .run(
      a.id,
      a.kind ?? "question",
      a.title ?? "Title",
      a.body ?? "Body",
      a.choices === undefined ? JSON.stringify(["Yes", "No"]) : a.choices === null ? null : JSON.stringify(a.choices),
      a.level ?? "active",
      a.sent_at ?? new Date().toISOString(),
      a.expires_at ?? null,
    );
}

/** A test device with its token. */
export function device(app: Running, name = "Test iPhone", tid = "au"): { id: string; token: string; auth: Record<string, string> } {
  const d = app.store.addDevice(name, tid);
  return { ...d, auth: { Authorization: `Bearer ${d.token}` } };
}

export async function call(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<{ status: number; body: unknown; text: string; headers: Headers }> {
  const r = await fetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body });
  const text = await r.text();
  let body: unknown = undefined;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: r.status, body, text, headers: r.headers };
}
