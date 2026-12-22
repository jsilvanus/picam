import type { ActivityLog } from "./activity-log.js";

/** What the service reports for one camera each minute. Built from cached state only; no camera is polled for it. */
export interface CameraActivitySample {
  camera: string;
  connection: string;
  /** Picam's intent: the RTMP push should be running (set by start/stop stream). */
  streamTarget: boolean;
  /** Whether PICAM_KEEP_STREAMS restarts this camera's push. */
  keepStream: boolean;
  /** FreeD output on the camera, as picam switched it. */
  freedOn: boolean;
  health: string | null;
  probes: { visca: boolean; http: boolean; rtsp: boolean } | null;
  /** Duration of the last probe round for this camera (ms). */
  probeMs: number | null;
  /** MediaMTX view of the RTMP publisher: ready = a publisher is connected, readers = viewers. */
  mediamtx: { ready: boolean; readers: number } | null;
  /** PoE reading from pipoe, refreshed every few minutes (PICAM_ACTIVITY_POE_INTERVAL_MS). `at` is when it was read. */
  poe: { powerW: number | null; link: string; status: string; poeEnabled: boolean; at: string } | null;
}

export interface CameraActivityOptions {
  log: ActivityLog;
  /** Called once per interval; must not throw (the recorder catches anyway). */
  sample: () => Promise<{ cameras: CameraActivitySample[]; global?: Record<string, unknown> }>;
  /** Minute samples (default 60000). */
  intervalMs?: number;
  now?: () => number;
  /** Samples kept per camera in memory, written out on a freeze (default 10). */
  ringSize?: number;
}

interface CommandStat {
  count: number;
  errors: number;
  totalMs: number;
}

/**
 * Records what each camera is doing, to judge afterwards what came before a freeze:
 * - change lines at once (stream target, FreeD, connection, health),
 * - command counts per minute and the last few commands,
 * - one sample line per camera each minute (RTMP, FreeD, probes, probe time, MediaMTX readers),
 * - a "freeze" line with the minutes before it.
 * Kept apart from the health log and the system journal. Never throws into the service.
 */
export class CameraActivityRecorder {
  private readonly log: ActivityLog;
  private readonly sampleFn: CameraActivityOptions["sample"];
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly ringSize: number;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private readonly commands = new Map<string, Map<string, CommandStat>>();
  private readonly recent = new Map<string, Array<{ at: string; name: string; ok: boolean }>>();
  private readonly lastState = new Map<string, Record<string, string | boolean>>();
  private readonly ring = new Map<string, Array<Record<string, unknown>>>();
  private readonly probeMs = new Map<string, number>();

  constructor(options: CameraActivityOptions) {
    this.log = options.log;
    this.sampleFn = options.sample;
    this.intervalMs = Math.max(10_000, options.intervalMs ?? 60_000);
    this.now = options.now ?? Date.now;
    this.ringSize = Math.max(1, options.ringSize ?? 10);
  }

  start(): void {
    if (this.timer) return;
    this.log.append({ at: this.iso(), kind: "start", intervalMs: this.intervalMs, pid: process.pid });
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.log.append({ at: this.iso(), kind: "stop", pid: process.pid });
  }

  /** One command call to a camera (method name, ok or failed, duration). */
  command(camera: string, name: string, result: { ok: boolean; ms: number; error?: string }): void {
    try {
      const perCam = this.commands.get(camera) ?? new Map<string, CommandStat>();
      const stat = perCam.get(name) ?? { count: 0, errors: 0, totalMs: 0 };
      stat.count++;
      if (!result.ok) stat.errors++;
      stat.totalMs += result.ms;
      perCam.set(name, stat);
      this.commands.set(camera, perCam);
      const list = this.recent.get(camera) ?? [];
      list.push({ at: this.iso(), name, ok: result.ok });
      if (list.length > 5) list.shift();
      this.recent.set(camera, list);
    } catch {
      // never break a command
    }
  }

  /**
   * Compares the camera's state with the last one written; writes a change line per difference.
   * Called after every command, so stream and FreeD changes are logged when they happen.
   */
  state(camera: string, current: Record<string, string | boolean>): void {
    try {
      const prev = this.lastState.get(camera) ?? {};
      for (const [field, value] of Object.entries(current)) {
        if (!(field in prev)) {
          // first sight: record without a "from"
          this.log.append({ at: this.iso(), kind: "change", camera, field, from: null, to: value });
        } else if (prev[field] !== value) {
          this.log.append({ at: this.iso(), kind: "change", camera, field, from: prev[field], to: value });
        }
      }
      this.lastState.set(camera, { ...prev, ...current });
    } catch {
      // ignore
    }
  }

  /** A probe round finished for a camera; keeps its duration for the next sample. */
  probeDone(camera: string, ms: number): void {
    this.probeMs.set(camera, ms);
  }

  /** A health transition. On a change to frozen, the last minutes of samples are written with it. */
  health(camera: string, from: string, to: string, detail: Record<string, unknown>): void {
    try {
      this.log.append({ at: this.iso(), kind: "change", camera, field: "health", from, to, ...detail });
      if (to === "frozen") {
        this.log.append({
          at: this.iso(),
          kind: "freeze",
          camera,
          commandsSinceSample: this.commandSummary(camera),
          lastCommands: this.recent.get(camera) ?? [],
          before: this.ring.get(camera) ?? []
        });
      }
    } catch {
      // ignore
    }
  }

  /** Writes one sample per camera plus the commands since the previous sample. Runs each interval. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const at = this.iso();
      const { cameras, global } = await this.sampleFn();
      for (const s of cameras) {
        const line: Record<string, unknown> = {
          at,
          kind: "sample",
          camera: s.camera,
          connection: s.connection,
          streamTarget: s.streamTarget,
          keepStream: s.keepStream,
          freedOn: s.freedOn,
          health: s.health,
          probes: s.probes,
          probeMs: this.probeMs.get(s.camera) ?? s.probeMs,
          mediamtx: s.mediamtx,
          poe: s.poe,
          commands: this.commandSummary(s.camera)
        };
        this.log.append(line);
        const ring = this.ring.get(s.camera) ?? [];
        ring.push(line);
        if (ring.length > this.ringSize) ring.shift();
        this.ring.set(s.camera, ring);
      }
      if (global) this.log.append({ at, kind: "global", ...global });
      this.commands.clear();
    } catch {
      // a failed sample must not stop the next one
    } finally {
      this.busy = false;
    }
  }

  /** Read-only: the current interval's counts, for the API. */
  commandSummary(camera: string): Record<string, { count: number; errors: number; avgMs: number }> {
    const out: Record<string, { count: number; errors: number; avgMs: number }> = {};
    for (const [name, stat] of this.commands.get(camera) ?? []) {
      out[name] = { count: stat.count, errors: stat.errors, avgMs: Math.round(stat.totalMs / Math.max(1, stat.count)) };
    }
    return out;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}
