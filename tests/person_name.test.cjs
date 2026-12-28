const { test } = require("node:test");
const assert = require("node:assert/strict");
const { personGroup, samePerson, richerPersonName } = require("../dist/lib/personName");

test("punctuation and a middle name are one person unless two ids disagree", () => {
  assert.equal(personGroup("J. D. Acosta"), personGroup("J D Acosta"));
  assert.equal(personGroup("J. D. Acosta"), "j acosta");
  assert.equal(samePerson({ name: "Jeffrey Alderson" }, { name: "Jeffrey Ian Alderson" }), true);
  assert.equal(samePerson({ name: "Jeffrey Alderson", id: "a" }, { name: "Jeffrey Ian Alderson", id: "a" }), true);
  assert.equal(samePerson({ name: "Jeffrey Alderson", id: "a" }, { name: "Jeffrey Ian Alderson", id: "b" }), false);
  assert.equal(samePerson({ name: "J. D. Acosta", id: "a" }, { name: "J D Acosta", id: "b" }), true);
  assert.equal(samePerson({ name: "Irad Ortiz Jr." }, { name: "Jose Ortiz" }), false);
  assert.equal(personGroup("Oscar Andrade Jr"), personGroup("Oscar Andrade, Jr."));
  assert.equal(personGroup("Oscar Andrade, Jr."), "oscar andrade");
  assert.equal(richerPersonName("Jeffrey Alderson", "Jeffrey Ian Alderson"), "Jeffrey Ian Alderson");
  assert.equal(richerPersonName("J D Acosta", "J. D. Acosta"), "J. D. Acosta");
});
