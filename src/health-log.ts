import fs from "node:fs";
import path from "node:path";
import type { CameraHealth } from "./camera-health.js";

export interface HealthLogOptions {
  /** JSON-lines file; rotated to <file>.1 … <file>.<keep> when it passes maxBytes. */
  filePath: string;
  /** Size that triggers a rotation (default 5 MB). */
  maxBytes?: number;
  /** Rotated files kept (default 4), so the log never passes about (keep + 1) × maxBytes. */
  keep?: number;
  /** A line per camera at least this often even when nothing is wrong (default 600000 ms = 10 min). */
  heartbeatMs?: number;
  now?: () => number;
}

export type HealthLogKind = "change" | "failing" | "heartbeat" | "event";

/**
 * Persistent, size-capped record of camera health for finding freeze patterns afterwards.
 * Writes a line on every state change, on every probe round with a failing probe, a heartbeat per
 * camera, and events such as power-cycles. Never throws: a log that cannot be written must not stop picam.
 */
export class HealthLog {
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly lastLine = new Map<string, number>();
  private size = -1;

  constructor(private readonly options: HealthLogOptions) {
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
    this.keep = Math.max(1, options.keep ?? 4);
    this.heartbeatMs = options.heartbeatMs ?? 600_000;
    this.now = options.now ?? Date.now;
  }

  /** Records one probe round of one camera; returns the kind written, or null when nothing was due. */
  round(health: CameraHealth, changed: boolean): HealthLogKind | null {
    const now = this.now();
    const last = this.lastLine.get(health.cameraId);
    let kind: HealthLogKind | null = null;
    if (changed) kind = "change";
    else if (health.failing.length > 0) kind = "failing";
    else if (last === undefined || now - last >= this.heartbeatMs) kind = "heartbeat";
    if (!kind) return null;
    const transition = changed ? health.transitions[health.transitions.length - 1] : undefined;
    this.write({
      at: new Date(now).toISOString(),
      kind,
      camera: health.cameraId,
      state: health.state,
      probes: health.probes,
      failing: health.failing,
      stateSince: health.since,
      ...(transition ? { from: transition.from } : {}),
      ...(transition?.okForMs !== undefined ? { okForMs: transition.okForMs } : {})
    });
    this.lastLine.set(health.cameraId, now);
    return kind;
  }

  /** Records something that happened to a camera (power-cycle, probe error, approval asked). */
  event(camera: string, action: string, detail?: Record<string, unknown>): void {
    this.write({ at: new Date(this.now()).toISOString(), kind: "event", camera, action, ...(detail ?? {}) });
  }

  private write(entry: Record<string, unknown>): void {
    const line = `${JSON.stringify(entry)}\n`;
    try {
      if (this.size < 0) {
        fs.mkdirSync(path.dirname(this.options.filePath), { recursive: true });
        this.size = fs.existsSync(this.options.filePath) ? fs.statSync(this.options.filePath).size : 0;
      }
      if (this.size + line.length > this.maxBytes && this.size > 0) this.rotate();
      fs.appendFileSync(this.options.filePath, line);
      this.size += Buffer.byteLength(line);
    } catch {
      this.size = -1; // re-read the size next time; the line is lost, picam carries on
    }
  }

  private rotate(): void {
    const f = this.options.filePath;
    fs.rmSync(`${f}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      if (fs.existsSync(`${f}.${i}`)) fs.renameSync(`${f}.${i}`, `${f}.${i + 1}`);
    }
    fs.renameSync(f, `${f}.1`);
    this.size = 0;
  }
}
