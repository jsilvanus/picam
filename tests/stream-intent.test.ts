import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CameraService, FreedTargetMissingError } from "../src/camera-service.js";
import { PresetStore } from "../src/preset-store.js";
import { StreamIntent } from "../src/stream-intent.js";

function tempFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "picam-intent-")), "stream-state.json");
}

/** The camera itself, for a stop that bypasses picam's own commands (a fault, not a person). */
function adapterOf(cams: CameraService, id: string): { stopStream(): Promise<void> } {
  return (cams as unknown as { cameras: Map<string, { stopStream(): Promise<void> }> }).cameras.get(id)!;
}

function service(file: string, opts: { keepStreams?: string[]; freedTarget?: { addr: string; port: number } | null } = {}) {
  return new CameraService({
    mode: "simulation",
    keepStreams: opts.keepStreams ?? ["cam1"],
    freedTarget: opts.freedTarget === null ? undefined : (opts.freedTarget ?? { addr: "192.168.1.78", port: 40000 }),
    streamIntentFilePath: file,
    presetStore: new PresetStore({})
  });
}

test("StreamIntent keeps a stop across instances and reads a missing file as empty", () => {
  const file = tempFile();
  const a = new StreamIntent({ filePath: file });
  assert.equal(a.isUserStopped("cam1"), false);
  a.setUserStopped("cam1", true);
  a.setFreedOn("cam2", false);
  const b = new StreamIntent({ filePath: file });
  assert.equal(b.isUserStopped("cam1"), true);
  assert.equal(b.getFreedOn("cam2"), false);
  assert.equal(b.getFreedOn("cam1"), null);
  b.setUserStopped("cam1", false);
  assert.equal(new StreamIntent({ filePath: file }).isUserStopped("cam1"), false);
});

test("an unreadable intent file means nothing remembered, not a crash", () => {
  const file = tempFile();
  fs.writeFileSync(file, "{not json");
  const s = new StreamIntent({ filePath: file });
  assert.equal(s.isUserStopped("cam1"), false);
});

test("keep-streams restarts a push nobody stopped", async () => {
  const cams = service(tempFile());
  await cams.startStream("cam1");
  // Stopped behind picam's back (the camera itself, a fault): no remembered stop, so it is restarted.
  await adapterOf(cams, "cam1").stopStream();
  assert.equal(await cams.keepStream("cam1"), true);
});

test("a stop pressed by a person sticks: keep-streams leaves the camera off", async () => {
  const cams = service(tempFile());
  await cams.startStream("cam1");
  await cams.stopStream("cam1");
  assert.equal(await cams.keepStream("cam1"), false);
  assert.equal((await cams.readStreamState("cam1")).userStopped, true);
});

test("a stop still sticks over a picam restart", async () => {
  const file = tempFile();
  const first = service(file);
  await first.startStream("cam1");
  await first.stopStream("cam1");
  const restarted = service(file);
  assert.equal(await restarted.keepStream("cam1"), false);
});

test("a start from a person clears the remembered stop, so keep-streams works again", async () => {
  const file = tempFile();
  const cams = service(file);
  await cams.startStream("cam1");
  await cams.stopStream("cam1");
  await cams.startStream("cam1");
  assert.equal((await cams.readStreamState("cam1")).userStopped, false);
  await adapterOf(cams, "cam1").stopStream();
  assert.equal(await cams.keepStream("cam1"), true);
});

test("RTMP start and stop do not change FreeD", async () => {
  const cams = service(tempFile());
  await cams.setFreed("cam1", true, { camId: 101, addr: "192.168.1.78", port: 40000 });
  await cams.startStream("cam1");
  await cams.stopStream("cam1");
  assert.equal((await cams.getFreed("cam1")).enabled, true);
  await cams.setFreed("cam1", false);
  await cams.startStream("cam1");
  await cams.stopStream("cam1");
  assert.equal((await cams.getFreed("cam1")).enabled, false);
});

test("FreeD on and off are their own commands; on needs a configured target", async () => {
  const cams = service(tempFile());
  const on = await cams.switchFreed("cam1", true);
  assert.equal(on.enabled, true);
  assert.equal(on.addr, "192.168.1.78");
  assert.equal((await cams.switchFreed("cam1", false)).enabled, false);

  const noTarget = service(tempFile(), { freedTarget: null });
  await assert.rejects(() => noTarget.switchFreed("cam1", true), FreedTargetMissingError);
  // Off never needs a target.
  assert.equal((await noTarget.switchFreed("cam1", false)).enabled, false);
});

test("recovery turns FreeD back on after a restart, unless FreeD was last set off", async () => {
  const cams = service(tempFile());
  await cams.startStream("cam1");
  await adapterOf(cams, "cam1").stopStream();
  // Never set: recovery restores FreeD on, as the old stream-start did.
  assert.equal(await cams.keepStream("cam1"), true);
  assert.equal((await cams.getFreed("cam1")).enabled, true);

  const file = tempFile();
  const off = service(file);
  await off.setFreed("cam1", false);
  await off.startStream("cam1");
  await adapterOf(off, "cam1").stopStream();
  assert.equal(await off.keepStream("cam1"), true);
  assert.equal((await off.getFreed("cam1")).enabled, false);
});
