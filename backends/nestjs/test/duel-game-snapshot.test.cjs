const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');
const { SnapshotRandom } = require('../dist/game/snapshot-random.js');

function card(name, {
  civilization = 'Fire',
  cardType = 'Creature',
  manaCost = 1,
  power = 1000,
  race = '',
  effects = [],
  keywords = [],
} = {}) {
  return new Card({
    id: name,
    name,
    civilization,
    cardType,
    manaCost,
    power,
    race,
    effects,
    keywords,
  });
}

function mainGame(random = new SnapshotRandom(123n)) {
  const player1 = new Player('P1', Array.from({ length: 12 }, (_, i) => card(`P1-${i}`)));
  const player2 = new Player('P2', Array.from({ length: 12 }, (_, i) => card(`P2-${i}`)));
  const game = new DuelGame(player1, player2, random);
  game.startGame(false);
  game.startTurn();
  game.draw();
  return { game, player1, player2 };
}

function putCreature(player, definition) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'BattleZone';
  player.battleZone.push(instance);
  return instance;
}

test('snapshot JSON round-trip preserves card instances, zones, and temporary state', () => {
  const { game, player1 } = mainGame();
  const root = putCreature(player1, card('Root', { power: 3000 }));
  root.isTapped = true;
  root.attackedThisTurn = true;
  root.tempPower = 500;
  root.tempAttackPower = 700;
  root.gainKeywordUntilEndOfTurn('SpeedAttacker');
  const child = new CardInstance(card('Underneath'), player1);
  child.zone = 'Underneath';
  root.underneath.push(child);

  const snapshot = JSON.parse(JSON.stringify(game.captureSnapshot()));
  const restored = DuelGame.restoreSnapshot(snapshot);
  const restoredRoot = restored.player1.battleZone.at(-1);
  const restoredChild = restoredRoot.underneath[0];

  assert.equal(restoredRoot.card.name, 'Root');
  assert.equal(restoredRoot.isTapped, true);
  assert.equal(restoredRoot.attackedThisTurn, true);
  assert.equal(restoredRoot.tempPower, 500);
  assert.equal(restoredRoot.tempAttackPower, 700);
  assert.equal(restoredRoot.hasKeywordNow('SpeedAttacker'), true);
  assert.equal(restoredChild.card.name, 'Underneath');
  assert.equal(restoredChild.owner, restored.player1);
  assert.deepEqual(restored.captureSnapshot(), snapshot);
});

test('snapshot restore defaults missing deferred effects to an empty list', () => {
  const { game } = mainGame();
  const snapshot = JSON.parse(JSON.stringify(game.captureSnapshot()));
  delete snapshot.pendingTurnEffects;

  const restored = DuelGame.restoreSnapshot(snapshot);

  assert.deepEqual(restored.captureSnapshot().pendingTurnEffects, []);
});

test('snapshot restores an attack decision and its suspended attack continuation', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Shield Looker', {
    effects: [{
      id: 'AttackTrigger_MayLookAtShields',
      target: 'None',
      value: 1,
      data: '',
    }],
  }));
  game.attackPlayer(0);
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );

  assert.equal(restored.pendingAttackDecision, 'LookAtShields');
  assert.equal(restored.attackDecisionSource.card.name, 'Shield Looker');
  assert.equal(restored.player2.shieldCount, player2.shieldCount);
  restored.declineAttackDecision();

  assert.equal(restored.attackDecisionWindowActive, false);
  assert.equal(restored.player2.shieldCount, player2.shieldCount - 1);
  assert.equal(restored.hasCreatureAttackedThisTurn, true);
});

test('snapshot restore rejects an invalid deferred tap effect', () => {
  const { game } = mainGame();
  const snapshot = JSON.parse(JSON.stringify(game.captureSnapshot()));
  snapshot.pendingTurnEffects = [{
    kind: 'UntapCivilization',
    ownerIndex: 2,
    civilization: 'Light',
  }];

  assert.throws(
    () => DuelGame.restoreSnapshot(snapshot),
    /invalid pending turn effect/,
  );
});

test('snapshot restores the pending Shield Trigger window', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Attacker'));
  player2.shields[0] = card('Trigger', { keywords: ['ShieldTrigger'] });
  game.attackPlayer(0);
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );

  assert.equal(restored.shieldTriggerWindowActive, true);
  assert.deepEqual(restored.pendingTriggerHandIndices, [5]);
  restored.declineShieldTriggers();
  assert.equal(restored.shieldTriggerWindowActive, false);
});

test('restored random state produces the same discard choice', () => {
  const { game, player1, player2 } = mainGame(new SnapshotRandom(0x1234n));
  putCreature(player1, card('Random Discarder', {
    effects: [{
      id: 'AttackTrigger_DiscardOpponentRandom',
      target: 'None',
      value: 2,
      data: '',
    }],
  }));
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );

  game.attackPlayer(0);
  restored.attackPlayer(0);

  assert.deepEqual(
    restored.player2.graveyard.map((instance) => instance.card.id),
    player2.graveyard.map((instance) => instance.card.id),
  );
});

test('snapshot capture rejects a custom random function without restorable state', () => {
  const player1 = new Player('P1', []);
  const player2 = new Player('P2', []);
  const game = new DuelGame(player1, player2, () => 0.5);

  assert.throws(() => game.captureSnapshot(), /cannot be snapshotted/);
});

test('snapshot restore rejects an unsupported version', () => {
  const { game } = mainGame();
  const snapshot = game.captureSnapshot();
  snapshot.version += 1;

  assert.throws(
    () => DuelGame.restoreSnapshot(snapshot),
    /Unsupported duel snapshot version/,
  );
});
