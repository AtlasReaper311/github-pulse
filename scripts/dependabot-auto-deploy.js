#!/usr/bin/env node
/**
 * ADR-0020 Dependabot auto-deploy check waiter and drawer reporter.
 *
 * Waits for every other check run on a Dependabot commit to finish.
 * - All green: dispatches Deploy on main and exits 0.
 * - Any check fails, cancels, or times out after 30 minutes: does NOT deploy,
 *   writes one entry to atlas-notify's drawer (/notify/drawer only, never SMS),
 *   and exits 1 so the run visibly fails.
 */

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { argv, env as processEnv, exit } from "node:process";

export const DEFAULT_DRAWER_URL = "https://api.atlas-systems.uk/notify/drawer";
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_POLL_MS = 30 * 1000;

const OPEN_STATUSES = new Set(["queued", "in_progress", "waiting", "pending"]);
const BAD_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);

export function parseCheckRunsTsv(tsv) {
  const runs = [];
  for (const line of String(tsv || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name = "", status = "", conclusion = ""] = line.split("\t");
    runs.push({ name, status, conclusion: conclusion || null });
  }
  return runs;
}

export function classifyRuns(checkRuns, ownJob) {
  let total = 0;
  let open = 0;
  let bad = 0;
  for (const run of checkRuns || []) {
    if (ownJob && run.name === ownJob) continue;
    total += 1;
    if (OPEN_STATUSES.has(run.status)) open += 1;
    if (run.status === "completed" && BAD_CONCLUSIONS.has(run.conclusion)) bad += 1;
  }
  return { total, open, bad };
}

export function buildDrawerPayload({ repo, commit, reason }) {
  const shortSha = String(commit || "unknown").slice(0, 7) || "unknown";
  const isTimeout = reason === "checks_timed_out";
  const causeClass = isTimeout ? "checks_timed_out" : "checks_failed";
  const summary = isTimeout
    ? `Dependabot auto-deploy skipped for ${shortSha}: checks did not finish within 30 minutes.`
    : `Dependabot auto-deploy skipped for ${shortSha}: required checks did not pass.`;
  return {
    kind: "deploy",
    repo: String(repo || "").trim(),
    ref: shortSha,
    summary,
    cause_class: causeClass,
  };
}

export async function writeDrawerEntry({
  drawerUrl = DEFAULT_DRAWER_URL,
  token,
  payload,
  fetchImpl = fetch,
}) {
  if (!token) {
    console.error("NOTIFY_TOKEN is not set; skipping drawer entry.");
    return false;
  }
  let parsed;
  try {
    parsed = new URL(drawerUrl);
  } catch {
    throw new Error("Invalid drawer URL");
  }
  if (!parsed.pathname.endsWith("/notify/drawer")) {
    throw new Error("Drawer URL must target /notify/drawer only");
  }
  const response = await fetchImpl(parsed.toString(), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    console.error(`Drawer write returned HTTP ${response.status}.`);
    return false;
  }
  return true;
}

export async function runAutoDeploy({
  repo,
  commit,
  ownJob,
  token,
  drawerUrl = DEFAULT_DRAWER_URL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
  listChecks,
  dispatchDeploy,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  const deadline = now() + timeoutMs;
  console.log(`Dependabot merge ${commit} on main; waiting for its checks.`);

  for (;;) {
    const runs = await listChecks();
    const { total, open, bad } = classifyRuns(runs, ownJob);

    if (bad > 0) {
      console.error(`A check on ${commit} did not pass; not deploying.`);
      const payload = buildDrawerPayload({ repo, commit, reason: "checks_failed" });
      let drawerWritten = false;
      try {
        drawerWritten = await writeDrawerEntry({ drawerUrl, token, payload, fetchImpl });
      } catch {
        console.error("Drawer write failed.");
      }
      return { ok: false, deployed: false, reason: "checks_failed", drawerWritten };
    }

    if (total > 0 && open === 0) {
      console.log(`All checks on ${commit} passed; starting Deploy.`);
      await dispatchDeploy();
      return { ok: true, deployed: true, reason: "passed", drawerWritten: false };
    }

    if (now() >= deadline) {
      console.error(`Checks on ${commit} did not finish within 30 minutes; not deploying.`);
      const payload = buildDrawerPayload({ repo, commit, reason: "checks_timed_out" });
      let drawerWritten = false;
      try {
        drawerWritten = await writeDrawerEntry({ drawerUrl, token, payload, fetchImpl });
      } catch {
        console.error("Drawer write failed.");
      }
      return { ok: false, deployed: false, reason: "checks_timed_out", drawerWritten };
    }

    await sleep(pollMs);
  }
}

function defaultListChecks(repo, commit) {
  const tsv = execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repo}/commits/${commit}/check-runs?per_page=100`,
      "--jq",
      '.check_runs[] | [.name, .status, (.conclusion // "")] | @tsv',
    ],
    { encoding: "utf8" },
  );
  return parseCheckRunsTsv(tsv);
}

function defaultDispatchDeploy(repo) {
  execFileSync("gh", ["workflow", "run", "deploy.yml", "--repo", repo, "--ref", "main"], {
    stdio: "inherit",
  });
}

async function main() {
  const repo = processEnv.REPO || "";
  const commit = processEnv.COMMIT || "";
  const ownJob = processEnv.OWN_JOB || "Start Deploy for a Dependabot merge";
  const token = processEnv.NOTIFY_TOKEN || "";
  const drawerUrl = processEnv.NOTIFY_DRAWER_URL || DEFAULT_DRAWER_URL;
  if (!repo || !commit) {
    console.error("REPO and COMMIT are required.");
    exit(1);
  }
  const result = await runAutoDeploy({
    repo,
    commit,
    ownJob,
    token,
    drawerUrl,
    listChecks: () => defaultListChecks(repo, commit),
    dispatchDeploy: () => defaultDispatchDeploy(repo),
  });
  exit(result.ok ? 0 : 1);
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  main().catch(() => {
    console.error("Auto-deploy check failed unexpectedly.");
    exit(1);
  });
}
