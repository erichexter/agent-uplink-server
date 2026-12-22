// The approvals sweeper (spec 5.4): every 15 s, plus the lazy expiry on every read. It also
// deletes the PNG of each pair code that is used, voided or expired (2.5).
import { expireDue } from "./approvals.ts";
import { expireDueAsks } from "./asks.ts";
import { deleteSpentPngs } from "./pairing.ts";
import type { Store } from "./store.ts";
import type { Logger } from "./util.ts";

export const SWEEP_INTERVAL_MS = 15_000;

export function sweepOnce(store: Store, nowMs = Date.now()): { expired: number; pngs: number; asks: number } {
  const expired = expireDue(store, nowMs);
  const pngs = deleteSpentPngs(store, nowMs);
  // Phone actions past their expires_at (3.12): a waiting R17 or get_asks wakes on the change.
  const asks = expireDueAsks(store, nowMs);
  return { expired, pngs, asks };
}

export function startSweeper(store: Store, log: Logger, intervalMs = SWEEP_INTERVAL_MS): () => void {
  const run = () => {
    try {
      const r = sweepOnce(store);
      if (r.expired || r.pngs || r.asks) log("approval", `sweeper expired=${r.expired} pngs_deleted=${r.pngs} asks_expired=${r.asks}`);
    } catch (err) {
      log("approval", `sweeper failed: ${(err as Error).message}`);
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
