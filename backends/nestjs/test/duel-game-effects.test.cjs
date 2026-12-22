const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');
const { RuleViolationError } = require('../dist/game/rule-violation.js');

function card(name, {
  civilization = 'Fire',
  cardType = 'Creature',
  manaCost = 1,
  power = 1000,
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

function addMana(player, definition = card('Mana')) {
  const mana = new CardInstance(definition, player);
  mana.zone = 'ManaZone';
  player.manaZone.push(mana);
  return mana;
}

function addToHand(player, definition) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'Hand';
  player.hand.push(instance);
  return instance;
}

test('on-play draw resolves after the creature enters the battle zone', () => {
  const { game, player1 } = mainGame();
  const top = player1.deck[0];
  addMana(player1);
  const creature = addToHand(player1, card('Draw Creature', {
    effects: [{ id: 'OnPlay_Draw', target: 'None', value: 1, data: '' }],
  }));

  const summoned = game.summonCreature(player1.hand.indexOf(creature));

  assert.equal(summoned.zone, 'BattleZone');
  assert.equal(player1.hand.at(-1).card, top);
});

test('a spell draw resolves after payment and moves the spell to the graveyard', () => {
  const { game, player1 } = mainGame();
  const top = player1.deck[0];
  addMana(player1);
  const spell = addToHand(player1, card('Draw Spell', {
    cardType: 'Spell',
    effects: [{ id: 'Spell_Draw', target: 'None', value: 1, data: '' }],
  }));

  const cast = game.castSpell(player1.hand.indexOf(spell));

  assert.equal(cast.zone, 'Graveyard');
  assert.equal(player1.graveyard[0], spell);
  assert.equal(player1.hand.at(-1).card, top);
  assert.equal(game.hasCastSpellThisTurn, true);
});

test('cost modifiers are applied and mana remains untouched when a card is unaffordable', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1);
  addMana(player1);
  const reducer = new CardInstance(card('Reducer', {
    effects: [{ id: 'CostDecrease_Summon_All', target: 'None', value: 1, data: '' }],
  }), player1);
  reducer.zone = 'BattleZone';
  player1.battleZone.push(reducer);
  const twoCost = addToHand(player1, card('Two Cost', { manaCost: 2 }));

  assert.equal(game.canAfford(player1, twoCost.card), true);
  game.summonCreature(player1.hand.indexOf(twoCost));
  player1.battleZone.splice(player1.battleZone.indexOf(reducer), 1);

  addMana(player1);
  const increase = new CardInstance(card('Increase', {
    effects: [{ id: 'CostIncrease_Summon_ByCiv', target: 'None', value: 1, data: 'Fire' }],
  }), player2);
  increase.zone = 'BattleZone';
  player2.battleZone.push(increase);
  const threeCost = addToHand(player1, card('Three Cost', { manaCost: 2 }));

  assert.equal(game.canAfford(player1, threeCost.card), false);
  assert.throws(() => game.summonCreature(player1.hand.indexOf(threeCost)), RuleViolationError);
  assert.equal(player1.untappedMana.length, 2);
});

test('supported destruction replacement returns a defeated creature to its owner hand', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = new CardInstance(card('Attacker', { power: 5000 }), player1);
  attacker.zone = 'BattleZone';
  player1.battleZone.push(attacker);
  const protectedCard = new CardInstance(card('Protected', {
    power: 1000,
    effects: [{ id: 'OnDestroyed_ToHand', target: 'None', value: 0, data: '' }],
  }), player2);
  protectedCard.zone = 'BattleZone';
  protectedCard.isTapped = true;
  player2.battleZone.push(protectedCard);

  game.attackCreature(0, 0);

  assert.equal(protectedCard.zone, 'Hand');
  assert.equal(player2.hand.at(-1), protectedCard);
  assert.equal(player2.graveyard.includes(protectedCard), false);
});
