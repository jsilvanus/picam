import test from "node:test";
import assert from "node:assert/strict";
import { CameraService, type AutoCycleOptions } from "../src/camera-service.js";
import { PipoePowerCycler } from "../src/power-cycler.js";
import { PresetStore } from "../src/preset-store.js";

type Probe = { visca: boolean; http: boolean; rtsp: boolean };
type Adapters = Map<string, { probe: () => Promise<Probe> }>;

const OK: Probe = { visca: true, http: true, rtsp: true };
const FROZEN: Probe = { visca: false, http: false, rtsp: false };

function fakePipoe() {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ port: 1, poe: true }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A service with the health monitor running on a fast round interval, and a clock the test moves by hand. */
type OnAir = (id: string) => Promise<"off-air" | "on-air" | "unknown">;

/** Pass onAir: undefined explicitly to run with no on-air check at all. */
function liveService(opts: Partial<AutoCycleOptions> & { onAir?: OnAir | undefined }) {
  const pipoe = fakePipoe();
  const events: Array<{ type: string; data: { recovery?: string } }> = [];
  const clock = { t: 0 };
  const auto: AutoCycleOptions = {
    offMs: 1_000,
    cooldownMs: 900_000,
    maxCuts: 2,
    stableMs: 600_000,
    coincidenceMs: 60_000,
    isLive: async () => true,
    now: () => clock.t,
    ...opts,
    onAirCheck: "onAir" in opts ? opts.onAir : async () => "off-air"
  };
  const s = new CameraService({
    mode: "simulation",
    powerCycler: new PipoePowerCycler({ baseUrl: "http://pipoe", ports: { cam1: "1", cam2: "2" }, fetchFn: pipoe.fetchFn }),
    presetStore: new PresetStore({}),
    eventBroker: { emit: (e: unknown) => events.push(e as never) } as never,
    healthOptions: { frozenAfterMs: 0, viscaHungAfterMs: 0, recoverRounds: 1 },
    autoCycle: auto
  });
  const probes = (s as unknown as { cameras: Adapters }).cameras;
  const state: Record<string, Probe> = { cam1: OK, cam2: OK };
  for (const id of ["cam1", "cam2"]) probes.get(id)!.probe = async () => state[id]!;
  return { s, pipoe, events, clock, state };
}

test("live, off air: a frozen camera is cut automatically", async () => {
  const { s, pipoe, state, clock } = liveService({});
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40);
  clock.t = 70_000; // past the coincidence window: nothing else froze
  await sleep(40);
  await s.close();
  assert.equal(pipoe.calls.filter((u) => /ports\/1\/cycle/.test(u)).length, 1, "cam1 cut exactly once (cooldown holds the rest)");
  assert.equal(pipoe.calls.filter((u) => /ports\/2\//.test(u)).length, 0, "cam2 untouched");
});

test("live, on air: a frozen camera is not cut and the reason is on air", async () => {
  const { s, pipoe, state, clock } = liveService({ onAir: async () => "on-air" });
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40);
  clock.t = 70_000;
  await sleep(40);
  const status = s.autoCycleStatus("cam1");
  await s.close();
  assert.equal(pipoe.calls.length, 0, "no cut while on air");
  assert.equal(status.pending?.reason, "on-air");
  assert.equal(status.cuts, 0);
});

test("live, on-air state unknown (no check, or it fails): asks as before, no cut", async () => {
  const none = liveService({ onAir: undefined });
  none.s.startHealthMonitor(10);
  none.state.cam1 = FROZEN;
  await sleep(40);
  none.clock.t = 70_000;
  await sleep(40);
  assert.equal(none.s.autoCycleStatus("cam1").pending?.reason, "live");
  await none.s.close();
  assert.equal(none.pipoe.calls.length, 0);

  const failing = liveService({
    onAir: async () => {
      throw new Error("pigateway down");
    }
  });
  failing.s.startHealthMonitor(10);
  failing.state.cam1 = FROZEN;
  await sleep(40);
  failing.clock.t = 70_000;
  await sleep(40);
  assert.equal(failing.s.autoCycleStatus("cam1").pending?.reason, "live");
  await failing.s.close();
  assert.equal(failing.pipoe.calls.length, 0);
});

test("live, broadcast state unknown (pitube unreachable): no cut even when off air", async () => {
  const { s, pipoe, state, clock } = liveService({
    isLive: async () => {
      throw new Error("pitube unreachable");
    }
  });
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40);
  clock.t = 70_000;
  await sleep(40);
  assert.equal(s.autoCycleStatus("cam1").pending?.reason, "live");
  await s.close();
  assert.equal(pipoe.calls.length, 0);
});

test("live: the on-air state is checked again right before the cut", async () => {
  let checks = 0;
  const { s, pipoe, state, clock } = liveService({
    onAir: async () => {
      checks++;
      // First look off air, second look (just before the cut) on air.
      return checks === 1 ? "off-air" : "on-air";
    }
  });
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40);
  clock.t = 70_000;
  await sleep(40);
  await s.close();
  assert.ok(checks >= 2, "checked at least twice");
  assert.equal(pipoe.calls.length, 0, "no cut when the picture went on air between the checks");
  assert.equal(s.autoCycleStatus("cam1").cuts, 0, "the cut count is not used up");
});

test("live, off air: the cut limit still applies", async () => {
  const { s, pipoe } = liveService({ maxCuts: 1, cooldownMs: 0 });
  assert.equal(await s.maybeAutoCycle("cam1"), "cycled");
  assert.equal(await s.maybeAutoCycle("cam1"), "limit-reached");
  assert.equal(pipoe.calls.length, 1);
  await s.close();
});

test("not live: cut as before, with no on-air check", async () => {
  let checked = false;
  const { s, pipoe, state, clock } = liveService({
    isLive: async () => false,
    onAir: async () => {
      checked = true;
      return "on-air";
    }
  });
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40);
  clock.t = 70_000;
  await sleep(40);
  await s.close();
  assert.equal(checked, false);
  assert.equal(pipoe.calls.filter((u) => /ports\/1\/cycle/.test(u)).length, 1);
});

test("two cameras frozen a few seconds apart, in different rounds: no cut", async () => {
  const { s, pipoe, state, clock } = liveService({ isLive: async () => false });
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40); // cam1 frozen at clock 0, inside its window
  clock.t = 5_000;
  state.cam2 = FROZEN; // cam2 freezes five seconds later, in a later round
  await sleep(40);
  clock.t = 70_000; // cam1's window has passed, but cam2 froze within 60 s of it
  await sleep(40);
  const reasons = [s.autoCycleStatus("cam1").pending?.reason, s.autoCycleStatus("cam2").pending?.reason];
  await s.close();
  assert.equal(pipoe.calls.length, 0, "no automatic cut for a wider outage");
  assert.deepEqual(reasons, ["wide-outage", "wide-outage"]);
});

test("one camera frozen: waits out the coincidence window, then is cut", async () => {
  const { s, pipoe, state, clock } = liveService({ isLive: async () => false });
  s.startHealthMonitor(10);
  state.cam1 = FROZEN;
  await sleep(40);
  assert.equal(pipoe.calls.length, 0, "held during the window");
  clock.t = 60_000;
  await sleep(40);
  await s.close();
  assert.equal(pipoe.calls.filter((u) => /ports\/1\/cycle/.test(u)).length, 1);
});
