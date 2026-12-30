import { expect, test } from "bun:test";
import { FakeComfy } from "../fake-comfy/fake.ts";
import { ComfyClient } from "./comfy.ts";
import { assetRoutes } from "./export.ts";
import { createServer } from "./http.ts";
import { authHeaders, TEST_TOKEN, testDirs } from "./testkit.ts";
import { Tracker } from "./tracker.ts";
import type { JobView } from "./jobs.ts";
import { measureVoiceWave } from "./voice-wave.ts";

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
    fake.restart();
    fake.stop();
    dirs.cleanup();
  }
});

test("structured voice waits for a compatible worker and delivers verified measured WAVs", async () => {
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
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(server.url + path, {
    method: "POST", headers: authHeaders({ "content-type": "application/json", ...headers }), body: JSON.stringify(body),
  });
  const batch = crypto.randomUUID();
  const list = async () => {
    const res = await fetch(`${server.url}/api/jobs?media=speech&batch=${batch}`, { headers: authHeaders() });
    return (await res.json() as { jobs: JobView[] }).jobs;
  };
  const submit = (body: unknown, id = batch) => post("/api/batches", body, { "x-batch-id": id });
  const path = `/api/batches/${batch}`;
  const request = {
    kind: "speech", lines: ["Wait (softly) here.", "Follow me. [breath]"], takes: 1,
    language: "English", generation_tuning: { seed: 4294967295, top_p: 1 },
    voice_identity: { timbre: "warm" }, output: { sample_rate: 48000 },
  };
  try {
    await tracker?.tick();
    expect(await (await fetch(`${server.url}/api/health`)).json()).toMatchObject({
      structuredSpeech: true, speechModes: ["design"], speechCheckpoints: { design: "5ecdb67327fd37bb2e042aab12ff7391903235d3" },
    });
    expect((await submit({ ...request, mode: "clone" })).status).toBe(422);
    expect((await submit({ kind: "speech", text: "Hello.", direction: "Quiet.", takes: 1, generationTuning: { seed: 314 } })).status).toBe(422);
    expect((await submit({ ...request, lines: ["[laughs]"] })).status).toBe(422);
    expect((await submit({ ...request, text: "Hello." })).status).toBe(422);
    const created = await submit(request);
    expect(created.status).toBe(201);
    const first = (await list())[0];
    if (!first) throw new Error("Missing first dialogue job");
    expect(await list()).toMatchObject([
      { prompt: "Wait here.", seed: 4294967295, mode: "design", sample_rate: null, duration_sec: null },
      { prompt: "Follow me.", seed: 0, mode: "design", sample_rate: null, duration_sec: null },
    ]);
    const deterministic = await submit(request, crypto.randomUUID());
    expect((await deterministic.json() as { batch: { jobs: JobView[] } }).batch.jobs.map((job) => job.seed)).toEqual([4294967295, 0]);
    expect((await submit(request)).status).toBe(200);
    expect((await submit({ ...request, output: { sample_rate: 24000 } })).status).toBe(409);

    fake.speechProtocol = 1;
    now += 10_001;
    await tracker?.tick();
    expect(await (await fetch(`${server.url}/api/health`)).json()).toMatchObject({
      speech: true, structuredSpeech: false, speechModes: ["design"], speechCheckpoints: {},
    });
    expect((await submit(request, crypto.randomUUID())).status).toBe(503);
    expect((await submit({ kind: "speech", text: "Legacy (unchanged).", direction: "Quiet.", takes: 1 }, crypto.randomUUID())).status).toBe(201);
    expect((await post(`/api/jobs/${first.id}/cancel`, {})).status).toBe(202);
    await tracker?.tick();
    expect((await list())[0]?.state).toBe("cancelled");
    expect((await post(`/api/jobs/${first.id}/retry`, {})).status).toBe(202);
    for (let i = 0; i < 10; i++) {
      await tracker?.tick();
      await Bun.sleep(30);
    }
    expect((await list()).map((job) => job.state)).toEqual(["pending", "pending"]);

    fake.speechProtocol = 2;
    now += 10_001;
    for (let i = 0; i < 60; i++) {
      await tracker?.tick();
      if ((await list()).every((job) => job.state === "done")) break;
      await Bun.sleep(30);
    }
    expect(await list()).toMatchObject([
      { id: first.id, state: "done", sample_rate: 48000, duration_sec: 1, seed: first.seed, generation_tuning: { top_p: 1, max_new_tokens: 384 } },
      { state: "done", sample_rate: 48000, duration_sec: 1 },
    ]);
    expect((await fetch(server.url + path + "/transfer", { method: "POST" })).status).toBe(401);
    const transfer = await post(path + "/transfer", {});
    expect(transfer.status).toBe(200);
    const manifest = await transfer.json() as { id: string; files: { name: string; url: string }[] };
    expect(manifest.files.map((file) => file.name)).toEqual(["line-001-take-1.wav", "line-002-take-1.wav"]);
    const reported = await Promise.all(manifest.files.map(async ({ name, url }) => {
      const file = await fetch(server.url + url, { headers: authHeaders() });
      expect(file.status).toBe(200);
      const bytes = new Uint8Array(await file.arrayBuffer());
      expect(measureVoiceWave(bytes)).toEqual({ sample_rate: 48000, duration_sec: 1 });
      return { name, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
    }));
    expect((await post(path + "/receipt", { id: manifest.id, files: reported.slice(1) })).status).toBe(409);
    expect(await (await post(path + "/receipt", { id: manifest.id, files: reported })).json()).toEqual({ verified: true, deleteAt: null });
    expect((await list()).every((job) => job.batchDeleteAt === null && job.state === "done")).toBe(true);
    const client = Bun.spawn(["python3", "scripts/download-batch.py", server.url, batch, dirs.root], {
      env: { ...process.env, ASSET_STUDIO_TOKEN: TEST_TOKEN }, stdout: "pipe", stderr: "pipe",
    });
    const output = await new Response(client.stdout).json() as { verified: boolean; files: number };
    expect(await client.exited).toBe(0);
    expect(output).toMatchObject({ verified: true, files: 2 });
  } finally {
    await server.stop();
    fake.restart();
    fake.stop();
    dirs.cleanup();
  }
}, 15_000);
