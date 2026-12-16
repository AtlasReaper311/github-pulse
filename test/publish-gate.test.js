import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The production job is allowed to start only for the explicit publish step.
// Expectations below are the current workflow, not a second copy of its if.

const DEV_PUSH_IS_ALLOWED = true;
const DISPATCH_OFF_MAIN_IS_ALLOWED = true;

const source = readFileSync(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
  "utf8",
);

const PUBLISH_PIN = "d1b1b308301c1413788a201bbcc128e117495f8d";

const CONDITIONS = {
  "github.event_name == 'workflow_dispatch' || github.ref_name != 'main'": (event, ref) =>
    event === "workflow_dispatch" || ref !== "main",
  "github.event_name == 'workflow_dispatch'": (event) => event === "workflow_dispatch",
  "github.event_name == 'workflow_dispatch' && github.ref_name == 'main'": (event, ref) =>
    event === "workflow_dispatch" && ref === "main",
  "always() && (needs.checks-passed.result == 'success' || needs.checks-passed.result == 'skipped') && (github.event_name == 'workflow_dispatch' || github.ref_name != 'main')":
    (event, ref) => event === "workflow_dispatch" || ref !== "main",
};

function jobBlocks(text) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  return text.slice(jobsAt + "\njobs:\n".length).split(/\n(?= {2}[a-z0-9-]+:\n)/);
}

function jobCondition(block) {
  const match = block.match(/\n {4}if: \$\{\{([^}]+)\}\}/);
  if (!match) {
    return null;
  }
  return match[1].replace(/\s+/g, " ").trim().replaceAll('"', "'");
}

function allows(condition, event, ref) {
  if (!condition) {
    return true;
  }
  const rule = CONDITIONS[condition];
  if (!rule) {
    throw new Error(`unrecognised publish condition: ${condition}`);
  }
  return rule(event, ref);
}

function deployingJob(text) {
  const deploy = jobBlocks(text).find((block) => /\n {4}uses:/.test(block));
  if (!deploy) {
    throw new Error("deploy workflow has no reusable deploy job");
  }
  return deploy;
}

function starts(text, event, ref) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  const trigger = text.slice(0, jobsAt);
  if (!new RegExp("^ {2}" + event + ":", "m").test(trigger)) {
    return false;
  }
  if (event === "push") {
    const start = trigger.search(/^ {2}push:/m);
    const rest = trigger.slice(start);
    const boundary = rest.slice(1).search(/\n {2}[a-z]/);
    const block = boundary < 0 ? rest : rest.slice(0, boundary + 1);
    const bracket = block.match(/branches:\s*\[([^\]]+)\]/);
    if (!bracket) {
      throw new Error("push trigger has no branch list");
    }
    const names = bracket[1].split(",").map((name) => name.trim().replace(/['"]/g, ""));
    if (!names.includes(ref)) {
      return false;
    }
  }
  return allows(jobCondition(deployingJob(text)), event, ref);
}

function explicitPublishAllowed(text) {
  if (!starts(text, "workflow_dispatch", "main") || starts(text, "push", "main")) {
    return false;
  }
  const waiting = jobBlocks(text).filter((block) => block.includes("ATLAS_PUBLISH_WAIT_SECONDS"));
  if (waiting.length !== 1) {
    return false;
  }
  const gate = waiting[0];
  const condition = jobCondition(gate);
  if (!allows(condition, "workflow_dispatch", "main")) {
    return false;
  }
  if (allows(condition, "push", "main") || allows(condition, "push", "dev")) {
    return false;
  }
  if (!gate.includes(`ref: ${PUBLISH_PIN}`)) {
    return false;
  }
  if (!gate.includes('ATLAS_PUBLISH_WAIT_SECONDS: "1800"')) {
    return false;
  }
  if (!gate.includes("\n    timeout-minutes: 35\n")) {
    return false;
  }
  if (!gate.includes("decision != 'publish'") || !gate.includes("require_publish_checks.py")) {
    return false;
  }
  const deploy = deployingJob(text);
  if (!deploy.includes("\n    needs: [checks-passed]\n")) {
    return false;
  }
  if (!deploy.includes(`deploy-worker.yml@${PUBLISH_PIN}`)) {
    return false;
  }
  if (!deploy.includes("caller_event: ${{ github.event_name }}")) {
    return false;
  }
  return !text.includes("c129326d68fcec0481eb475c4b101d6a3ffe7eb7");
}

function usesPublishGate(text) {
  return (
    text.includes("require_publish_checks.py") ||
    text.includes("/.github/workflows/deploy-worker.yml@") ||
    text.includes("/.github/workflows/validate-static.yml@")
  );
}

test("a valid production publish is allowed", () => {
  assert.equal(starts(source, "workflow_dispatch", "main"), true);
  assert.equal(usesPublishGate(source), true);
  assert.equal(explicitPublishAllowed(source), true);
});

test("a push to main is refused", () => {
  assert.equal(starts(source, "push", "main"), false);
});

test("any other main event is refused", () => {
  for (const event of ["pull_request", "workflow_run", "schedule"]) {
    assert.equal(starts(source, event, "main"), false, event);
  }
});

test("a dev push still publishes dev", () => {
  assert.equal(starts(source, "push", "dev"), DEV_PUSH_IS_ALLOWED);
});

test("a dispatch off main still starts the deploy job", () => {
  assert.equal(starts(source, "workflow_dispatch", "dev"), DISPATCH_OFF_MAIN_IS_ALLOWED);
});

test("a push-to-main workflow is detected", () => {
  const invalid = [
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  deploy:",
    "    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@example",
    "",
  ].join("\n");
  assert.equal(starts(invalid, "push", "main"), true);
  assert.equal(starts(source, "push", "main"), false);
  assert.equal(explicitPublishAllowed(invalid), false);
});

test("an invalid explicit publish is refused", () => {
  assert.equal(
    explicitPublishAllowed(source.replace('          ATLAS_PUBLISH_WAIT_SECONDS: "1800"\n', "")),
    false,
  );
  assert.equal(
    explicitPublishAllowed(source.replaceAll(PUBLISH_PIN, "c129326d68fcec0481eb475c4b101d6a3ffe7eb7")),
    false,
  );
  assert.equal(
    explicitPublishAllowed(source.replace("timeout-minutes: 35", "timeout-minutes: 10")),
    false,
  );
  const waitOnPush = [
    "on:",
    "  push:",
    "    branches: [dev]",
    "  workflow_dispatch:",
    "jobs:",
    "  deploy:",
    "    needs: [checks-passed]",
    "    if: ${{ github.event_name == 'workflow_dispatch' || github.ref_name != 'main' }}",
    "    timeout-minutes: 35",
    "    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@" + PUBLISH_PIN,
    "    with:",
    "      caller_event: ${{ github.event_name }}",
    "    steps:",
    "      - env:",
    '          ATLAS_PUBLISH_WAIT_SECONDS: "1800"',
    "        run: python3 .atlas-publish-gate/scripts/require_publish_checks.py",
    "      - if: ${{ steps.decide.outputs.decision != 'publish' }}",
    "        run: exit 1",
    "",
  ].join("\n");
  assert.equal(explicitPublishAllowed(waitOnPush), false);
});
