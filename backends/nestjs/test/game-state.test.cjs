const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { createDuelGameState } = require('../dist/game/game-state.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');

function card(name, { effects = [], keywords = [] } = {}) {
  return new Card({
    id: name,
    name,
    civilization: 'Fire',
    cardType: 'Creature',
    manaCost: 1,
    power: 1000,
    effects,
    keywords,
  });
}

function mainGame() {
  const player1 = new Player('P1', Array.from({ length: 12 }, (_, i) => card(`P1-${i}`)));
  const player2 = new Player('P2', Array.from({ length: 12 }, (_, i) => card(`P2-${i}`)));
  const game = new DuelGame(player1, player2, () => 0.5);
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

test('viewer state redacts the opponent hand and all shield contents', () => {
  const { game } = mainGame();
  const state = createDuelGameState(game, 'AB12CD', 'Player1');
  const ownPlayer = state.players[0];
  const opponent = state.players[1];

  assert.equal(ownPlayer.handCount, 6);
  assert.equal(ownPlayer.hand[0].name, 'P1-5');
  assert.ok(ownPlayer.hand.every((entry) => !entry.countOnly));
  assert.equal(opponent.handCount, 5);
  assert.ok(opponent.hand.every((entry) => entry.countOnly));
  assert.ok(opponent.hand.every((entry) =>
    entry.name === '' && entry.cardId === '' && entry.civilization === ''));
  assert.equal(opponent.shieldCount, 5);
  assert.equal(Object.hasOwn(opponent, 'shields'), false);
  assert.equal(Object.hasOwn(opponent, 'shieldCards'), false);
});

test('pending Shield Trigger hand indices are visible only to their owner', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Attacker'));
  player2.shields[0] = card('Trigger', { keywords: ['ShieldTrigger'] });
  game.attackPlayer(0);

  const ownerState = createDuelGameState(game, 'AB12CD', 'Player2');
  const opponentState = createDuelGameState(game, 'AB12CD', 'Player1');

  assert.equal(ownerState.shieldTriggerOwnerSide, 'Player2');
  assert.deepEqual(ownerState.pendingTriggerHandIndices, [5]);
  assert.deepEqual(opponentState.pendingTriggerHandIndices, []);
});

test('attack decision legal targets are included only for the decision owner', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Destroyer', {
    effects: [{
      id: 'AttackTrigger_UnblockedMayDestroy',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));
  putCreature(player2, card('Victim'));
  game.attackPlayer(0);

  const ownerState = createDuelGameState(game, 'AB12CD', 'Player1');
  const opponentState = createDuelGameState(game, 'AB12CD', 'Player2');

  assert.equal(ownerState.attackDecisionOwnerSide, 'Player1');
  assert.deepEqual(ownerState.attackDecisionTargets.map((target) => target.name), ['Destroyer', 'Victim']);
  assert.deepEqual(opponentState.attackDecisionTargets, []);
});

test('viewer state rejects an invalid side', () => {
  const { game } = mainGame();

  assert.throws(
    () => createDuelGameState(game, 'AB12CD', 'Player3'),
    /Viewer side must be Player1 or Player2/,
  );
});
