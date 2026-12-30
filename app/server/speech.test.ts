import { expect, test } from "bun:test";
import { FakeComfy } from "../fake-comfy/fake.ts";
import { ComfyClient } from "./comfy.ts";
import { assetRoutes } from "./export.ts";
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
    routes: assetRoutes(config),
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
    const multiId = crypto.randomUUID();
    const multi = await fetch(`${server.url}/api/batches`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "x-batch-id": multiId }),
      body: JSON.stringify({ kind: "speech", lines: ["Repeat.", "Repeat."], direction: "Quiet urgency", takes: 2 }),
    });
    expect(multi.status).toBe(201);
    const multiJobs = (await multi.json() as { batch: { jobs: { id: string; speechLine: number; speechTake: number }[] } }).batch.jobs;
    expect(multiJobs.map(({ speechLine, speechTake }) => [speechLine, speechTake])).toEqual([[1, 1], [1, 2], [2, 1], [2, 2]]);
    const exportZip = (id: string, ids: (string | undefined)[]) => fetch(`${server.url}/api/batches/${id}/voice-export`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ jobs: ids }),
    });
    expect((await exportZip(multiId, [multiJobs[0]?.id, multiJobs[2]?.id])).status).toBe(409);
    for (let index = 0; index < 24; index++) {
      await tracker?.tick();
      await Bun.sleep(30);
    }
    expect((await exportZip(multiId, [multiJobs[0]?.id])).status).toBe(400);
    expect((await exportZip(multiId, [multiJobs[0]?.id, multiJobs[1]?.id])).status).toBe(400);
    expect((await exportZip(multiId, [result.batch.jobs[0]?.id, multiJobs[2]?.id])).status).toBe(400);
    const archive = await exportZip(multiId, [multiJobs[2]?.id, multiJobs[1]?.id]);
    expect(archive.status).toBe(200);
    expect(archive.headers.get("content-type")).toBe("application/zip");
    await archive.arrayBuffer();
    const legacy = await exportZip(batch, [result.batch.jobs[1]?.id]);
    expect(legacy.status).toBe(200);
    await legacy.arrayBuffer();
    const queueLines = (count: number) => fetch(`${server.url}/api/batches`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "x-batch-id": crypto.randomUUID() }),
      body: JSON.stringify({ kind: "speech", lines: Array<string>(count).fill("Repeat."), direction: "Quiet urgency", takes: 4 }),
    });
    expect((await queueLines(11)).status).toBe(400);
    const largest = await queueLines(10);
    expect(largest.status).toBe(201);
    expect((await largest.json() as { batch: { jobs: unknown[] } }).batch.jobs).toHaveLength(40);
    expect((await queueLines(1)).status).toBe(409);
    await tracker?.tick();
    const queued = (await (await fetch(`${server.url}/api/jobs?media=speech`, { headers: authHeaders() })).json()) as { jobs: { state: string }[] };
    expect(queued.jobs.filter((job) => job.state === "pending")).toHaveLength(28);

    now += 1;
    const modelId = crypto.randomUUID();
    const model = await fetch(`${server.url}/api/batches`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", "x-batch-id": modelId }),
      body: JSON.stringify({
        kind: "prompt", prompts: ["Wooden cube"], presets: { faces: 5000, tex: 1024, variants: 1, style: false, seed: null },
      }),
    });
    expect(model.status).toBe(201);
    await tracker?.tick();
    const modelBatch = await fetch(`${server.url}/api/jobs?batch=${modelId}`, { headers: authHeaders() });
    expect((await modelBatch.json() as { jobs: { state: string }[] }).jobs[0]?.state).toBe("submitted");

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
