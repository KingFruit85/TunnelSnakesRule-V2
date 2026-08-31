"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeName, similarity, findBestMatch } = require("./nameMatch");

test("normalizeName trims, lowercases, and collapses whitespace", () => {
  assert.equal(normalizeName("  Chris   Webb "), "chris webb");
});

test("similarity is 1 for identical (case/whitespace-insensitive) names", () => {
  assert.equal(similarity("Chris Webb", "chris webb"), 1);
});

test("similarity is high for a near-miss spelling", () => {
  // "Dominick" vs "Dominich" - one substitution out of 8 characters.
  const score = similarity("Dominick", "Dominich");
  assert.ok(score > 0.85, `expected > 0.85, got ${score}`);
});

test("similarity is low for unrelated names", () => {
  const score = similarity("Chris Webb", "Paige");
  assert.ok(score < 0.3, `expected < 0.3, got ${score}`);
});

test("findBestMatch returns the closest candidate above the threshold", () => {
  const candidates = [
    { id: "1", name: "Dominick" },
    { id: "2", name: "Paige" },
  ];
  const match = findBestMatch("Dominich", candidates, 0.8);
  assert.equal(match.id, "1");
});

test("findBestMatch returns null when nothing clears the threshold", () => {
  const candidates = [{ id: "1", name: "Paige" }];
  assert.equal(findBestMatch("Dominick", candidates, 0.8), null);
});

test("findBestMatch returns null for an empty candidate list", () => {
  assert.equal(findBestMatch("Dominick", [], 0.8), null);
});

test("findBestMatch matches misspelled game titles above the threshold", () => {
  const candidates = [
    { id: "g1", name: "Quacks of Quedlinburg" },
    { id: "g2", name: "Regenwurmer (Heckmeck)" },
  ];
  // Real extracted spelling from the notebook photos.
  const match = findBestMatch("Qvacks of Qvallinburg", candidates, 0.75);
  assert.equal(match.id, "g1");
});
