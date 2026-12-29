import fs from "node:fs";
import path from "node:path";

/**
 * What the people using picam last asked for, kept across restarts:
 * - userStopped: a camera whose RTMP push someone stopped. PICAM_KEEP_STREAMS must leave it alone until someone
 *   starts it again (picam used to restart it within a minute, so OFF did not stick).
 * - freedOn: the FreeD state last set through picam (true/false), or absent when never set. Recovery after a
 *   power cut or freeze turns FreeD back on only when it was on (or never set, as before).
 */
export interface StreamIntentOptions {
  /** JSON file (PICAM_STREAM_STATE_FILE). Unset = memory only (tests). */
  filePath?: string | undefined;
}

interface Stored {
  userStopped: Record<string, boolean>;
  freedOn: Record<string, boolean>;
}

export class StreamIntent {
  private readonly filePath: string | undefined;
  private readonly userStopped = new Set<string>();
  private readonly freedOn = new Map<string, boolean>();

  constructor(options: StreamIntentOptions = {}) {
    this.filePath = options.filePath;
    this.load();
  }

  isUserStopped(id: string): boolean {
    return this.userStopped.has(id);
  }

  /** Records a person's stop (true) or start (false). Writes the file; throws if it cannot be written. */
  setUserStopped(id: string, stopped: boolean): void {
    const before = this.userStopped.has(id);
    if (before === stopped) return;
    if (stopped) this.userStopped.add(id);
    else this.userStopped.delete(id);
    try {
      this.save();
    } catch (err) {
      if (before) this.userStopped.add(id);
      else this.userStopped.delete(id);
      throw err;
    }
  }

  /** The last FreeD state set through picam, or null when it was never set. */
  getFreedOn(id: string): boolean | null {
    return this.freedOn.has(id) ? this.freedOn.get(id)! : null;
  }

  /** Records a FreeD state. A failure to write is logged by the caller, not fatal: the camera state is what counts. */
  setFreedOn(id: string, on: boolean): void {
    const before = this.freedOn.get(id);
    this.freedOn.set(id, on);
    try {
      this.save();
    } catch (err) {
      if (before === undefined) this.freedOn.delete(id);
      else this.freedOn.set(id, before);
      throw err;
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<Stored>;
      for (const [id, v] of Object.entries(parsed.userStopped ?? {})) if (v === true) this.userStopped.add(id);
      for (const [id, v] of Object.entries(parsed.freedOn ?? {})) if (typeof v === "boolean") this.freedOn.set(id, v);
    } catch {
      // An unreadable file means no remembered intent. The stop is then lost, which is logged by the caller on the next stop.
    }
  }

  private save(): void {
    if (!this.filePath) return;
    const data: Stored = {
      userStopped: Object.fromEntries([...this.userStopped].map((id) => [id, true])),
      freedOn: Object.fromEntries(this.freedOn)
    };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
    fs.renameSync(tmp, this.filePath);
  }
}
