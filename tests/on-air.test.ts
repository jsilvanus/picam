import test from "node:test";
import assert from "node:assert/strict";
import { onAirFromAtemState, readOnAir } from "../src/on-air.js";

const plainDetail = { programSource: "plain", pictureInPicture: false, upstreamKeyers: [] };
const idle = {
  connected: true,
  programInput: 3,
  previewInput: 1,
  transition: { inTransition: false, remainingFrames: 0 },
  fadeToBlack: { fullyBlack: false, inTransition: false, remainingFrames: 0 },
  downstreamKeyers: [{ dsk: 1, onAir: false, tie: false, inTransition: false }],
  onAirDetail: plainDetail
};
const withDetail = (d: unknown) => ({ ...idle, onAirDetail: d });

test("on-air: another plain program input with nothing running is off air", () => {
  assert.equal(onAirFromAtemState(idle, 1), "off-air");
  assert.equal(onAirFromAtemState(idle, 2), "off-air");
});

test("on-air: the camera is the program input", () => {
  assert.equal(onAirFromAtemState({ ...idle, programInput: 1 }, 1), "on-air");
});

test("on-air: a running transition or fade counts as on air", () => {
  assert.equal(onAirFromAtemState({ ...idle, transition: { inTransition: true, remainingFrames: 10 } }, 1), "on-air");
  assert.equal(onAirFromAtemState({ ...idle, fadeToBlack: { fullyBlack: false, inTransition: true, remainingFrames: 4 } }, 1), "on-air");
});

test("on-air: a downstream key on air or moving counts as on air", () => {
  assert.equal(onAirFromAtemState({ ...idle, downstreamKeyers: [{ dsk: 1, onAir: true, tie: false, inTransition: false }] }, 1), "on-air");
  assert.equal(onAirFromAtemState({ ...idle, downstreamKeyers: [{ dsk: 2, onAir: false, tie: false, inTransition: true }] }, 2), "on-air");
});

test("on-air: SuperSource or a media player as program is on air; an unknown source is unknown", () => {
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, programSource: "superSource" }), 1), "on-air");
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, programSource: "media" }), 1), "on-air");
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, programSource: "unknown" }), 1), "unknown");
});

test("on-air: picture-in-picture on is on air; not known is unknown", () => {
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, pictureInPicture: true }), 1), "on-air");
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, pictureInPicture: "unknown" }), 1), "unknown");
});

test("on-air: upstream keyers not known are unknown; a DVE on air or moving is on air", () => {
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: "unknown" }), 1), "unknown");
  const dve = { keyer: 1, onAir: true, inTransition: false, fillSource: 3, kind: "dve" };
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: [dve] }), 1), "on-air");
  const moving = { ...dve, onAir: false, inTransition: true, kind: "dve" };
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: [moving] }), 1), "on-air");
});

test("on-air: an upstream key on air with unknown fill is on air; one whose fill is the camera is on air", () => {
  const unknownFill = { keyer: 1, onAir: true, inTransition: false, fillSource: null, kind: "normal" };
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: [unknownFill] }), 1), "on-air");
  const camFill = { keyer: 2, onAir: true, inTransition: false, fillSource: 1, kind: "normal" };
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: [camFill] }), 1), "on-air");
});

test("on-air: an upstream key on air with a known other fill, or off, does not put the camera on air", () => {
  const otherFill = { keyer: 1, onAir: true, inTransition: false, fillSource: 3, kind: "normal" };
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: [otherFill] }), 1), "off-air");
  const off = { keyer: 1, onAir: false, inTransition: false, fillSource: null, kind: "unknown" };
  assert.equal(onAirFromAtemState(withDetail({ ...plainDetail, upstreamKeyers: [off] }), 1), "off-air");
});

test("on-air: without onAirDetail from pigateway the answer is unknown, even when the rest looks idle", () => {
  const { onAirDetail: _omit, ...noDetail } = idle;
  assert.equal(onAirFromAtemState(noDetail, 1), "unknown");
});

test("on-air: missing, disconnected or odd state is unknown", () => {
  assert.equal(onAirFromAtemState(undefined, 1), "unknown");
  assert.equal(onAirFromAtemState(null, 1), "unknown");
  assert.equal(onAirFromAtemState("junk", 1), "unknown");
  assert.equal(onAirFromAtemState({ ...idle, connected: false }, 1), "unknown");
  assert.equal(onAirFromAtemState({ ...idle, programInput: null }, 1), "unknown");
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
