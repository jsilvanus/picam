import fs from "node:fs";
import path from "node:path";
import type { HealthState } from "./camera-health.js";

export interface AutoCycleGuardOptions {
  /** Automatic cuts a camera may get before picam stops and asks (PICAM_AUTO_CYCLE_MAX_CUTS, default 2). */
  maxCuts?: number | undefined;
  /**
   * Continuous "ok" time that counts as a stable recovery and resets the count
   * (PICAM_AUTO_CYCLE_STABLE_MS, default 600000). Any non-ok state restarts the clock, so a camera that
   * flaps between ok and frozen never gets its count reset.
   */
  stableMs?: number | undefined;
  /** JSON file that keeps the counts across restarts. Unset = memory only (tests). */
  filePath?: string | undefined;
  now?: (() => number) | undefined;
}

interface StoredCounts {
  cuts: Record<string, number>;
}

/**
 * Counts automatic PoE cuts per camera since its last stable recovery, and keeps the count on disk so a
 * restart of picam cannot grant a fresh allowance. If the file cannot be read, the guard refuses every cut
 * until someone looks at it: it never guesses.
 */
export class AutoCycleGuard {
  private readonly maxCuts: number;
  private readonly stableMs: number;
  private readonly filePath: string | undefined;
  private readonly now: () => number;
  private readonly cuts = new Map<string, number>();
  private readonly okSince = new Map<string, number>();
  private unreadable = false;

  constructor(options: AutoCycleGuardOptions = {}) {
    this.maxCuts = Math.max(1, Math.floor(options.maxCuts ?? 2));
    this.stableMs = Math.max(0, options.stableMs ?? 600_000);
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
    this.load();
  }

  /** Feed each probe round's state. Starts and resets the stable-ok clock. */
  observe(cameraId: string, state: HealthState): void {
    if (state !== "ok") {
      this.okSince.delete(cameraId);
      return;
    }
    const t = this.now();
    if (!this.okSince.has(cameraId)) this.okSince.set(cameraId, t);
    const since = this.okSince.get(cameraId)!;
    if ((this.cuts.get(cameraId) ?? 0) > 0 && t - since >= this.stableMs) {
      try {
        this.setCount(cameraId, 0);
      } catch {
        // Keeping the higher count on disk is the safe side; try again at the next stable round.
      }
    }
  }

  /** The configured cut limit per camera. */
  get limit(): number {
    return this.maxCuts;
  }

  count(cameraId: string): number {
    return this.cuts.get(cameraId) ?? 0;
  }

  /** False when the count is at the limit or the stored counts could not be read. */
  canCut(cameraId: string): boolean {
    return !this.unreadable && this.count(cameraId) < this.maxCuts;
  }

  /** Counts one automatic cut and saves it before the cut happens. Throws if it cannot be saved. */
  recordCut(cameraId: string): void {
    this.setCount(cameraId, this.count(cameraId) + 1);
  }

  private setCount(cameraId: string, value: number): void {
    const previous = this.cuts.get(cameraId);
    if (value === 0) this.cuts.delete(cameraId);
    else this.cuts.set(cameraId, value);
    try {
      this.save();
    } catch (err) {
      if (previous === undefined) this.cuts.delete(cameraId);
      else this.cuts.set(cameraId, previous);
      throw err;
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<StoredCounts>;
      for (const [id, n] of Object.entries(parsed.cuts ?? {})) {
        if (Number.isInteger(n) && n > 0) this.cuts.set(id, n);
      }
    } catch {
      this.unreadable = true;
    }
  }

  private save(): void {
    if (!this.filePath) return;
    const data: StoredCounts = { cuts: Object.fromEntries(this.cuts) };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
    fs.renameSync(tmp, this.filePath);
  }
}
