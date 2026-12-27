const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');

function card(name, {
  cardType = 'Creature',
  race = '',
  evolutionOf = '',
  power = 1000,
} = {}) {
  return new Card({
    id: name,
    name,
    civilization: 'Fire',
    cardType,
    manaCost: 1,
    power,
    race,
    evolutionOf,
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

function putCreature(player, definition, tapped = false) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'BattleZone';
  instance.isTapped = tapped;
  player.battleZone.push(instance);
  return instance;
}

test('evolves onto a matching race without paying mana and preserves the base underneath', () => {
  const { game, player1 } = mainGame();
  const base = putCreature(player1, card('Dragon Base', { race: 'Dragon' }));
  const evolution = new CardInstance(card('Dragon Evolution', {
    cardType: 'EvolutionCreature',
    evolutionOf: 'dragon',
    race: 'Dragon',
    power: 5000,
  }), player1);
  evolution.zone = 'Hand';
  player1.hand.push(evolution);

  assert.equal(game.evolveCreature(player1.hand.indexOf(evolution), 0), evolution);
  assert.equal(player1.battleZone[0], evolution);
  assert.equal(player1.hand.includes(evolution), false);
  assert.equal(evolution.underneath[0], base);
  assert.equal(base.zone, 'Underneath');
});

test('rejects an evolution on the wrong race without changing hand or battle zone', () => {
  const { game, player1 } = mainGame();
  const base = putCreature(player1, card('Beast Folk Base', { race: 'Beast Folk' }));
  const evolution = new CardInstance(card('Dragon Evolution', {
    cardType: 'EvolutionCreature',
    evolutionOf: 'Dragon',
  }), player1);
  evolution.zone = 'Hand';
  player1.hand.push(evolution);

  assert.throws(
    () => game.evolveCreature(player1.hand.indexOf(evolution), 0),
    /can only be placed on a Dragon creature/,
  );
  assert.equal(player1.hand.includes(evolution), true);
  assert.equal(player1.battleZone[0], base);
  assert.equal(base.zone, 'BattleZone');
});

test('destroying an evolution sends its entire stack to the graveyard', () => {
  const { game, player1, player2 } = mainGame();
  const base = putCreature(player1, card('Dragon Base', { race: 'Dragon' }));
  const evolution = new CardInstance(card('Dragon Evolution', {
    cardType: 'EvolutionCreature',
    evolutionOf: 'Dragon',
    power: 1000,
  }), player1);
  evolution.zone = 'Hand';
  player1.hand.push(evolution);
  game.evolveCreature(player1.hand.indexOf(evolution), 0);
  evolution.isSummoningSick = false;

  putCreature(player2, card('Strong Block', { power: 5000 }), true);
  game.attackCreature(0, 0);

  assert.equal(evolution.zone, 'Graveyard');
  assert.equal(base.zone, 'Graveyard');
  assert.deepEqual(player1.graveyard.slice(-2), [base, evolution]);
  assert.deepEqual(evolution.underneath, []);
});
