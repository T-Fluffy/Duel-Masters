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

function addCreature(player, definition, { tapped = false } = {}) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'BattleZone';
  instance.isTapped = tapped;
  player.battleZone.push(instance);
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

test('destruction mana effect moves mana from both players to their graveyards', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, card('P1 Mana'));
  addMana(player2, card('P2 Mana'));
  addCreature(player1, card('Attacker', { power: 5000 }));
  const victim = addCreature(player2, card('Mana Destroyer', {
    effects: [{
      id: 'OnDestroyed_DestroyMana',
      target: 'None',
      value: 1,
      data: '',
    }],
  }), { tapped: true });

  game.attackCreature(0, 0);

  assert.equal(player1.manaZone.length, 0);
  assert.equal(player2.manaZone.length, 0);
  assert.equal(player1.graveyard[0].card.name, 'P1 Mana');
  assert.equal(player2.graveyard.some((instance) => instance === victim), true);
  assert.equal(player2.graveyard.some((instance) => instance.card.name === 'P2 Mana'), true);
});

test('destruction mass effect destroys every creature under its power limit', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = addCreature(player1, card('Attacker', { power: 5000 }));
  const weak = addCreature(player1, card('Weak Ally', { power: 2000 }));
  const victim = addCreature(player2, card('Mass Destroyer', {
    power: 1000,
    effects: [{
      id: 'OnDestroyed_DestroyAllPowerAtMost',
      target: 'None',
      value: 3000,
      data: '',
    }],
  }), { tapped: true });

  game.attackCreature(0, 0);

  assert.equal(victim.zone, 'Graveyard');
  assert.equal(weak.zone, 'Graveyard');
  assert.equal(attacker.zone, 'BattleZone');
});

test('destruction trigger can return a matching graveyard card', () => {
  const { game, player1, player2 } = mainGame();
  addCreature(player1, card('Attacker', { power: 5000 }));
  const buriedSpell = new CardInstance(card('Buried Spell', { cardType: 'Spell' }), player2);
  buriedSpell.zone = 'Graveyard';
  player2.graveyard.push(buriedSpell);
  const victim = addCreature(player2, card('Recovery Creature', {
    effects: [{
      id: 'OnDestroyed_ReturnFromGraveyard',
      target: 'None',
      value: 1,
      data: 'Spell',
    }],
  }), { tapped: true });

  game.attackCreature(0, 0);

  assert.equal(victim.zone, 'Graveyard');
  assert.equal(player2.hand.at(-1), buriedSpell);
  assert.equal(buriedSpell.zone, 'Hand');
});

test('destruction hand and shield effects resolve in card order', () => {
  const { game, player1, player2 } = mainGame();
  addCreature(player1, card('Attacker', { power: 5000 }));
  const victim = addCreature(player2, card('Hand Reset Creature', {
    effects: [
      { id: 'OnDestroyed_DiscardHand', target: 'None', value: 0, data: '' },
      { id: 'OnDestroyed_ShieldToHand', target: 'None', value: 0, data: '' },
      { id: 'OnDestroyed_ShieldToGrave', target: 'None', value: 0, data: '' },
    ],
  }), { tapped: true });
  const handShield = card('First Shield');
  const graveShield = card('Second Shield');
  player2.shields.length = 0;
  player2.shields.push(handShield, graveShield);

  game.attackCreature(0, 0);

  assert.equal(victim.zone, 'Graveyard');
  assert.equal(player1.hand.length, 0);
  assert.equal(player2.hand.length, 1);
  assert.equal(player2.hand[0].card, handShield);
  assert.equal(player2.graveyard.some((instance) => instance.card === graveShield), true);
  assert.equal(player2.shieldCount, 0);
});
