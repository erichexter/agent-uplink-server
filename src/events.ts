import { EventEmitter } from "node:events";

// In-process change signals for the waiting tools (spec 4.1). A waiting call re-reads the store when a signal
// fires, so a missed signal only delays an answer until the next one or the end of wait_s.
export type ChangeKind = "answers" | "asks";

export const MAX_WAITS_PER_AGENT = 8;

export class Changes {
  private readonly bus = new EventEmitter();
  private readonly waits = new Map<string, number>();

  /** Take a wait slot for this agent; false when it already has MAX_WAITS_PER_AGENT waiting calls. */
  enterWait(agent: string): boolean {
    const n = this.waits.get(agent) ?? 0;
    if (n >= MAX_WAITS_PER_AGENT) return false;
    this.waits.set(agent, n + 1);
    return true;
  }
  leaveWait(agent: string): void {
    const n = (this.waits.get(agent) ?? 1) - 1;
    if (n <= 0) this.waits.delete(agent);
    else this.waits.set(agent, n);
  }
  constructor() {
    this.bus.setMaxListeners(0);
  }
  emit(kind: ChangeKind): void {
    this.bus.emit(kind);
  }
  /**
   * Resolve when `ready()` is true (checked now and on each signal), or after `ms`, or on `abort`.
   * Returns true when `ready()` was true.
   */
  waitFor(kind: ChangeKind, ready: () => boolean, ms: number, abort?: AbortSignal): Promise<boolean> {
    if (ready()) return Promise.resolve(true);
    // An already-fired signal never calls a new listener, so check it here.
    if (ms <= 0 || abort?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (v: boolean) => {
        clearTimeout(timer);
        this.bus.off(kind, onChange);
        abort?.removeEventListener("abort", onAbort);
        resolve(v);
      };
      const onChange = () => {
        if (ready()) done(true);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(ready()), ms);
      this.bus.on(kind, onChange);
      abort?.addEventListener("abort", onAbort);
    });
  }
}
