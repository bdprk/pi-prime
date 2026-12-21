import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerSlotPool, waitForJob, type BackgroundJob } from "../src/codemode/jobs.ts";

test("codemode cancellation reaches queued workers and job polls even when another listener stops propagation", async t => {
  const controller = new AbortController();
  const { signal } = controller;
  signal.addEventListener("abort", event => event.stopImmediatePropagation());

  const pool = createWorkerSlotPool(() => 0);
  t.after(() => pool.cancelQueued());
  const deadline = performance.now() + 60_000;
  while (pool.acquire(0, undefined, 0) === "admitted") {}
  const queued = pool.acquire(deadline, undefined, 0, signal);
  const job = { settleWaiters: new Set<() => void>() } as BackgroundJob;
  const poll = waitForJob(job, 60_000, signal);
  t.after(() => { for (const settle of job.settleWaiters) settle(); });

  controller.abort();
  assert.equal(await Promise.race([queued, "still queued"]), "aborted");
  assert.equal(job.settleWaiters.size, 0);
  assert.deepEqual(await poll, { kind: "aborted" });
});
