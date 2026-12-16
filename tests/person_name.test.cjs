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
  assert.equal(richerPersonName("Jeffrey Alderson", "Jeffrey Ian Alderson"), "Jeffrey Ian Alderson");
  assert.equal(richerPersonName("J D Acosta", "J. D. Acosta"), "J. D. Acosta");
  assert.equal(personGroup("Oscar Andrade Jr"), personGroup("Oscar Andrade, Jr."));
  assert.equal(personGroup("Oscar Andrade Jr"), "oscar andrade jr");
  assert.equal(personGroup("Norberto Arroyo Jr"), personGroup("Norberto Arroyo, Jr."));
  assert.equal(samePerson({ name: "Oscar Andrade Jr" }, { name: "Oscar Andrade" }), false);
  assert.equal(personGroup("Alfredo Jr"), "alfredo jr");
  assert.equal(samePerson({ name: "Alfredo Jr" }, { name: "Alfredo" }), false);
  assert.equal(samePerson({ name: "Jose Arriola-Serrano" }, { name: "Serrano Arriola" }), true);
  assert.equal(richerPersonName("Serrano Arriola", "Jose Arriola-Serrano"), "Jose Arriola-Serrano");
  assert.equal(richerPersonName("Oscar Andrade, Jr.", "Oscar Andrade Jr"), "Oscar Andrade Jr");
});
