const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mergeTrainerNameGroups, mergeTrainerNames } = require("../dist/lib/trainerNameMerge");

function namesOf(list) {
  return mergeTrainerNames(list);
}

function groupFor(list, variant) {
  return mergeTrainerNameGroups(list).find((group) => group.variants.includes(variant));
}

test("Gulfstream Park spelling variants collapse to one trainer each", () => {
  const merged = namesOf([
    "Todd A Pletcher",
    "Todd Pletcher",
    "B H Cox",
    "Brad H Cox",
    "Barry Croft",
    "Barry N Croft",
    "Christopher A Hall",
    "Christopher Hall",
    "D C Hurtak",
    "Daniel C Hurtak",
    "Fernando De La Cruz",
    "La Cruz Fernando De",
    "G Preciado",
    "Guadalupe Preciado",
    "H Collazo",
    "Henry Collazo",
    "J Negrete",
    "Javier Negrete",
    "Joseph C Catanese Iii",
    "Joseph Catanese Iii",
    "Joseph F Orseno",
    "Joseph Orseno",
    "M J Maker",
    "Michael J Maker",
    "Michael J Trombetta",
    "Michael Trombetta",
    "Nicholas J Tomlinson",
    "Nicholas Tomlinson",
    "P L Biancone",
    "Patrick L Biancone",
    "Saffie A Joseph (Jnr)",
    "Saffie A Joseph Jr",
  ]);
  assert.deepEqual(merged, [
    "Barry N Croft",
    "Brad H Cox",
    "Christopher A Hall",
    "Daniel C Hurtak",
    "Fernando De La Cruz",
    "Guadalupe Preciado",
    "Henry Collazo",
    "Javier Negrete",
    "Joseph C Catanese Iii",
    "Joseph F Orseno",
    "Michael J Maker",
    "Michael J Trombetta",
    "Nicholas J Tomlinson",
    "Patrick L Biancone",
    "Saffie A Joseph Jr",
    "Todd A Pletcher",
  ]);
});

test("Belmont Park spelling variants collapse without joining different people", () => {
  const input = [
    "Bernard G Dunham",
    "Bob G Dunham",
    "Brittany Russell",
    "Brittany T Russell",
    "Cathal A Lynch",
    "Cathal Lynch",
    "Chris Englehart",
    "Chris J Englehart",
    "Jeremiah C Englehart",
    "D A Schettino",
    "Domenick L Schettino",
    "Dimitrios K Synnefias",
    "Dimitrios Synnefias",
    "H J Bond",
    "H James Bond",
    "Horacio De Paz",
    "Horacio Depaz",
    "J T Ryerson",
    "James T Ryerson",
    "James Ferraro",
    "James W Ferraro",
    "M A Ferraro",
    "M Anthony Ferraro",
    "Joseph Lee",
    "Joseph R Lee",
    "M E Friedman",
    "Mitchell E Friedman",
    "M Miceli",
    "Michael Miceli",
    "M Shuman",
    "Mark Shuman",
    "Norman C Follett",
    "Norman Follett",
    "Richard E Dutrow",
    "Richard E Dutrow Jr",
    "W A Ward",
    "Wesley A Ward",
    "W Potts",
    "Wayne Potts",
    "W R Bailes",
    "W Robert Bailes",
    "Jose L Jimenez",
    "Jose M Jimenez",
  ];
  const merged = namesOf(input);
  assert.equal(merged.includes("Bernard G Dunham"), true);
  assert.equal(merged.includes("Bob G Dunham"), true);
  assert.equal(merged.includes("D A Schettino"), true);
  assert.equal(merged.includes("Domenick L Schettino"), true);
  assert.equal(merged.includes("Jeremiah C Englehart"), true);
  assert.equal(merged.includes("Jose L Jimenez"), true);
  assert.equal(merged.includes("Jose M Jimenez"), true);
  assert.equal(merged.includes("James W Ferraro"), true);
  assert.equal(merged.includes("M Anthony Ferraro"), true);
  assert.equal(merged.includes("Chris J Englehart"), true);
  assert.equal(groupFor(input, "James Ferraro").name, "James W Ferraro");
  assert.equal(groupFor(input, "M A Ferraro").name, "M Anthony Ferraro");
  assert.equal(groupFor(input, "Chris Englehart").name, "Chris J Englehart");
  assert.equal(groupFor(input, "Horacio Depaz").name, "Horacio De Paz");
  assert.equal(groupFor(input, "Richard E Dutrow").name, "Richard E Dutrow Jr");
  assert.equal(merged.includes("James Ferraro"), false);
  assert.equal(merged.includes("M A Ferraro"), false);
  assert.equal(merged.includes("Chris Englehart"), false);
  assert.equal(merged.includes("Horacio Depaz"), false);
  assert.equal(merged.length, 25);
});

test("an initial stays separate when two full first names both fit", () => {
  assert.deepEqual(namesOf(["J Smith", "John Smith", "James Smith"]), ["J Smith", "James Smith", "John Smith"]);
});

test("a reversed particle surname is shown in given-name order", () => {
  assert.deepEqual(namesOf(["La Cruz Fernando De"]), ["Fernando De La Cruz"]);
  assert.deepEqual(namesOf(["John Jr Pregman"]), ["John Pregman Jr"]);
});
