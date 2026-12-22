const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyEloRating,
  expectedEloScore,
} = require('../dist/matches/elo-rating.js');

test('equal ratings produce symmetric 16-point updates', () => {
  assert.equal(expectedEloScore(1000, 1000), 0.5);
  assert.deepEqual(applyEloRating(1000, 1000), { winner: 1016, loser: 984 });
});

test('a higher-rated winner gains fewer points than a lower-rated winner', () => {
  assert.deepEqual(applyEloRating(1200, 1000), { winner: 1208, loser: 992 });
  assert.deepEqual(applyEloRating(1000, 1200), { winner: 1024, loser: 1176 });
});
