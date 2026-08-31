"use strict";

function normalizeName(name) {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

// Standard Levenshtein edit distance between two strings.
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// 1.0 = identical after normalization, 0.0 = completely different.
function similarity(a, b) {
  const normA = normalizeName(a);
  const normB = normalizeName(b);
  if (normA === normB) return 1;
  const maxLen = Math.max(normA.length, normB.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(normA, normB) / maxLen;
}

// candidates: array of { id, name, ... }. Returns the candidate with the
// highest similarity to rawName, or null if the best score is below
// threshold (default 0.8) or candidates is empty.
function findBestMatch(rawName, candidates, threshold = 0.8) {
  let best = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const score = similarity(rawName, candidate.name);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best && bestScore >= threshold ? best : null;
}

module.exports = { normalizeName, levenshtein, similarity, findBestMatch };
