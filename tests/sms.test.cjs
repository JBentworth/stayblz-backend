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
  assert.equal(text, "Bishop: Invoice BR-1 for $10.00 is due Dec 20. View and pay: https://stayblz-app.com/pay/abc Reply STOP to opt out.");
  assert.equal(sms.invoiceSmsPayUrl("abc"), "https://stayblz-app.com/pay/abc");
  assert.equal(sms.invoiceSmsDueLabel("2026-12-29"), "Dec 29");
  const clean = sms.invoiceSmsText({
    barn: "Supreme Q Racing",
    number: "SQR-0006",
    amount: "$3,619.69",
    due: "2026-12-29",
    payUrl: sms.invoiceSmsPayUrl("tok_short"),
    includeStop: false,
  });
  assert.equal(clean, "Supreme Q Racing: Invoice SQR-0006 for $3,619.69 is due Dec 29. View and pay: https://stayblz-app.com/pay/tok_short");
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
