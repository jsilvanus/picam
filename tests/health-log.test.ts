import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HealthLog } from "../src/health-log.js";
import { HealthTracker } from "../src/camera-health.js";

const good = { visca: true, http: true, rtsp: true };
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "picam-hl-")), "health.jsonl");
const lines = (f: string) => fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("health log: heartbeat when fine, a line per failing round, change lines with okForMs", () => {
  let t = 0;
  const f = tmp();
  const log = new HealthLog({ filePath: f, heartbeatMs: 600_000, now: () => t });
  const h = new HealthTracker("cam1", { now: () => t });
  const step = (p: typeof good) => { const c = h.record(p); log.round(h.get(), Boolean(c)); t += 15_000; };
  step(good); // first line: heartbeat
  for (let i = 0; i < 10; i++) step(good); // 150 s, no line
  assert.equal(lines(f).length, 1);
  for (let i = 0; i < 6; i++) step({ ...good, visca: false });
  const all = lines(f);
  assert.equal(all[0].kind, "heartbeat");
  assert.ok(all.slice(1).every((l) => l.failing.includes("visca")));
  assert.deepEqual(all.filter((l) => l.kind === "change").map((l) => l.state), ["degraded", "frozen"]);
  log.event("cam1", "power-cycle", { port: "14" });
  assert.deepEqual(lines(f).at(-1), { at: new Date(t).toISOString(), kind: "event", camera: "cam1", action: "power-cycle", port: "14" });
});

test("health log: rotates at maxBytes and keeps only `keep` old files", () => {
  const f = tmp();
  const log = new HealthLog({ filePath: f, maxBytes: 2_000, keep: 2 });
  for (let i = 0; i < 200; i++) log.event("cam2", "x", { i });
  assert.ok(fs.statSync(f).size <= 2_000);
  assert.ok(fs.existsSync(`${f}.1`) && fs.existsSync(`${f}.2`));
  assert.equal(fs.existsSync(`${f}.3`), false);
  assert.equal(lines(f).at(-1).i, 199);
});

test("health log: an unwritable path never throws", () => {
  const file = tmp();
  fs.writeFileSync(file, "x"); // a file where the log's directory should be
  const log = new HealthLog({ filePath: path.join(file, "health.jsonl") });
  assert.doesNotThrow(() => log.event("cam1", "x"));
});
