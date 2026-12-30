const { test } = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const sms = require("../dist/lib/sms");

test("phone numbers become E.164 and segments are counted", () => {
  assert.equal(sms.normalizePhoneE164("(505) 555-0100"), "+15055550100");
  assert.equal(sms.normalizePhoneE164("+44 20 7946 0958"), "+442079460958");
  assert.equal(sms.normalizePhoneE164("123"), null);
  assert.equal(sms.normalizeUsPhoneE164("(505) 555-0100"), "+15055550100");
  assert.equal(sms.normalizeUsPhoneE164("+44 20 7946 0958"), null);
  assert.equal(sms.helpKeyword("HELP"), true);
  assert.equal(sms.optKeyword("END"), "stop");
  assert.equal(sms.segmentCount("a".repeat(160)), 1);
  assert.equal(sms.segmentCount("a".repeat(161)), 2);
  assert.equal(sms.optKeyword("stop please"), "stop");
  assert.equal(sms.optKeyword("START"), "start");
  assert.equal(sms.optKeyword("hello"), null);
  const text = sms.invoiceSmsText({ barn: "Bishop", number: "BR-1", amount: "$10.00", due: "2026-12-20", payUrl: "https://stayblz-app.com/pay/abc", includeStop: true });
  assert.match(text, /Hi from Bishop/);
  assert.match(text, /BR-1/);
  assert.match(text, /due Dec 20/);
  assert.doesNotMatch(text, /2026-12-20/);
  assert.match(text, /Reply STOP to opt out/);
  assert.equal(sms.readableDueDay("2026-12-29"), "Dec 29");
});

test("a Telnyx signature is checked and a wrong key is refused", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const raw = Buffer.from(der).subarray(Buffer.from(der).length - 32).toString("base64");
  const body = Buffer.from('{"data":{"event_type":"message.received"}}');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from("|"), body]), privateKey).toString("base64");
  assert.equal(sms.verifyTelnyxSignature(body, signature, timestamp, raw), true);
  assert.equal(sms.verifyTelnyxSignature(body, signature, timestamp, Buffer.alloc(32).toString("base64")), false);
  assert.equal(sms.verifyTelnyxSignature(body, signature, "1", raw), false);
});
