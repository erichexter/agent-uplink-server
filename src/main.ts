// Entry point. Files are private by default: every file the server writes is 0600, every folder 0700.
process.umask(0o077);

// node:sqlite is still experimental in Node 24. Suppress only that one warning, on purpose (spec 1.3);
// `serve` logs `[config] node:sqlite experimental` once instead.
const emit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  const first = rest[0];
  const type =
    typeof first === "string" ? first : (first as { type?: string } | undefined)?.type ?? (warning instanceof Error ? warning.name : "");
  if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
  (emit as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const { runCli, processIo } = await import("./cli.ts");
process.exitCode = await runCli(process.argv.slice(2), processIo());
