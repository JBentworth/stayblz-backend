const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const yaml = require("js-yaml");

const root = path.join(__dirname, "..");
const workflowsDir = path.join(root, ".github/workflows");
const MAX_WORKFLOW_DISPATCH_INPUTS = 25;

const FEATURE_FLAG_NAMES = [
  "FEATURE_BARN_ASSISTANT",
  "FEATURE_QUICKBOOKS_IMPORT",
  "FEATURE_AI_COLLECTIONS",
  "FEATURE_BANK_LINK",
  "FEATURE_GUEST_ACH",
  "FEATURE_CATALOG_PAYWALL",
  "FEATURE_HIP_AI_PAYWALL",
  "FEATURE_PAYWALL_WINBACK",
  "NOMINATION_CHECKS",
  "NOMINATIONS_BULK_VERIFY",
  "NOMINATIONS_HUB_REFRESH",
  "FEATURE_NOMINATION_MAIL",
  "FEATURE_QH_CATALOGS",
  "CATALOG_RESOLVE_ONLINE",
  "FEATURE_TRACK_PHOTO_UPLOAD",
  "FEATURE_REPORTS",
  "FEATURE_APPLE_SIGNIN",
  "FEATURE_APPLE_IAP",
];

const KEPT_UPDATE_SERVER_ENV_INPUTS = [
  "sms_provider",
  "email_provider",
  "email_from",
  "feature_sms",
  "feature_flags",
  "stayblz_ai_model",
  "stayblz_ai_base_url",
  "stayblz_ai_provider",
  "stayblz_ai_web_search",
  "gemini_model",
  "stayblz_ai_vision_model",
  "plaid_env",
  "plaid_webhook_url",
  "rollback_backup",
];

function workflowFiles() {
  return fs
    .readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort()
    .map((name) => path.join(workflowsDir, name));
}

function loadWorkflow(file) {
  const text = fs.readFileSync(file, "utf8");
  const doc = yaml.load(text);
  assert.equal(typeof doc, "object");
  assert.notEqual(doc, null);
  return { text, doc };
}

function workflowTrigger(doc) {
  if (!doc || typeof doc !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(doc, "on")) return doc.on;
  if (Object.prototype.hasOwnProperty.call(doc, true)) return doc[true];
  return null;
}

function workflowDispatchInputs(doc) {
  const trigger = workflowTrigger(doc);
  if (!trigger || typeof trigger !== "object" || Array.isArray(trigger)) return null;
  const dispatch = trigger.workflow_dispatch;
  if (!dispatch || typeof dispatch !== "object") return null;
  const inputs = dispatch.inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return null;
  return inputs;
}

function extractFeatureFlagParser(workflowText) {
  const start = workflowText.indexOf("            IN_FEATURE_BARN_ASSISTANT=\"\"");
  const end = workflowText.indexOf("            apply_feature_flags\n");
  assert.notEqual(start, -1, "feature flag defaults are missing from the workflow");
  assert.notEqual(end, -1, "apply_feature_flags call is missing from the workflow");
  return workflowText
    .slice(start, end)
    .split("\n")
    .map((line) => (line.startsWith("            ") ? line.slice(12) : line))
    .join("\n");
}

function runFeatureFlagParser(workflowText, raw) {
  const parser = extractFeatureFlagParser(workflowText);
  const script = `
set -eu
IN_FEATURE_FLAGS=$(cat)
${parser}
apply_feature_flags
printf 'FEATURE_BARN_ASSISTANT=%s\\n' "$IN_FEATURE_BARN_ASSISTANT"
printf 'FEATURE_QH_CATALOGS=%s\\n' "$IN_FEATURE_QH_CATALOGS"
printf 'FEATURE_TRACK_PHOTO_UPLOAD=%s\\n' "$IN_FEATURE_TRACK_PHOTO_UPLOAD"
printf 'FEATURE_REPORTS=%s\\n' "$IN_FEATURE_REPORTS"
printf 'FEATURE_APPLE_SIGNIN=%s\\n' "$IN_FEATURE_APPLE_SIGNIN"
printf 'FEATURE_APPLE_IAP=%s\\n' "$IN_FEATURE_APPLE_IAP"
printf 'NOMINATIONS_HUB_REFRESH=%s\\n' "$IN_NOMINATIONS_HUB_REFRESH"
`;
  return spawnSync("bash", ["-c", script], {
    input: raw,
    encoding: "utf8",
  });
}

test("every GitHub workflow file is valid YAML and stays within the workflow_dispatch input limit", () => {
  const files = workflowFiles();
  assert.ok(files.length > 0, "expected workflow files under .github/workflows");

  for (const file of files) {
    const relative = path.relative(root, file);
    let loaded;
    try {
      loaded = loadWorkflow(file);
    } catch (error) {
      assert.fail(`${relative} is not valid YAML: ${error.message}`);
    }
    const inputs = workflowDispatchInputs(loaded.doc);
    if (!inputs) continue;
    const count = Object.keys(inputs).length;
    assert.ok(
      count <= MAX_WORKFLOW_DISPATCH_INPUTS,
      `${relative} defines ${count} workflow_dispatch inputs; GitHub Actions allows at most ${MAX_WORKFLOW_DISPATCH_INPUTS}`,
    );
  }
});

test("update-server-env keeps operational inputs and one feature_flags string", () => {
  const file = path.join(workflowsDir, "update-server-env.yml");
  const { text, doc } = loadWorkflow(file);
  const inputs = workflowDispatchInputs(doc);
  assert.ok(inputs, "update-server-env.yml must keep workflow_dispatch inputs");
  assert.deepEqual(Object.keys(inputs), KEPT_UPDATE_SERVER_ENV_INPUTS);
  assert.ok(Object.keys(inputs).length <= 14);
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /^\s*push:/m);
  assert.match(text, /IN_FEATURE_FLAGS: \$\{\{ inputs\.feature_flags \}\}/);
  assert.match(text, /pm2 reload ecosystem\.config\.cjs --update-env/);
  assert.match(text, /rollback_backup/);
  assert.match(text, /curl -fsS localhost:4000\/api\/health/);
  for (const name of FEATURE_FLAG_NAMES) {
    assert.match(text, new RegExp(name));
    assert.equal(inputs[name.toLowerCase()], undefined);
  }
  assert.equal(inputs.feature_barn_assistant, undefined);
  assert.equal(inputs.feature_track_photo_upload, undefined);
  assert.match(text, /NEW_JAMESON_WEBHOOK_URL: \$\{\{ secrets\.JAMESON_WEBHOOK_URL \}\}/);
  assert.match(text, /NEW_JAMESON_WEBHOOK_SECRET: \$\{\{ secrets\.JAMESON_WEBHOOK_SECRET \}\}/);
  assert.match(text, /\["JAMESON_WEBHOOK_URL", process\.env\.NEW_JAMESON_WEBHOOK_URL\]/);
  assert.match(text, /\["JAMESON_WEBHOOK_SECRET", process\.env\.NEW_JAMESON_WEBHOOK_SECRET\]/);
  assert.match(text, /JAMESON_WEBHOOK_URL: set/);
  assert.match(text, /JAMESON_WEBHOOK_SECRET: set/);
  assert.doesNotMatch(text, /echo "\$JAMESON_WEBHOOK_SECRET"/);
  assert.doesNotMatch(text, /echo "\$NEW_JAMESON_WEBHOOK_SECRET"/);
  assert.match(text, /NEW_YOUTUBE_API_KEY: \$\{\{ secrets\.YOUTUBE_API_KEY \}\}/);
  assert.match(text, /\["YOUTUBE_API_KEY", process\.env\.NEW_YOUTUBE_API_KEY\]/);
  assert.match(text, /YOUTUBE_API_KEY: set/);
  assert.match(text, /NEW_YOUTUBE_API_KEY/);
  assert.match(text, /if \(!value\)/);
  assert.match(text, /exec_mode !== "fork_mode"/);
  assert.match(text, /Number\(env\.instances \|\| 1\) !== 1/);
  assert.doesNotMatch(text, /echo "\$YOUTUBE_API_KEY"/);
  assert.doesNotMatch(text, /echo "\$NEW_YOUTUBE_API_KEY"/);
  assert.doesNotMatch(text, /exec_mode:\s*"cluster"/);
});

test("feature_flags accepts comma or space separated allowlisted on/off pairs", () => {
  const text = fs.readFileSync(path.join(workflowsDir, "update-server-env.yml"), "utf8");

  const blank = runFeatureFlagParser(text, "");
  assert.equal(blank.status, 0, blank.stderr);
  assert.match(blank.stdout, /^FEATURE_BARN_ASSISTANT=$/m);
  assert.match(blank.stdout, /^FEATURE_QH_CATALOGS=$/m);

  const commas = runFeatureFlagParser(text, "FEATURE_QH_CATALOGS=on,FEATURE_TRACK_PHOTO_UPLOAD=on");
  assert.equal(commas.status, 0, commas.stderr);
  assert.match(commas.stdout, /^FEATURE_QH_CATALOGS=on$/m);
  assert.match(commas.stdout, /^FEATURE_TRACK_PHOTO_UPLOAD=on$/m);
  assert.match(commas.stdout, /^FEATURE_BARN_ASSISTANT=$/m);

  const spaces = runFeatureFlagParser(text, "FEATURE_BARN_ASSISTANT=off NOMINATIONS_HUB_REFRESH=on");
  assert.equal(spaces.status, 0, spaces.stderr);
  assert.match(spaces.stdout, /^FEATURE_BARN_ASSISTANT=off$/m);
  assert.match(spaces.stdout, /^NOMINATIONS_HUB_REFRESH=on$/m);

  const appStore = runFeatureFlagParser(text, "FEATURE_REPORTS=on,FEATURE_APPLE_SIGNIN=off,FEATURE_APPLE_IAP=off");
  assert.equal(appStore.status, 0, appStore.stderr);
  assert.match(appStore.stdout, /^FEATURE_REPORTS=on$/m);
  assert.match(appStore.stdout, /^FEATURE_APPLE_SIGNIN=off$/m);
  assert.match(appStore.stdout, /^FEATURE_APPLE_IAP=off$/m);
});

test("deploy probes upload size only after localhost /api/health is ready", () => {
  const text = fs.readFileSync(path.join(workflowsDir, "deploy.yml"), "utf8");
  const health = text.indexOf("curl -fsS localhost:4000/api/health >/dev/null");
  const probe = text.indexOf("Uploads over 1 MB:");
  assert.ok(health > 0, "deploy.yml waits for localhost /api/health");
  assert.ok(probe > health, "the upload-size probe runs after the health readiness check");
});

test("deploy records PREV, gates on health version, and rolls back a bad release", () => {
  const { text, doc } = loadWorkflow(path.join(workflowsDir, "deploy.yml"));
  assert.equal(doc.concurrency.group, "deploy-prod");
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  assert.match(text, /PREV=\$\(git rev-parse HEAD\)/);
  assert.match(text, /wait_for_gate "\$NEW_VER"/);
  assert.match(text, /https:\/\/api\.stayblz-app\.com\/api\/health/);
  assert.match(text, /git checkout --force "\$PREV"/);
  assert.match(text, /Barn Watch self-test/);
  assert.match(text, /\/api\/barn-watch\/self-test/);
  assert.match(text, /pm2 restart stayblz-api --update-env/);
  assert.match(text, /exec_mode!=="fork_mode"/);
  assert.match(text, /Tests and security guards/);
  assert.match(text, /Claim Game regression tests/);
  assert.match(text, /API contract tests/);
});

test("post-deploy smoke opens a prod-smoke-failure issue with GITHUB_TOKEN", () => {
  const { text, doc } = loadWorkflow(path.join(workflowsDir, "post-deploy-smoke.yml"));
  const trigger = workflowTrigger(doc);
  assert.ok(trigger.workflow_run, "smoke runs after Deploy to EC2");
  assert.deepEqual(trigger.workflow_run.workflows, ["Deploy to EC2"]);
  assert.equal(doc.permissions.issues, "write");
  assert.match(text, /prod-smoke-failure/);
  assert.match(text, /GITHUB_TOKEN/);
  assert.match(text, /scripts\/post-deploy-smoke\.cjs/);
});

test("feature_flags rejects unknown names, bad values, and repeated flags", () => {
  const text = fs.readFileSync(path.join(workflowsDir, "update-server-env.yml"), "utf8");

  const unknown = runFeatureFlagParser(text, "FEATURE_SMS=on");
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stdout + unknown.stderr, /not an approved flag/);

  const badValue = runFeatureFlagParser(text, "FEATURE_QH_CATALOGS=true");
  assert.notEqual(badValue.status, 0);
  assert.match(badValue.stdout + badValue.stderr, /must be on or off/);

  const repeated = runFeatureFlagParser(text, "FEATURE_QH_CATALOGS=on,FEATURE_QH_CATALOGS=off");
  assert.notEqual(repeated.status, 0);
  assert.match(repeated.stdout + repeated.stderr, /repeats FEATURE_QH_CATALOGS/);

  const malformed = runFeatureFlagParser(text, "FEATURE_QH_CATALOGS");
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stdout + malformed.stderr, /NAME=on or NAME=off/);
});
