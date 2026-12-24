import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

test("ATEM inputs have no default: a camera stays off until its input is set", () => {
  const c = loadConfig({});
  assert.equal(c.atemInputs.cam1, undefined);
  assert.equal(c.atemInputs.cam2, undefined);
});

test("ATEM inputs are read from the env when set; invalid values stay unset", () => {
  const c = loadConfig({ PICAM_ATEM_INPUT_CAM1: "5", PICAM_ATEM_INPUT_CAM2: "junk" });
  assert.equal(c.atemInputs.cam1, 5);
  assert.equal(c.atemInputs.cam2, undefined);
  assert.equal(loadConfig({ PICAM_ATEM_INPUT_CAM1: "0" }).atemInputs.cam1, undefined);
});
