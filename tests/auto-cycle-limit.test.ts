import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutoCycleGuard } from "../src/auto-cycle-guard.js";
import { PipoePowerCycler } from "../src/power-cycler.js";
import { CameraService } from "../src/camera-service.js";
import { PresetStore } from "../src/preset-store.js";

function fakePipoe() {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ port: 1, poe: true }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "picam-cuts-")), "auto-cycle-state.json");
}

type Adapters = Map<string, { probe: () => Promise<{ visca: boolean; http: boolean; rtsp: boolean }> }>;

function serviceWith(opts: {
  now: () => number;
  calls: string[];
  fetchFn: typeof fetch;
  events?: unknown[];
  stateFilePath?: string;
  maxCuts?: number;
  stableMs?: number;
}) {
  return new CameraService({
    mode: "simulation",
    powerCycler: new PipoePowerCycler({ baseUrl: "http://pipoe", ports: { cam1: "1", cam2: "2" }, fetchFn: opts.fetchFn }),
    presetStore: new PresetStore({}),
    eventBroker: { emit: (e: unknown) => opts.events?.push(e) } as never,
    healthOptions: { frozenAfterMs: 0, viscaHungAfterMs: 0, recoverRounds: 1 },
    autoCycle: {
      offMs: 1_000,
      cooldownMs: 0,
      isLive: async () => false,
      now: opts.now,
      maxCuts: opts.maxCuts,
      stableMs: opts.stableMs ?? 600_000,
      stateFilePath: opts.stateFilePath,
      coincidenceMs: 0
    }
  });
}

test("guard: a camera gets two automatic cuts, the third is refused, other cameras are not affected", () => {
  const g = new AutoCycleGuard({ maxCuts: 2 });
  assert.equal(g.canCut("cam1"), true);
  g.recordCut("cam1");
  g.recordCut("cam1");
  assert.equal(g.canCut("cam1"), false, "limit reached");
  assert.equal(g.canCut("cam2"), true);
});

test("guard: a stable ok period resets the count; a flapping camera never does", () => {
  let t = 0;
  const g = new AutoCycleGuard({ maxCuts: 2, stableMs: 600_000, now: () => t });
  g.recordCut("cam1");
  g.recordCut("cam1");
  // Flapping: ok for 5 min, frozen, ok for 5 min, frozen... never 10 min of ok in a row.
  for (let i = 0; i < 6; i++) {
    g.observe("cam1", "ok");
    t += 300_000;
    g.observe("cam1", "ok");
    g.observe("cam1", "frozen");
    t += 1_000;
  }
  assert.equal(g.canCut("cam1"), false, "flapping does not reset the count");
  // Now a real stable recovery: ok for the full stable period.
  g.observe("cam1", "ok");
  t += 600_000;
  g.observe("cam1", "ok");
  assert.equal(g.count("cam1"), 0, "stable ok resets the count");
  assert.equal(g.canCut("cam1"), true);
});

test("guard: a degraded camera does not count as stable", () => {
  let t = 0;
  const g = new AutoCycleGuard({ maxCuts: 1, stableMs: 1_000, now: () => t });
  g.recordCut("cam1");
  g.observe("cam1", "ok");
  t += 500;
  g.observe("cam1", "degraded");
  t += 5_000;
  g.observe("cam1", "ok");
  assert.equal(g.canCut("cam1"), false, "the stable clock restarted after degraded");
});

test("guard: the count survives a restart through its file", () => {
  const file = tmpFile();
  const first = new AutoCycleGuard({ maxCuts: 2, filePath: file });
  first.recordCut("cam1");
  first.recordCut("cam1");
  const after = new AutoCycleGuard({ maxCuts: 2, filePath: file });
  assert.equal(after.count("cam1"), 2);
  assert.equal(after.canCut("cam1"), false, "a restart grants no new allowance");
});

test("guard: a failed save refuses the cut; an unreadable file refuses every cut", () => {
  const file = tmpFile();
  const g = new AutoCycleGuard({ maxCuts: 2, filePath: file });
  fs.mkdirSync(`${file}.tmp`, { recursive: true }); // makes the save fail
  assert.throws(() => g.recordCut("cam1"));
  assert.equal(g.count("cam1"), 0, "count rolled back when the save failed");
  fs.rmSync(`${file}.tmp`, { recursive: true });

  const bad = tmpFile();
  fs.writeFileSync(bad, "{not json");
  assert.equal(new AutoCycleGuard({ maxCuts: 2, filePath: bad }).canCut("cam1"), false);
});

test("auto-cycle: third freeze is not cut; it asks once and the count survives a restart", async () => {
  const { calls, fetchFn } = fakePipoe();
  const events: Array<{ type: string; data: { recovery?: string } }> = [];
  const file = tmpFile();
  let now = 0;
  const s = serviceWith({ now: () => now, calls: [], fetchFn, events, stateFilePath: file, maxCuts: 2 });
  assert.equal(await s.maybeAutoCycle("cam1"), "cycled");
  assert.equal(await s.maybeAutoCycle("cam1"), "cycled");
  assert.equal(await s.maybeAutoCycle("cam1"), "limit-reached");
  assert.equal(await s.maybeAutoCycle("cam1"), "limit-reached");
  assert.equal(calls.length, 2, "no third cut");
  await s.close();

  // Restart: a new service reads the saved count and still refuses.
  const restarted = serviceWith({ now: () => now, calls, fetchFn, stateFilePath: file, maxCuts: 2 });
  assert.equal(await restarted.maybeAutoCycle("cam1"), "limit-reached");
  assert.equal(calls.length, 2, "a restart does not cut more than the limit");
  await restarted.close();
});

test("auto-cycle: a second camera gets its own allowance", async () => {
  const { calls, fetchFn } = fakePipoe();
  const s = serviceWith({ now: () => 0, calls: [], fetchFn, maxCuts: 1 });
  assert.equal(await s.maybeAutoCycle("cam1"), "cycled");
  assert.equal(await s.maybeAutoCycle("cam1"), "limit-reached");
  assert.equal(await s.maybeAutoCycle("cam2"), "cycled");
  assert.equal(calls.length, 2);
  await s.close();
});

test("auto-cycle: a wider outage (two frozen at once) makes no cut and asks", async () => {
  const { calls, fetchFn } = fakePipoe();
  const events: Array<{ type: string; data: { recovery?: string } }> = [];
  const s = serviceWith({ now: () => 0, calls: [], fetchFn, events });
  assert.equal(await s.maybeAutoCycle("cam1", { wideOutage: true }), "wide-outage");
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0, "no health event without a running health monitor, as for live");
  await s.close();
});

test("auto-cycle: two cameras frozen in one probe round make no cut; one frozen camera is cut", async () => {
  const wide = fakePipoe();
  const wideEvents: Array<{ type: string; data: { recovery?: string } }> = [];
  const w = serviceWith({ now: () => 0, calls: [], fetchFn: wide.fetchFn, events: wideEvents });
  const wAdapters = (w as unknown as { cameras: Adapters }).cameras;
  for (const id of ["cam1", "cam2"]) wAdapters.get(id)!.probe = async () => ({ visca: false, http: false, rtsp: false });
  w.startHealthMonitor(3_600_000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(wide.calls.length, 0, "no automatic cut for a wider outage");
  assert.equal(wideEvents.filter((e) => e.data.recovery === "approval-needed").length, 2, "each frozen camera asks once");
  await w.close();

  const single = fakePipoe();
  const s = serviceWith({ now: () => 0, calls: [], fetchFn: single.fetchFn });
  const sAdapters = (s as unknown as { cameras: Adapters }).cameras;
  sAdapters.get("cam1")!.probe = async () => ({ visca: false, http: false, rtsp: false });
  sAdapters.get("cam2")!.probe = async () => ({ visca: true, http: true, rtsp: true });
  s.startHealthMonitor(3_600_000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(single.calls.length, 1, "one frozen camera is cut once");
  assert.match(single.calls[0]!, /ports\/1\/cycle/);
  await s.close();
});

test("auto-cycle: a live broadcast still asks, and the cut count is not used up", async () => {
  const { calls, fetchFn } = fakePipoe();
  const s = new CameraService({
    mode: "simulation",
    powerCycler: new PipoePowerCycler({ baseUrl: "http://pipoe", fetchFn }),
    presetStore: new PresetStore({}),
    autoCycle: { isLive: async () => true, now: () => 0, maxCuts: 2 }
  });
  assert.equal(await s.maybeAutoCycle("cam1"), "approval-needed");
  assert.equal(calls.length, 0);
  await s.close();
});

test("auto-cycle status: counts, last cut and the reason picam last asked", async () => {
  const { fetchFn } = fakePipoe();
  let now = 1_000;
  const s = serviceWith({ now: () => now, calls: [], fetchFn, maxCuts: 1 });
  assert.equal(s.autoCycleStatus("cam1").enabled, true);
  assert.equal(s.autoCycleStatus("cam1").pending, null);
  assert.equal(await s.maybeAutoCycle("cam1"), "cycled");
  const after = s.autoCycleStatus("cam1");
  assert.equal(after.cuts, 1);
  assert.equal(after.maxCuts, 1);
  assert.equal(after.lastCutAt, new Date(1_000).toISOString());
  assert.equal(after.pending, null);
  now += 1;
  assert.equal(await s.maybeAutoCycle("cam1"), "limit-reached");
  assert.equal(s.autoCycleStatus("cam1").pending?.reason, "limit");
  await s.close();
});
