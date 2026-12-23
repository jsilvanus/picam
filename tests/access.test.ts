import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { decide, readAccessKeys, readEnforceMode, routeLevel, levelFromAuthorization } from "../src/access.js";

const KEYS = {
  PICAM_KEY_VIEW: "key-view",
  PICAM_KEY_CONTENT_CREATION: "key-content",
  PICAM_KEY_OPERATE: "key-operate",
  PICAM_KEY_SETUP: "key-setup",
  PICAM_KEY_ADMIN: "key-admin",
};

function appFor(mode: string | undefined) {
  const env: Record<string, string> = { PICAM_MODE: "simulation", PICAM_PORT: "0", ...KEYS };
  if (mode !== undefined) env.PICAM_ACCESS_ENFORCE = mode;
  const built = buildApp(loadConfig(env));
  return built;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

test("picam access: flag and keys are read per app prefix", () => {
  assert.equal(readEnforceMode({}, "PICAM"), "off");
  assert.equal(readEnforceMode({ PICAM_ACCESS_ENFORCE: "log" }, "PICAM"), "log");
  const keys = readAccessKeys(KEYS, "PICAM");
  assert.equal(levelFromAuthorization("Bearer key-setup", keys), "setup");
});

test("picam access: classes cover the write routes", () => {
  assert.equal(routeLevel("POST", "/api/v1/cameras/:cameraId/move"), "operate");
  assert.equal(routeLevel("POST", "/api/v1/cameras/:cameraId/power"), "setup");
  assert.equal(routeLevel("PUT", "/api/v1/cameras/:cameraId/settings/image"), "setup");
  assert.equal(routeLevel("GET", "/api/v1/cameras/:cameraId/settings"), "view");
  assert.equal(routeLevel("DELETE", "/api/v1/cameras/:cameraId"), "admin");
  const keys = readAccessKeys(KEYS, "PICAM");
  assert.equal(decide("POST", "/api/v1/cameras/:cameraId/move", "Bearer key-setup", keys).allowed, true);
  assert.equal(decide("POST", "/api/v1/cameras/:cameraId/power", "Bearer key-operate", keys).status, 403);
});

test("picam access off: requests are served without a token", async (t) => {
  const { app, cameraService } = appFor(undefined);
  t.after(async () => { await cameraService.close(); await app.close(); });
  const res = await app.inject({ method: "POST", url: "/api/v1/cameras/cam1/stream/stop", payload: {} });
  assert.notEqual(res.statusCode, 401);
  assert.notEqual(res.statusCode, 403);
});

test("picam access log: refused requests are still served", async (t) => {
  const { app, cameraService } = appFor("log");
  t.after(async () => { await cameraService.close(); await app.close(); });
  const res = await app.inject({ method: "POST", url: "/api/v1/cameras/cam1/stream/stop", payload: {} });
  assert.notEqual(res.statusCode, 401);
  assert.notEqual(res.statusCode, 403);
});

test("picam access on: 401 without token, 403 when too low, served when matching; health open", async (t) => {
  const { app, cameraService } = appFor("on");
  t.after(async () => { await cameraService.close(); await app.close(); });
  assert.equal((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/health" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/cameras" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/cameras", headers: bearer("key-view") })).statusCode, 200);
  const none = await app.inject({ method: "POST", url: "/api/v1/cameras/cam1/stream/stop", payload: {} });
  assert.equal(none.statusCode, 401);
  const low = await app.inject({ method: "POST", url: "/api/v1/cameras/cam1/stream/stop", headers: bearer("key-view"), payload: {} });
  assert.equal(low.statusCode, 403);
  const ok = await app.inject({ method: "POST", url: "/api/v1/cameras/cam1/stream/stop", headers: bearer("key-operate"), payload: {} });
  assert.notEqual(ok.statusCode, 401);
  assert.notEqual(ok.statusCode, 403);
  const setupOnly = await app.inject({ method: "POST", url: "/api/v1/cameras/cam1/power", headers: bearer("key-operate"), payload: {} });
  assert.equal(setupOnly.statusCode, 403);
});
