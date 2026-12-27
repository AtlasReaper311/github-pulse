import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildDrawerPayload,
  classifyRuns,
  DEFAULT_DRAWER_URL,
  parseCheckRunsTsv,
  runAutoDeploy,
  writeDrawerEntry,
} from "../scripts/dependabot-auto-deploy.js";

const workflow = readFileSync(
  new URL("../.github/workflows/dependabot-auto-deploy.yml", import.meta.url),
  "utf8",
);

const automerge = readFileSync(
  new URL("../.github/workflows/dependabot-automerge.yml", import.meta.url),
  "utf8",
);

test("workflow uses existing NOTIFY_TOKEN, keeps check wait, and never alters automerge", () => {
  assert.ok(workflow.includes("vars.DEPENDABOT_AUTODEPLOY_ENABLED == 'true'"));
  assert.ok(workflow.includes("NOTIFY_TOKEN: ${{ secrets.NOTIFY_TOKEN }}"));
  assert.ok(workflow.includes("node scripts/dependabot-auto-deploy.js"));
  assert.ok(workflow.includes("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"));
  assert.ok(workflow.includes("actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"));
  assert.ok(!workflow.includes("exit 0"));
  assert.ok(!workflow.includes("DEPENDABOT_AUTOMERGE_ENABLED"));
  assert.ok(automerge.includes("vars.DEPENDABOT_AUTOMERGE_ENABLED == 'true'"));
});

test("parseCheckRunsTsv and classifyRuns ignore own job and count open and failed checks", () => {
  const tsv = [
    "Start Deploy for a Dependabot merge\tin_progress\t",
    "Worker validation\tcompleted\tsuccess",
    "CodeQL\tqueued\t",
  ].join("\n");
  const runs = parseCheckRunsTsv(tsv);
  assert.deepEqual(classifyRuns(runs, "Start Deploy for a Dependabot merge"), {
    total: 2,
    open: 1,
    bad: 0,
  });
});

test("dispatches Deploy and writes no drawer entry when checks wait and pass", async () => {
  const snapshots = [
    [
      { name: "Start Deploy for a Dependabot merge", status: "in_progress", conclusion: null },
      { name: "Worker validation", status: "in_progress", conclusion: null },
    ],
    [
      { name: "Start Deploy for a Dependabot merge", status: "in_progress", conclusion: null },
      { name: "Worker validation", status: "completed", conclusion: "success" },
    ],
  ];
  let idx = 0;
  let deployed = 0;
  let sleeps = 0;
  const requests = [];

  const result = await runAutoDeploy({
    repo: "AtlasReaper311/github-pulse",
    commit: "abcdef1234567890",
    ownJob: "Start Deploy for a Dependabot merge",
    token: "test-token",
    listChecks: () => snapshots[idx++],
    dispatchDeploy: () => {
      deployed += 1;
    },
    fetchImpl: async (url, opts) => {
      requests.push({ url, opts });
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    },
    sleep: async () => {
      sleeps += 1;
    },
  });

  assert.deepEqual(result, { ok: true, deployed: true, reason: "passed", drawerWritten: false });
  assert.equal(deployed, 1);
  assert.equal(sleeps, 1);
  assert.equal(requests.length, 0);
});

test("fails the run and writes one drawer entry without deploying when a check fails", async () => {
  let deployed = 0;
  const requests = [];

  const result = await runAutoDeploy({
    repo: "AtlasReaper311/github-pulse",
    commit: "1234567890abcdef",
    ownJob: "Start Deploy for a Dependabot merge",
    token: "test-token",
    listChecks: () => [
      { name: "Start Deploy for a Dependabot merge", status: "in_progress", conclusion: null },
      { name: "Worker validation", status: "completed", conclusion: "failure" },
    ],
    dispatchDeploy: () => {
      deployed += 1;
    },
    fetchImpl: async (url, opts) => {
      requests.push({ url, opts });
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    },
    sleep: async () => {},
  });

  assert.deepEqual(result, { ok: false, deployed: false, reason: "checks_failed", drawerWritten: true });
  assert.equal(deployed, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, DEFAULT_DRAWER_URL);
  assert.equal(requests[0].opts.method, "POST");
  assert.equal(requests[0].opts.headers.Authorization, "Bearer test-token");
  const body = JSON.parse(requests[0].opts.body);
  assert.deepEqual(body, {
    kind: "deploy",
    repo: "AtlasReaper311/github-pulse",
    ref: "1234567",
    summary: "Dependabot auto-deploy skipped for 1234567: required checks did not pass.",
    cause_class: "checks_failed",
  });
});

test("fails the run and writes one drawer entry without deploying when checks time out", async () => {
  let deployed = 0;
  let clock = 0;
  const requests = [];

  const result = await runAutoDeploy({
    repo: "AtlasReaper311/github-pulse",
    commit: "fedcba9876543210",
    ownJob: "Start Deploy for a Dependabot merge",
    token: "test-token",
    timeoutMs: 60000,
    pollMs: 30000,
    listChecks: () => [
      { name: "Worker validation", status: "in_progress", conclusion: null },
    ],
    dispatchDeploy: () => {
      deployed += 1;
    },
    fetchImpl: async (url, opts) => {
      requests.push({ url, opts });
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });

  assert.deepEqual(result, { ok: false, deployed: false, reason: "checks_timed_out", drawerWritten: true });
  assert.equal(deployed, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, DEFAULT_DRAWER_URL);
  const body = JSON.parse(requests[0].opts.body);
  assert.equal(body.kind, "deploy");
  assert.equal(body.cause_class, "checks_timed_out");
  assert.equal(body.ref, "fedcba9");
});

test("writeDrawerEntry refuses non-drawer endpoints so it can never trigger SMS alerts", async () => {
  const payload = buildDrawerPayload({
    repo: "AtlasReaper311/github-pulse",
    commit: "abcdef1234567890",
    reason: "checks_failed",
  });
  await assert.rejects(
    () =>
      writeDrawerEntry({
        drawerUrl: "https://api.atlas-systems.uk/notify",
        token: "test-token",
        payload,
      }),
    /\/notify\/drawer/,
  );
});
