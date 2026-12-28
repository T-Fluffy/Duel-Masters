const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { createDuelGameState } = require('../dist/game/game-state.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');

function card(name, {
  effects = [],
  keywords = [],
  tapAbilities = [],
  crewCivilization = null,
  power = 1000,
} = {}) {
  return new Card({
    id: name,
    name,
    civilization: 'Fire',
    cardType: 'Creature',
    manaCost: 1,
    power,
    effects,
    keywords,
    tapAbilities,
    crewCivilization,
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

test('scry cards are visible only to the scry owner', () => {
  const { game, player1 } = mainGame();
  const ability = putCreature(player1, card('Scry Creature', {
    tapAbilities: [{
      id: 'Tap_ScryTopCards',
      target: 'None',
      value: 2,
      data: '',
    }],
  }));
  const topCards = [card('Private Top A'), card('Private Top B')];
  player1.deck.unshift(...topCards);

  game.activateTapAbilityScry(player1.battleZone.indexOf(ability));

  const ownerState = createDuelGameState(game, 'AB12CD', 'Player1');
  const opponentState = createDuelGameState(game, 'AB12CD', 'Player2');

  assert.equal(ownerState.scryWindowActive, true);
  assert.equal(ownerState.scryOwnerSide, 'Player1');
  assert.deepEqual(ownerState.scryCards.map((item) => item.name), ['Private Top A', 'Private Top B']);
  assert.deepEqual(ownerState.scryCards.map((item) => item.instanceId), ['Scry:0', 'Scry:1']);
  assert.equal(opponentState.scryWindowActive, true);
  assert.equal(opponentState.scryOwnerSide, 'Player1');
  assert.deepEqual(opponentState.scryCards, []);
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
  assert.deepEqual(ownerState.attackDecisionTargets.map((target) => target.label), [
    'Your creature - Destroyer (1000 power)',
    'Their creature - Victim (1000 power)',
  ]);
  assert.deepEqual(
    ownerState.attackDecisionTargets.map(({ side, index }) => [side, index]),
    [['Player1', 0], ['Player2', 0]],
  );
  assert.equal(ownerState.attackDecisionKind, 'destroyCreature');
  assert.equal(ownerState.players[0].battleZone[0].attackDecisionPending, true);
  assert.equal(ownerState.players[0].battleZone[0].attackDecisionKind, 'destroyCreature');
  assert.deepEqual(opponentState.attackDecisionTargets, []);
});

test('tap ability annotations contain only legal targets for the active viewer', () => {
  const { game, player1, player2 } = mainGame();
  const ability = putCreature(player1, card('Power Banish', {
    tapAbilities: [{
      id: 'Tap_DestroyPowerAtMost',
      target: 'OpponentCreature',
      value: 2000,
      data: '',
    }],
  }));
  putCreature(player2, card('Small Target'));
  putCreature(player2, card('Large Target', { power: 3000 }));

  const ownerState = createDuelGameState(game, 'AB12CD', 'Player1');
  const opponentState = createDuelGameState(game, 'AB12CD', 'Player2');
  const ownerAbility = ownerState.players[0].battleZone[0];

  assert.equal(ownerAbility.hasTapAbility, true);
  assert.equal(ownerAbility.canUseTapAbility, true);
  assert.deepEqual(ownerAbility.tapAbilityTargets, [{
    side: 'Player2',
    index: 0,
    label: 'Their creature - Small Target (1000 power)',
  }]);
  assert.equal(opponentState.players[0].battleZone[0].hasTapAbility, false);
  assert.deepEqual(opponentState.players[0].battleZone[0].tapAbilityTargets, null);
});

test('Crew annotations expose legal payers but hide decision-only Crew abilities', () => {
  const { game, player1 } = mainGame();
  putCreature(player1, card('Crew Holder', {
    crewCivilization: 'Fire',
    tapAbilities: [{
      id: 'Tap_Draw',
      target: 'None',
      value: 1,
      data: '',
    }],
  }));
  putCreature(player1, card('Crew Payer'));
  putCreature(player1, card('Shield Look Crew', {
    crewCivilization: 'Fire',
    tapAbilities: [{
      id: 'Tap_ChooseShieldLook',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));

  const state = createDuelGameState(game, 'AB12CD', 'Player1');
  assert.equal(state.players[0].battleZone[0].hasCrew, true);
  assert.deepEqual(state.players[0].battleZone[0].crewPayerIndices, [0, 1, 2]);
  assert.equal(state.players[0].battleZone[2].hasCrew, false);
  assert.deepEqual(state.players[0].battleZone[2].crewPayerIndices, []);
});

test('viewer state rejects an invalid side', () => {
  const { game } = mainGame();

  assert.throws(
    () => createDuelGameState(game, 'AB12CD', 'Player3'),
    /Viewer side must be Player1 or Player2/,
  );
});
