const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ALLOWED, decryptRequest, readObject, upsertEnv } = require("../scripts/apply-env-requests.cjs");

const root = path.join(__dirname, "..");

test("env request encrypt helper round-trips through the server decryptor", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stayblz-env-"));
  const priv = path.join(dir, "private.pem");
  const pub = path.join(dir, "public.pem");
  const input = path.join(dir, "input.json");
  spawnSync("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", priv], { encoding: "utf8" });
  spawnSync("openssl", ["pkey", "-in", priv, "-pubout", "-out", pub], { encoding: "utf8" });
  fs.writeFileSync(input, JSON.stringify({ FEATURE_BARN_WATCH: "on", BARN_CAMERAS_JSON: "{\"barn\":[]}" }));
  const encrypted = spawnSync("bash", [path.join(root, "scripts/env-request-encrypt.sh"), pub, input], { encoding: "utf8" });
  assert.equal(encrypted.status, 0, encrypted.stderr);
  const payload = JSON.parse(encrypted.stdout);
  assert.equal(typeof payload.key, "string");
  assert.match(payload.iv, /^[0-9a-f]{32}$/);
  assert.equal(typeof payload.data, "string");
  const plain = decryptRequest(fs.readFileSync(priv, "utf8"), payload);
  assert.deepEqual(JSON.parse(plain), { FEATURE_BARN_WATCH: "on", BARN_CAMERAS_JSON: "{\"barn\":[]}" });
});

test("env upsert keeps JSON values and does not rewrite unrelated lines", () => {
  const next = upsertEnv("KEEP=yes\nFEATURE_BARN_WATCH=off\n", new Map([["FEATURE_BARN_WATCH", "on"], ["BARN_CAMERAS_JSON", "{\"a\":1}"]]));
  assert.match(next, /^KEEP=yes$/m);
  assert.match(next, /^FEATURE_BARN_WATCH=on$/m);
  assert.match(next, /^BARN_CAMERAS_JSON='{"a":1}'$/m);
});

test("JSON env values with quotes and backslashes round-trip through upsertEnv and loadEnv parse", () => {
  const { parse } = require("../dist/lib/loadEnv");
  const cameras = '{"barn":[{"id":"stall-1","note":"path\\\\cam"}]}';
  const devices = '{"keys":[{"barnId":"barn-1","secret":"a\\\\b\\"c"}]}';
  const next = upsertEnv("KEEP=yes\n", new Map([
    ["BARN_CAMERAS_JSON", cameras],
    ["BARN_WATCH_DEVICE_KEYS_JSON", devices],
  ]));
  const parsed = parse(next);
  assert.equal(parsed.KEEP, "yes");
  assert.equal(parsed.BARN_CAMERAS_JSON, cameras);
  assert.equal(parsed.BARN_WATCH_DEVICE_KEYS_JSON, devices);
  assert.deepEqual(JSON.parse(parsed.BARN_CAMERAS_JSON), JSON.parse(cameras));
  assert.deepEqual(JSON.parse(parsed.BARN_WATCH_DEVICE_KEYS_JSON), JSON.parse(devices));
  assert.match(next, /^BARN_CAMERAS_JSON='/m);
  assert.match(next, /^BARN_WATCH_DEVICE_KEYS_JSON='/m);
});

test("YOUTUBE_API_KEY is allowlisted and unknown keys are still refused", () => {
  assert.equal(ALLOWED.has("YOUTUBE_API_KEY"), true);
  assert.deepEqual(readObject(JSON.stringify({ YOUTUBE_API_KEY: "test-youtube-api-key" })), {
    YOUTUBE_API_KEY: "test-youtube-api-key",
  });
  assert.throws(() => readObject(JSON.stringify({ NOT_A_REAL_ENV_KEY: "x" })), /not allowlisted/);
});

test("the server env request workflow prints the public key markers and never echoes values", () => {
  const text = fs.readFileSync(path.join(root, ".github/workflows/server-env-requests.yml"), "utf8");
  assert.match(text, /deploy\/env-requests\/\*\*/);
  assert.match(text, /-----STAYBLZ-ENV-PUBKEY-----/);
  assert.match(text, /secrets\.EC2_HOST/);
  assert.match(text, /\$HOST:\$REMOTE_TGZ/);
  assert.match(text, /pm2 reload ecosystem\.config\.cjs --update-env/);
  assert.equal(text.includes("echo \"$DATABASE_URL\""), false);
});
