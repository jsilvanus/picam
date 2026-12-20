import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { PiCamClient } from "../src/client.js";

test("API routes handle camera listing and movements", async (t) => {
  const config = loadConfig({
    PICAM_MODE: "simulation",
    PICAM_PORT: "0" // ephemeral port
  });

  const { app, cameraService } = buildApp(config);
  t.after(async () => {
    await cameraService.close();
    await app.close();
  });

  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new PiCamClient(address);

  // 1. Health
  const health = await client.health();
  assert.equal(health.status, "ok");
  assert.equal(health.service, "picam");

  // 2. List cameras
  const list = await client.listCameras();
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0]?.id, "cam1");
  assert.equal(list.items[1]?.id, "cam2");

  // 3. Move camera
  const moveRes = await client.moveCamera("cam1", "up");
  assert.equal(moveRes.success, true);
  assert.equal(moveRes.action, "move:up");

  const camAfterMove = await client.getCamera("cam1");
  assert.ok(camAfterMove.position.tilt > 0);

  // 4. Zoom camera
  const zoomRes = await client.zoomCamera("cam1", "in");
  assert.equal(zoomRes.success, true);
  assert.equal(zoomRes.action, "zoom:in");

  // 5. Preset recall & save
  const saveRes = await client.savePreset("cam1", 3, "Pulpit");
  assert.equal(saveRes.success, true);

  const recallRes = await client.recallPreset("cam1", 3);
  assert.equal(recallRes.success, true);

  // 6. Focus & Power
  const focusRes = await client.setFocusMode("cam1", "manual");
  assert.equal(focusRes.success, true);

  const powerRes = await client.setPower("cam1", false);
  assert.equal(powerRes.success, true);

  // 7. On-demand read-only camera test
  const testRes = await client.testCamera("cam1");
  assert.equal(testRes.success, true);
  assert.deepEqual(testRes.probes, { visca: true, http: true, rtsp: true });
});

test("privacy blur on a sticky camera is re-applied after a preset recall", async (t) => {
  const config = loadConfig({ PICAM_MODE: "simulation", PICAM_BLUR_CAMERAS: "cam1", PICAM_BLUR_REAPPLY_MS: "20" });
  const { app, cameraService } = buildApp(config);
  t.after(async () => {
    await cameraService.close();
    await app.close();
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new PiCamClient(address);

  await client.setPrivacyBlur("cam1", true);
  await client.savePreset("cam1", 2, "Test");
  // Autofocus (as a recall may restore it) ends the blur flag in the adapter, the service re-applies it.
  await client.recallPreset("cam1", 2);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await client.getCamera("cam1")).privacyBlur, true);

  // An explicit off sticks: no re-apply after the next recall.
  await client.setPrivacyBlur("cam1", false);
  await client.recallPreset("cam1", 2);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await client.getCamera("cam1")).privacyBlur, false);
});
