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
  race = '',
  effects = [],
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

function addMana(player, amount, civilization = 'Fire') {
  for (let index = 0; index < amount; index += 1) {
    const mana = new CardInstance(card(`Mana-${player.name}-${index}`, { civilization }), player);
    mana.zone = 'ManaZone';
    player.manaZone.push(mana);
  }
}

function addToHand(player, definition) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'Hand';
  player.hand.push(instance);
  return instance;
}

function addCreature(player, definition) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'BattleZone';
  player.battleZone.push(instance);
  return instance;
}

test('targeted destruction validates power before paying', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 2);
  const spell = addToHand(player1, card('Destroy Spell', {
    cardType: 'Spell',
    manaCost: 2,
    effects: [{
      id: 'Spell_DestroyPowerAtMost',
      target: 'AnyCreature',
      value: 3000,
      data: '',
    }],
  }));
  const tough = addCreature(player2, card('Too Tough', { power: 5000 }));

  assert.throws(
    () => game.castSpell(player1.hand.indexOf(spell), [{ owner: player2, index: 0 }]),
    /power greater than 3000/,
  );
  assert.equal(player1.hand.includes(spell), true);
  assert.equal(player1.untappedMana.length, 2);
  assert.equal(player2.battleZone.includes(tough), true);
});

test('targeted destruction destroys a legal creature', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 2);
  const spell = addToHand(player1, card('Destroy Spell', {
    cardType: 'Spell',
    manaCost: 2,
    effects: [{
      id: 'Spell_DestroyPowerAtMost',
      target: 'AnyCreature',
      value: 3000,
      data: '',
    }],
  }));
  const weak = addCreature(player2, card('Weak', { power: 2000 }));

  const cast = game.castSpell(player1.hand.indexOf(spell), [{ owner: player2, index: 0 }]);
  assert.equal(cast.zone, 'Graveyard');
  assert.equal(weak.zone, 'Graveyard');
});

test('targeted on-play return resolves after summoning and moves target to its owner hand', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 2);
  const creature = addToHand(player1, card('Bouncer', {
    manaCost: 2,
    effects: [{
      id: 'OnPlay_ReturnToHand',
      target: 'OpponentCreature',
      value: 0,
      data: '',
    }],
  }));
  const target = addCreature(player2, card('Target'));

  const summoned = game.summonCreature(player1.hand.indexOf(creature), { owner: player2, index: 0 });

  assert.equal(summoned.zone, 'BattleZone');
  assert.equal(target.zone, 'Hand');
  assert.equal(player2.hand.at(-1), target);
});

test('targeted spell with no chosen target resolves without applying its effect', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 1);
  const spell = addToHand(player1, card('Tap Spell', {
    cardType: 'Spell',
    effects: [{
      id: 'Spell_TapCreature',
      target: 'OpponentCreature',
      value: 0,
      data: '',
    }],
  }));
  const target = addCreature(player2, card('Target'));

  game.castSpell(player1.hand.indexOf(spell));

  assert.equal(target.isTapped, false);
  assert.equal(spell.zone, 'Graveyard');
});

test('boost spell changes target power only for the current turn', () => {
  const { game, player1 } = mainGame();
  addMana(player1, 1);
  const spell = addToHand(player1, card('Boost Spell', {
    cardType: 'Spell',
    effects: [{
      id: 'Spell_BoostPower',
      target: 'OwnCreature',
      value: 2000,
      data: '',
    }],
  }));
  const target = addCreature(player1, card('Creature', { power: 1000 }));

  game.castSpell(player1.hand.indexOf(spell), [{ owner: player1, index: 0 }]);

  assert.equal(target.tempPower, 2000);
});

test('search spell moves the first matching card from the deck to the hand', () => {
  const { game, player1 } = mainGame();
  addMana(player1, 1);
  const spell = addToHand(player1, card('Search Spell', {
    cardType: 'Spell',
    effects: [{
      id: 'Spell_SearchToHand',
      target: 'None',
      value: 0,
      data: 'Dragon',
    }],
  }));
  const nonMatch = card('Plain Creature');
  const match = card('Dragon Creature', { race: 'Dragon' });
  player1.deck.push(nonMatch, match);

  game.castSpell(player1.hand.indexOf(spell));

  assert.equal(player1.hand.some((instance) => instance.card === match), true);
  assert.equal(player1.deck.includes(nonMatch), true);
  assert.equal(player1.deck.includes(match), false);
  assert.equal(spell.zone, 'Graveyard');
});

test('graveyard-to-mana on-play effect moves only cards matching its filter', () => {
  const { game, player1 } = mainGame();
  addMana(player1, 1);
  const creature = addToHand(player1, card('Recovery Creature', {
    effects: [{
      id: 'OnPlay_FromGraveyardToMana',
      target: 'None',
      value: 1,
      data: 'Dragon',
    }],
  }));
  const nonMatch = new CardInstance(card('Plain Grave Creature'), player1);
  nonMatch.zone = 'Graveyard';
  const match = new CardInstance(card('Dragon Grave Creature', { race: 'Dragon' }), player1);
  match.zone = 'Graveyard';
  player1.graveyard.push(nonMatch, match);

  game.summonCreature(player1.hand.indexOf(creature));

  assert.equal(player1.manaZone.at(-1), match);
  assert.equal(match.zone, 'ManaZone');
  assert.deepEqual(player1.graveyard, [nonMatch]);
});

test('empty card races do not match nonempty search filters', () => {
  const { game, player1 } = mainGame();
  addMana(player1, 1);
  const spell = addToHand(player1, card('Search Spell', {
    cardType: 'Spell',
    effects: [{
      id: 'Spell_SearchToHand',
      target: 'None',
      value: 0,
      data: 'Dragon',
    }],
  }));
  const noRace = card('Unrelated Creature');
  player1.deck.push(noRace);

  game.castSpell(player1.hand.indexOf(spell));

  assert.equal(player1.hand.some((instance) => instance.card === noRace), false);
  assert.equal(player1.deck.includes(noRace), true);
});

test('on-play discard moves the requested random opponent cards to the graveyard', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 1);
  const creature = addToHand(player1, card('Discard Creature', {
    effects: [{
      id: 'OnPlay_DiscardOpponentRandom',
      target: 'None',
      value: 2,
      data: '',
    }],
  }));
  const handSize = player2.hand.length;

  game.summonCreature(player1.hand.indexOf(creature));

  assert.equal(player2.hand.length, handSize - 2);
  assert.equal(player2.graveyard.length, 2);
  assert.ok(player2.graveyard.every((instance) => instance.zone === 'Graveyard'));
});

test('discard spell moves the requested random opponent cards to the graveyard', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 1);
  const spell = addToHand(player1, card('Discard Spell', {
    cardType: 'Spell',
    effects: [{
      id: 'Spell_DiscardRandom',
      target: 'None',
      value: 2,
      data: '',
    }],
  }));
  const handSize = player2.hand.length;

  game.castSpell(player1.hand.indexOf(spell));

  assert.equal(player2.hand.length, handSize - 2);
  assert.equal(player2.graveyard.length, 2);
  assert.ok(player2.graveyard.every((instance) => instance.zone === 'Graveyard'));
});

test('up-to return spell can return creatures from both battle zones', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 2);
  const spell = addToHand(player1, card('Tidal Wave', {
    cardType: 'Spell',
    manaCost: 2,
    effects: [{
      id: 'Spell_ReturnUpToToHand',
      target: 'AnyCreature',
      value: 2,
      data: '',
    }],
  }));
  const ownCreature = addCreature(player1, card('Own Creature'));
  const opposingCreature = addCreature(player2, card('Opposing Creature'));

  game.castSpell(player1.hand.indexOf(spell), [
    { owner: player2, index: 0 },
    { owner: player1, index: 0 },
  ]);

  assert.equal(ownCreature.zone, 'Hand');
  assert.equal(opposingCreature.zone, 'Hand');
  assert.equal(player1.hand.includes(ownCreature), true);
  assert.equal(player2.hand.includes(opposingCreature), true);
  assert.equal(spell.zone, 'Graveyard');
});

test('up-to return spell rejects too many targets before paying', () => {
  const { game, player1, player2 } = mainGame();
  addMana(player1, 1);
  const spell = addToHand(player1, card('Tidal Wave', {
    cardType: 'Spell',
    effects: [{
      id: 'Spell_ReturnUpToToHand',
      target: 'AnyCreature',
      value: 1,
      data: '',
    }],
  }));
  const first = addCreature(player2, card('First Creature'));
  const second = addCreature(player2, card('Second Creature'));

  assert.throws(
    () => game.castSpell(player1.hand.indexOf(spell), [
      { owner: player2, index: 0 },
      { owner: player2, index: 1 },
    ]),
    /accepts at most 1 targets/,
  );
  assert.equal(player1.untappedMana.length, 1);
  assert.equal(first.zone, 'BattleZone');
  assert.equal(second.zone, 'BattleZone');
  assert.equal(spell.zone, 'Hand');
});
