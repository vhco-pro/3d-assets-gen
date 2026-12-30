import { expect, test } from "bun:test";
import { FakeComfy } from "../fake-comfy/fake.ts";
import { ComfyClient } from "./comfy.ts";
import { createServer } from "./http.ts";
import { authHeaders, testDirs } from "./testkit.ts";
import { Tracker } from "./tracker.ts";

test("directed speech uses the shared tracker, replays its batch and serves private WAV ranges", async () => {
  const dirs = testDirs();
  const fake = new FakeComfy({
    inputDir: dirs.config.comfyInputDir.replace(/\/asset-studio$/, ""),
    outputDir: dirs.config.comfyOutputDir.replace(/\/asset-studio$/, ""),
  });
  fake.start();
  const config = { ...dirs.config, comfyuiUrl: fake.url };
  let now = Date.now();
  let tracker: Tracker | undefined;
  const server = createServer(config, {
    tracker: (store) => (tracker = new Tracker({ store, config, comfy: new ComfyClient(fake.url), now: () => now })),
  });
  try {
    await tracker?.tick();
    const batch = crypto.randomUUID();
    const post = (direction: string) => fetch(`${server.url}/api/batches`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "x-batch-id": batch }),
      body: JSON.stringify({ kind: "speech", text: "The gate is still open.", direction, takes: 2 }),
    });
    const created = await post("Quiet urgency");
    expect(created.status).toBe(201);
    const result = await created.json() as { batch: { jobs: { id: string; seed: number }[] } };
    const replay = await post("Quiet urgency");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect((await post("Shout a warning")).status).toBe(409);
    expect(result.batch.jobs[1]?.seed).toBe(Number(result.batch.jobs[0]?.seed) + 1);
    for (let index = 0; index < 8; index++) {
      await tracker?.tick();
      await Bun.sleep(30);
    }
    const jobs = await fetch(`${server.url}/api/jobs?media=speech`, { headers: authHeaders() });
    expect((await jobs.json() as { jobs: { state: string }[] }).jobs.map((job) => job.state)).toEqual(["done", "done"]);
    const models = await fetch(`${server.url}/api/jobs`, { headers: authHeaders() });
    expect(await models.json()).toEqual({ jobs: [] });
    const wav = `${server.url}/api/assets/${result.batch.jobs[0]?.id ?? ""}/audio.wav`;
    expect((await fetch(wav)).status).toBe(401);
    const range = await fetch(wav, { headers: authHeaders({ range: "bytes=0-11" }) });
    expect(range.status).toBe(206);
    expect(new TextDecoder().decode(await range.arrayBuffer())).toMatch(/^RIFF....WAVE$/s);
    fake.speechAvailable = false;
    now += 10_001;
    await tracker?.tick();
    const health = await fetch(`${server.url}/api/health`).then((res) => res.json());
    expect(health).toMatchObject({ comfyui: "reachable", speech: false });
    const unavailable = await fetch(`${server.url}/api/batches`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "x-batch-id": crypto.randomUUID() }),
      body: JSON.stringify({ kind: "speech", text: "Stay close.", direction: "Quiet urgency", takes: 1 }),
    });
    expect(unavailable.status).toBe(503);
  } finally {
    await server.stop();
    fake.stop();
    dirs.cleanup();
  }
});
