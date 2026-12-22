import test from "node:test";
import assert from "node:assert/strict";
import { PipoePowerCycler } from "../src/power-cycler.js";

test("pipoe portState: reads one port and returns null when pipoe is silent", async () => {
  const seen: string[] = [];
  const ok = new PipoePowerCycler({
    baseUrl: "http://pipoe.test/",
    apiKey: "k",
    ports: { cam1: "14" },
    fetchFn: (async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${(init?.headers as Record<string, string>)?.authorization}`);
      return new Response(JSON.stringify({ port: 14, powerW: 6.5, link: "up", status: "delivering", poeEnabled: true }), { status: 200 });
    }) as typeof fetch
  });
  const s = await ok.portState("cam1");
  assert.deepEqual(s, { powerW: 6.5, link: "up", status: "delivering", poeEnabled: true });
  assert.equal(seen[0], "http://pipoe.test/api/v1/poe/ports/14 Bearer k");

  const down = new PipoePowerCycler({
    baseUrl: "http://pipoe.test",
    fetchFn: (async () => { throw new Error("refused"); }) as unknown as typeof fetch
  });
  assert.equal(await down.portState("cam2"), null);
});
