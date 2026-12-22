import { readFileSync } from "node:fs";

/** The server version from package.json. /health shows it. */
export const SERVER_VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;
