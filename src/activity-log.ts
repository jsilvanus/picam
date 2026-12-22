import fs from "node:fs";
import path from "node:path";

export interface ActivityLogOptions {
  /** JSON-lines file; rotated to <file>.1 … <file>.<keep> when it passes maxBytes. */
  filePath: string;
  /** Size that triggers a rotation (default 4 MB). Rotation renames files; nothing is rewritten. */
  maxBytes?: number;
  /** Rotated files kept (default 12, about 48 MB at the default size). */
  keep?: number;
  /** Rotated files whose last write is older than this are deleted (default 30 days). */
  retentionMs?: number;
  now?: () => number;
}

export interface ActivityReadOptions {
  camera?: string | undefined;
  kind?: string | undefined;
  /** Epoch ms; entries older than this are not returned. */
  since?: number | undefined;
  /** Newest entries first, at most this many (default 200, max 2000). */
  limit?: number | undefined;
}

/**
 * Append-only, size-capped JSON-lines record of camera activity (state changes, command counts, minute samples).
 * Writes are appends only, so the SD card sees no rewrites. Never throws: a log that cannot be written must not stop picam.
 */
export class ActivityLog {
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly retentionMs: number;
  private readonly now: () => number;
  private size = -1;
  /** True when the file ends in a torn line (no newline after a power cut): the next write starts a new line. */
  private needsNewline = false;

  constructor(private readonly options: ActivityLogOptions) {
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    this.keep = Math.max(1, options.keep ?? 12);
    this.retentionMs = options.retentionMs ?? 30 * 24 * 3600 * 1000;
    this.now = options.now ?? Date.now;
  }

  append(entry: Record<string, unknown>): void {
    const line = `${JSON.stringify(entry)}\n`;
    try {
      if (this.size < 0) {
        fs.mkdirSync(path.dirname(this.options.filePath), { recursive: true });
        this.size = fs.existsSync(this.options.filePath) ? fs.statSync(this.options.filePath).size : 0;
        this.needsNewline = this.size > 0 && !this.endsWithNewline();
      }
      if (this.size + line.length > this.maxBytes && this.size > 0) this.rotate();
      fs.appendFileSync(this.options.filePath, this.needsNewline ? `\n${line}` : line);
      this.needsNewline = false;
      this.size += Buffer.byteLength(line);
    } catch {
      this.size = -1; // re-read the size next time; the line is lost, picam carries on
    }
  }

  /** Deletes rotated files older than the retention period. Called on every rotation and at start-up. */
  prune(): void {
    const cutoff = this.now() - this.retentionMs;
    for (let i = 1; i <= this.keep; i++) {
      const file = `${this.options.filePath}.${i}`;
      try {
        if (fs.existsSync(file) && fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
      } catch {
        // ignore: retention is best effort
      }
    }
  }

  /** Reads entries newest first, across the current and rotated files. */
  read(options: ActivityReadOptions = {}): Array<Record<string, unknown>> {
    const limit = Math.min(2000, Math.max(1, options.limit ?? 200));
    const out: Array<Record<string, unknown>> = [];
    const files = [this.options.filePath, ...Array.from({ length: this.keep }, (_, i) => `${this.options.filePath}.${i + 1}`)];
    outer: for (const file of files) {
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const raw = lines[i];
        if (!raw) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue; // a torn last line after a power cut
        }
        const at = Date.parse(String(entry["at"] ?? ""));
        if (options.since !== undefined && Number.isFinite(at) && at < options.since) break outer;
        if (options.camera !== undefined && entry["camera"] !== options.camera) continue;
        if (options.kind !== undefined && entry["kind"] !== options.kind) continue;
        out.push(entry);
        if (out.length >= limit) break outer;
      }
    }
    return out;
  }

  private endsWithNewline(): boolean {
    const fd = fs.openSync(this.options.filePath, "r");
    try {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, fs.fstatSync(fd).size - 1);
      return b[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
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
    this.needsNewline = false;
    this.prune();
  }
}
