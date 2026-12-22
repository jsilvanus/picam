import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActivityLog } from "../src/activity-log.js";
import { CameraActivityRecorder } from "../src/camera-activity.js";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "picam-act-")), "camera-activity.jsonl");
const lines = (f: string) => fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("activity log: appends, rotates at maxBytes and keeps only `keep` old files", () => {
  const f = tmp();
  const log = new ActivityLog({ filePath: f, maxBytes: 2_000, keep: 2 });
  for (let i = 0; i < 200; i++) log.append({ at: new Date(i).toISOString(), kind: "x", i });
  assert.ok(fs.statSync(f).size <= 2_000);
  assert.ok(fs.existsSync(`${f}.1`) && fs.existsSync(`${f}.2`));
  assert.equal(fs.existsSync(`${f}.3`), false);
  assert.equal(lines(f).at(-1).i, 199);
});

test("activity log: deletes rotated files older than the retention period", () => {
  const f = tmp();
  const day = 24 * 3600 * 1000;
  let now = Date.parse("2026-12-22T00:00:00Z");
  const log = new ActivityLog({ filePath: f, maxBytes: 300, keep: 5, retentionMs: 30 * day, now: () => now });
  for (let i = 0; i < 10; i++) log.append({ at: new Date(now).toISOString(), kind: "x", i });
  const old = `${f}.1`;
  assert.ok(fs.existsSync(old));
  // Age the rotated files by 31 days, then write again: prune removes them on the next rotation.
  const past = new Date(now - 31 * day);
  for (let i = 1; i <= 5; i++) if (fs.existsSync(`${f}.${i}`)) fs.utimesSync(`${f}.${i}`, past, past);
  now += 1000;
  log.prune();
  for (let i = 1; i <= 5; i++) assert.equal(fs.existsSync(`${f}.${i}`), false, `rotated ${i} should be gone`);
  assert.ok(fs.existsSync(f));
});

test("activity log: read filters by camera and kind, newest first, and skips torn lines", () => {
  const f = tmp();
  const log = new ActivityLog({ filePath: f });
  log.append({ at: "2026-12-22T08:00:00.000Z", kind: "sample", camera: "cam1" });
  log.append({ at: "2026-12-22T08:01:00.000Z", kind: "change", camera: "cam2", field: "streaming", from: false, to: true });
  fs.appendFileSync(f, '{"at":"2026-12-22T08:02:00.000Z","kind":"sam'); // torn line after a power cut
  new ActivityLog({ filePath: f }).append({ at: "2026-12-22T08:03:00.000Z", kind: "sample", camera: "cam2" }); // a restart
  const cam2 = log.read({ camera: "cam2" });
  assert.deepEqual(cam2.map((e) => e["at"]), ["2026-12-22T08:03:00.000Z", "2026-12-22T08:01:00.000Z"]);
  const changes = log.read({ kind: "change" });
  assert.equal(changes.length, 1);
  const since = log.read({ since: Date.parse("2026-12-22T08:00:30Z") });
  assert.equal(since.length, 2);
  assert.equal(log.read({ limit: 1 }).length, 1);
});

test("recorder: writes change lines, counts commands per interval and resets them after a sample", async () => {
  const f = tmp();
  let t = Date.parse("2026-12-22T08:00:00Z");
  const log = new ActivityLog({ filePath: f, now: () => t });
  const rec = new CameraActivityRecorder({
    log,
    intervalMs: 60_000,
    now: () => t,
    sample: async () => ({
      cameras: [{ camera: "cam1", connection: "connected", streamTarget: true, keepStream: true, freedOn: true,
        health: "ok", probes: { visca: true, http: true, rtsp: true }, probeMs: null, mediamtx: { ready: true, readers: 2 } }],
      global: { freed: { listening: true, port: 40001 } }
    })
  });
  rec.command("cam1", "recallPreset", { ok: true, ms: 120 });
  rec.command("cam1", "recallPreset", { ok: false, ms: 300, error: "timeout" });
  rec.state("cam1", { streaming: false, freedOn: false });
  rec.state("cam1", { streaming: true, freedOn: false });
  await rec.tick();
  const all = lines(f);
  const change = all.find((l) => l.kind === "change" && l.field === "streaming" && l.to === true);
  assert.ok(change, "streaming change written");
  const sample = all.find((l) => l.kind === "sample");
  assert.equal(sample.commands.recallPreset.count, 2);
  assert.equal(sample.commands.recallPreset.errors, 1);
  assert.equal(sample.mediamtx.readers, 2);
  assert.equal(all.find((l) => l.kind === "global").freed.port, 40001);
  t += 60_000;
  await rec.tick();
  const second = lines(f).filter((l) => l.kind === "sample").at(-1);
  assert.deepEqual(second.commands, {});
});

test("recorder: a change to frozen writes a freeze line with the minutes before it", async () => {
  const f = tmp();
  const log = new ActivityLog({ filePath: f });
  const rec = new CameraActivityRecorder({
    log,
    ringSize: 3,
    sample: async () => ({
      cameras: [{ camera: "cam2", connection: "connected", streamTarget: true, keepStream: false, freedOn: true,
        health: "ok", probes: null, probeMs: null, mediamtx: null }]
    })
  });
  for (let i = 0; i < 5; i++) await rec.tick();
  rec.command("cam2", "setFreed", { ok: true, ms: 10 });
  rec.health("cam2", "ok", "frozen", { failing: ["visca"], okForMs: 900_000 });
  const all = lines(f);
  const freeze = all.find((l) => l.kind === "freeze");
  assert.equal(freeze.camera, "cam2");
  assert.equal(freeze.before.length, 3, "ring keeps the last 3 samples");
  assert.equal(freeze.lastCommands[0].name, "setFreed");
  assert.ok(all.some((l) => l.kind === "change" && l.field === "health" && l.to === "frozen"));
});

test("recorder: never throws when the sampler fails", async () => {
  const f = tmp();
  const rec = new CameraActivityRecorder({ log: new ActivityLog({ filePath: f }), sample: async () => { throw new Error("boom"); } });
  await rec.tick();
  assert.equal(fs.existsSync(f), false);
});

test("activity log: a torn last line is not joined to the next entry after a restart", () => {
  const f = tmp();
  fs.writeFileSync(f, '{"at":"2026-12-22T08:00:00.000Z","kind":"sam'); // no newline: cut off mid-write
  const log = new ActivityLog({ filePath: f });
  log.append({ at: "2026-12-22T08:05:00.000Z", kind: "sample", camera: "cam1" });
  const good = log.read({ kind: "sample" });
  assert.equal(good.length, 1);
  assert.equal(good[0]!["at"], "2026-12-22T08:05:00.000Z");
});
