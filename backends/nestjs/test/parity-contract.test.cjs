const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const nestRoot = path.resolve(__dirname, '..');
const repositoryRoot = path.resolve(nestRoot, '..', '..');
const contractPath = path.join(repositoryRoot, 'src', 'rules', 'Networking', 'DuelContract.cs');
const matchServicePath = path.join(nestRoot, 'src', 'matches', 'match-service.ts');

function read(relativePath) {
  return fs.readFileSync(relativePath, 'utf8');
}

test('NestJS match action contract stays explicit and matches the parity inventory', () => {
  const contract = read(contractPath);
  const matchService = read(matchServicePath);
  const hubSection = contract.split('public static class Hub')[1]?.split('public static class Client')[0] ?? '';
  const dotnetMethods = [...hubSection.matchAll(/public const string (\w+) = "([^"]+)";/g)]
    .map((match) => match[2]);

  const implemented = new Set([
    ...[...matchService.matchAll(/input\.type === '([^']+)'/g)].map((match) => match[1]),
    ...[...matchService.matchAll(/case '([^']+)':/g)].map((match) => match[1]),
  ]);

  assert.equal(new Set(dotnetMethods).size, dotnetMethods.length, 'DuelContract must not contain duplicate hub names.');

  const coreParity = [
    'Surrender',
    'BlockAttack',
    'PassBlock',
    'PlayShieldTrigger',
    'DeclineShieldTriggers',
    'StartTurn',
    'Draw',
    'PlayMana',
    'SummonCreature',
    'CastSpell',
    'AttackPlayer',
    'AttackCreature',
    'AttackDecisionDecline',
    'EndMainPhase',
    'EndTurn',
  ];
  for (const action of coreParity) {
    assert.equal(implemented.has(action), true, `NestJS match service must implement ${action}.`);
  }

  const knownGaps = [
    'SummonCreatureTargeted',
    'CastSpellTargeted',
    'EvolveCreature',
    'EvolveCreatureTargeted',
    'PlayShieldTriggerTargeted',
    'ActivateTapAbility',
    'ActivateTapAbilityTargeted',
    'ActivateTapAbilityRace',
    'ActivateTapAbilityShield',
    'ActivateTapAbilityScry',
    'SubmitScryOrder',
    'AttackDecisionAccept',
    'AttackDecisionAcceptTargeted',
    'ActivateCrewAbility',
    'ActivateCrewAbilityTargeted',
    'ActivateCrewAbilityRace',
  ];

  for (const method of knownGaps) {
    assert.equal(dotnetMethods.includes(method), true, `.NET contract should still expose known gap ${method}.`);
  }

  const missingKnownGaps = knownGaps.filter((method) => implemented.has(method));
  assert.deepEqual(
    missingKnownGaps,
    [],
    `The parity inventory must be updated: NestJS appears to implement ${missingKnownGaps.join(', ')}.`,
  );
});
