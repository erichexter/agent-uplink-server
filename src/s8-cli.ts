// S8 CLI (spec 3.12): `pair --app earshot` (a v2 link by default, a v1 token link only with --v1) and
// `device pack <name|id> on|off`.
import QRCode from "qrcode";
import type { Config } from "./config.ts";
import { createPairCode, keyedDevices } from "./pairing.ts";
import { S4UsageError, strictEncode } from "./s4-cli.ts";
import type { Store } from "./store.ts";
import { EARSHOT_DEVICE_SCOPES } from "./tokens.ts";

export type EarshotLink = { url: string; name: string; pair?: string; token?: string };

/**
 * earshot://connect?v=2&url=<UPLINK_PUBLIC_URL>&name=<agent name>&pair=<upp_ code>, or v=1 and token=<upd_ token> with
 * --v1. The link names its version: the app refuses v=1 with pair= or v=2 with token=.
 */
export function earshotLink(f: EarshotLink): string {
  const items: [string, string][] = [["v", f.pair !== undefined ? "2" : "1"], ["url", f.url], ["name", f.name]];
  if (f.pair !== undefined) items.push(["pair", f.pair]);
  else if (f.token !== undefined) items.push(["token", f.token]);
  return "earshot://connect?" + items.map(([k, v]) => `${strictEncode(k)}=${strictEncode(v)}`).join("&");
}

/** The host the app shows on its confirm sheet (with the port, when the URL has one). */
export function serverHost(publicUrl: string): string {
  return new URL(publicUrl).host;
}

export type PairEarshotArgs = { name: string; v1: boolean; showToken: boolean; printLinkOnly: boolean };

export async function pairEarshot(config: Config, store: Store, a: PairEarshotArgs, out: (l: string) => void): Promise<void> {
  const name = a.name.trim();
  if (name.length < 1 || name.length > 64) throw new S4UsageError("--name must be 1..64 characters");
  const url = config.env.publicUrl;
  let link: string;
  let secret: string;
  let note: string[];
  if (a.v1) {
    // The explicit --v1 flag only: the link holds a long-lived device token.
    const d = store.addDevice(name, null, "active", "cli", true, EARSHOT_DEVICE_SCOPES);
    secret = d.token;
    link = earshotLink({ url, name, token: d.token });
    note = [`device ${d.id} (${name}, Earshot, pack access on, scopes ${EARSHOT_DEVICE_SCOPES.join(",")})`, "The link holds the device token. Do not save it, share it, or take a screenshot of it."];
  } else {
    // The same kinds as an Uplink device: `add` (a co-sign on a keyed device) when a keyed device exists.
    const kind = keyedDevices(store).length > 0 ? "add" : "first";
    const c = store.transaction(() => createPairCode(store, { kind, name, tid: null, app: "earshot" }));
    secret = c.code;
    link = earshotLink({ url, name, pair: c.code });
    note = [`pair code for Earshot (${name}, kind ${kind}), valid until ${c.expiresAt}`];
    if (kind === "add") note.push("A device you already have must approve the new one with Face ID.");
    note.push("The link holds a one-time pair code. It works once, for 15 minutes.");
    note.push("Compare the key fingerprint after the scan: uplink device list");
  }
  if (a.printLinkOnly) {
    out(link);
    return;
  }
  out(await QRCode.toString(link, { type: "terminal", small: true }));
  // The app's confirm sheet shows both: the user compares them before the app connects.
  out(`agent name:  ${name}`);
  out(`server host: ${serverHost(url)}`);
  out(`setup link: ${link}`);
  if (a.showToken) out(`${a.v1 ? "token:     " : "pair code: "} ${secret}`);
  for (const l of note) out(l);
}
