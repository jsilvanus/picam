import test from "node:test";
import assert from "node:assert/strict";
import { onAirFromAtemState, readOnAir } from "../src/on-air.js";

const idle = {
  connected: true,
  programInput: 3,
  previewInput: 1,
  transition: { inTransition: false, remainingFrames: 0 },
  fadeToBlack: { fullyBlack: false, inTransition: false, remainingFrames: 0 },
  downstreamKeyers: [{ dsk: 1, onAir: false, tie: false, inTransition: false }]
};

test("on-air: another program input with nothing running is off air", () => {
  assert.equal(onAirFromAtemState(idle, 1), "off-air");
  assert.equal(onAirFromAtemState(idle, 2), "off-air");
});

test("on-air: the camera is the program input", () => {
  assert.equal(onAirFromAtemState({ ...idle, programInput: 1 }, 1), "on-air");
});

test("on-air: a running transition, fade or key counts as on air", () => {
  assert.equal(onAirFromAtemState({ ...idle, transition: { inTransition: true, remainingFrames: 10 } }, 1), "on-air");
  assert.equal(onAirFromAtemState({ ...idle, fadeToBlack: { fullyBlack: false, inTransition: true, remainingFrames: 4 } }, 1), "on-air");
  assert.equal(
    onAirFromAtemState({ ...idle, downstreamKeyers: [{ dsk: 1, onAir: true, tie: false, inTransition: false }] }, 1),
    "on-air"
  );
  assert.equal(
    onAirFromAtemState({ ...idle, downstreamKeyers: [{ dsk: 2, onAir: false, tie: false, inTransition: true }] }, 2),
    "on-air"
  );
});

test("on-air: missing, disconnected or odd state is unknown", () => {
  assert.equal(onAirFromAtemState(undefined, 1), "unknown");
  assert.equal(onAirFromAtemState(null, 1), "unknown");
  assert.equal(onAirFromAtemState("junk", 1), "unknown");
  assert.equal(onAirFromAtemState({ ...idle, connected: false }, 1), "unknown");
  assert.equal(onAirFromAtemState({ ...idle, programInput: null }, 1), "unknown");
  assert.equal(onAirFromAtemState({ connected: true, programInput: 3 }, 1), "off-air", "missing optional parts read as idle");
});

test("readOnAir: HTTP errors, timeouts and bad JSON are unknown; a good answer is decided", async () => {
  const urls: string[] = [];
  const ok = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify(idle), { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(await readOnAir("http://pigateway:3000/", 1, ok), "off-air");
  assert.equal(urls[0], "http://pigateway:3000/api/v1/atem", "trailing slash removed, no new ATEM connection");

  const notOk = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
  assert.equal(await readOnAir("http://pigateway:3000", 1, notOk), "unknown");

  const broken = (async () => new Response("{nope", { status: 200 })) as unknown as typeof fetch;
  assert.equal(await readOnAir("http://pigateway:3000", 1, broken), "unknown");

  const down = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  assert.equal(await readOnAir("http://pigateway:3000", 1, down), "unknown");
});
