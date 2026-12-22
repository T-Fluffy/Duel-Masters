const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCardRulesData } = require('../dist/game/card-rules.js');

test('preserves card effects and normalizes optional rule fields', () => {
  assert.deepEqual(parseCardRulesData({
    evolutionOf: 'Guardian',
    effects: [{ id: 'OnPlay_Draw', value: 2 }],
    tapAbilities: [{ id: 'Tap_ChargeMana' }],
  }, 0), {
    evolutionOf: 'Guardian',
    effects: [{ id: 'OnPlay_Draw', target: 'None', value: 2, data: '' }],
    tapAbilities: [{ id: 'Tap_ChargeMana', target: 'None', value: 0, data: '' }],
    crewCivilization: null,
  });
});

test('rejects malformed effect definitions instead of dropping them', () => {
  assert.throws(
    () => parseCardRulesData({ effects: [{ id: 4 }] }, 7),
    /entry 7 has an invalid effects item/,
  );
});
