const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');
const { SnapshotRandom } = require('../dist/game/snapshot-random.js');

function card(name, {
  tapAbilities = [],
  power = 1000,
  cardType = 'Creature',
  keywords = [],
  race = '',
  civilization = 'Fire',
  crewCivilization = null,
  effects = [],
} = {}) {
  return new Card({
    id: name,
    name,
    civilization,
    cardType,
    manaCost: 1,
    power,
    keywords,
    race,
    effects,
    tapAbilities,
    crewCivilization,
  });
}

function gameWithAbility(tapAbilities, snapshotable = false, crewCivilization = null) {
  const player1 = new Player('P1', Array.from({ length: 12 }, (_, index) => card(`P1-${index}`)));
  const player2 = new Player('P2', Array.from({ length: 12 }, (_, index) => card(`P2-${index}`)));
  const game = new DuelGame(player1, player2, snapshotable ? new SnapshotRandom() : () => 0.5);
  game.startGame(false);
  game.startTurn();
  game.draw();

  const abilityCreature = new CardInstance(card('Ability Creature', {
    tapAbilities,
    crewCivilization,
  }), player1);
  abilityCreature.zone = 'BattleZone';
  player1.battleZone.push(abilityCreature);
  return { game, player1, player2, abilityCreature };
}

test('Tap_Draw taps the creature and draws the configured number of cards', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_Draw', target: 'None', value: 2, data: '' },
  ]);
  player1.deck.unshift(card('Draw B'), card('Draw A'));
  const previousHandSize = player1.hand.length;

  game.activateTapAbility(0);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(player1.hand.length, previousHandSize + 2);
  assert.deepEqual(player1.hand.slice(-2).map((instance) => instance.card.name), ['Draw B', 'Draw A']);
});

test('Tap_ChargeMana moves the top card of the deck into the mana zone', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_ChargeMana', target: 'None', value: 0, data: '' },
  ]);
  const topCard = card('Mana from Deck');
  player1.deck.unshift(topCard);

  game.activateTapAbility(0);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(player1.manaZone.at(-1).card, topCard);
  assert.equal(player1.deck.includes(topCard), false);
});

test('Tap_DiscardRandom discards the configured number of opponent cards', () => {
  const { game, player2, abilityCreature } = gameWithAbility([
    { id: 'Tap_DiscardRandom', target: 'None', value: 2, data: '' },
  ]);
  player2.hand.length = 0;
  const cards = ['Keep?', 'Discard A', 'Discard B'].map((name) =>
    new CardInstance(card(name), player2));
  player2.hand.push(...cards);

  game.activateTapAbility(0);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(player2.hand.length, 1);
  assert.equal(player2.graveyard.length, 2);
});

test('Tap_GraveToMana and Tap_HandToMana preserve the .NET zone selection order', () => {
  const { game, player1 } = gameWithAbility([
    { id: 'Tap_GraveToMana', target: 'None', value: 1, data: '' },
    { id: 'Tap_HandToMana', target: 'None', value: 1, data: '' },
  ]);
  const graveTop = new CardInstance(card('Recent Grave Card'), player1);
  const graveBottom = new CardInstance(card('Old Grave Card'), player1);
  graveTop.zone = 'Graveyard';
  graveBottom.zone = 'Graveyard';
  player1.graveyard.push(graveBottom, graveTop);
  const handTop = player1.hand[0];

  game.activateTapAbility(0);

  assert.equal(player1.manaZone.at(-2), graveTop);
  assert.equal(player1.manaZone.at(-1), handTop);
  assert.equal(player1.graveyard.includes(graveBottom), true);
  assert.equal(player1.hand.includes(handTop), false);
});

test('Tap_ManaToGrave moves the top mana card of each player to their graveyard', () => {
  const { game, player1, player2 } = gameWithAbility([
    { id: 'Tap_ManaToGrave', target: 'None', value: 0, data: '' },
  ]);
  const ownMana = new CardInstance(card('Own Mana'), player1);
  const opponentMana = new CardInstance(card('Opponent Mana'), player2);
  player1.manaZone.push(ownMana);
  player2.manaZone.push(opponentMana);

  game.activateTapAbility(0);

  assert.equal(player1.graveyard.at(-1), ownMana);
  assert.equal(player2.graveyard.at(-1), opponentMana);
});

test('Tap_OpponentDestroysOwnCreature destroys the opponent lowest-power creature', () => {
  const { game, player2 } = gameWithAbility([
    { id: 'Tap_OpponentDestroysOwnCreature', target: 'None', value: 0, data: '' },
  ]);
  const weak = new CardInstance(card('Weak', { power: 1000 }), player2);
  const strong = new CardInstance(card('Strong', { power: 3000 }), player2);
  player2.battleZone.push(weak, strong);

  game.activateTapAbility(0);

  assert.deepEqual(player2.battleZone, [strong]);
  assert.equal(player2.graveyard.at(-1), weak);
});

test('Tap_DeckSearchCreatureToHand selects the strongest creature and shuffles', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_DeckSearchCreatureToHand', target: 'None', value: 0, data: '' },
  ]);
  const weak = card('Weak Search Creature', { power: 1000 });
  const strongest = card('Strong Search Creature', { power: 5000 });
  const spell = new Card({
    id: 'High Power Spell',
    name: 'High Power Spell',
    civilization: 'Fire',
    cardType: 'Spell',
    manaCost: 1,
    power: 99000,
  });
  player1.deck.splice(0, player1.deck.length, weak, spell, strongest);
  const remaining = player1.deck.filter((item) => item !== strongest);
  const handSize = player1.hand.length;

  game.activateTapAbility(0);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(player1.hand.length, handSize + 1);
  assert.equal(player1.hand.at(-1).card, strongest);
  assert.deepEqual(player1.deck.slice().sort((a, b) => a.id.localeCompare(b.id)),
    remaining.slice().sort((a, b) => a.id.localeCompare(b.id)));
});

test('Tap_DeckSearchDragonSummonEotDestroy summons the strongest matching Dragon with Speed Attacker', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_DeckSearchDragonSummonEotDestroy', target: 'None', value: 0, data: 'Dragon' },
  ], true);
  const weak = card('Small Dragon', { race: 'Armored Dragon', power: 3000 });
  const strongest = card('Great Dragon', { race: 'Dragon / Phoenix', power: 7000 });
  const unrelated = card('Beast Folk', { race: 'Beast Folk', power: 12000 });
  const spell = new Card({
    id: 'Dragon Search Spell',
    name: 'Dragon Search Spell',
    civilization: 'Fire',
    cardType: 'Spell',
    manaCost: 1,
  });
  const deckLengthBeforeCandidates = player1.deck.length;
  player1.deck.unshift(weak, unrelated, spell, strongest);

  game.activateTapAbility(0);

  const summoned = player1.battleZone.at(-1);
  assert.equal(abilityCreature.isTapped, true);
  assert.equal(summoned.card, strongest);
  assert.equal(summoned.isSummoningSick, false);
  assert.equal(summoned.hasKeywordNow('SpeedAttacker'), true);
  assert.equal(game.captureSnapshot().pendingDestroyAtEndOfTurnIds.length, 1);
  assert.equal(player1.deck.includes(strongest), false);
  assert.equal(player1.deck.length, deckLengthBeforeCandidates + 3);

  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );
  const restoredSummoned = restored.player1.battleZone.at(-1);
  assert.equal(restored.captureSnapshot().pendingDestroyAtEndOfTurnIds.length, 1);
  restored.attackPlayer(1);
  assert.equal(restoredSummoned.attackedThisTurn, true);
  restored.endMainPhase();
  restored.endTurn();

  assert.equal(restoredSummoned.zone, 'Graveyard');
  assert.equal(restored.player1.graveyard.includes(restoredSummoned), true);
  assert.deepEqual(restored.captureSnapshot().pendingDestroyAtEndOfTurnIds, []);
});

test('Tap_DeckSearchDragonSummonEotDestroy shuffles even when no matching creature exists', () => {
  const { game, player1 } = gameWithAbility([
    { id: 'Tap_DeckSearchDragonSummonEotDestroy', target: 'None', value: 0, data: 'Dragon' },
  ], true);
  const before = [...player1.deck];

  game.activateTapAbility(0);

  assert.equal(player1.battleZone.length, 1);
  assert.equal(player1.deck.length, before.length);
  assert.equal(player1.deck.includes(before[0]), true);
  assert.deepEqual(game.captureSnapshot().pendingDestroyAtEndOfTurnIds, []);
});

for (const scenario of [
  {
    name: 'Tap_ReturnSpellFromManaToHand',
    target: 'OwnManaZone',
    targetType: 'Spell',
    targetOwner: 'own',
  },
  {
    name: 'Tap_ReturnCreatureFromManaToHand',
    target: 'OwnManaZone',
    targetType: 'Creature',
    targetOwner: 'own',
  },
  {
    name: 'Tap_ReturnManaCardToHand',
    target: 'OpponentManaZone',
    targetType: 'Creature',
    targetOwner: 'opponent',
  },
  {
    name: 'Tap_ReturnGraveCreatureToHand',
    target: 'OwnGraveyard',
    targetType: 'Creature',
    targetOwner: 'own',
    data: 'Darkness',
    civilization: 'Darkness',
  },
]) {
  test(`${scenario.name} moves the selected legal zone card to its owner's hand`, () => {
    const { game, player1, player2, abilityCreature } = gameWithAbility([
      {
        id: scenario.name,
        target: scenario.target,
        value: 0,
        data: scenario.data ?? '',
      },
    ]);
    const owner = scenario.targetOwner === 'own' ? player1 : player2;
    const zone = scenario.target === 'OwnGraveyard' ? owner.graveyard : owner.manaZone;
    const selected = new CardInstance(card('Selected Return Target', {
      cardType: scenario.targetType,
      civilization: scenario.civilization ?? 'Fire',
    }), owner);
    selected.zone = scenario.target === 'OwnGraveyard' ? 'Graveyard' : 'ManaZone';
    zone.push(selected);

    game.activateTapAbility(0, [{ owner, index: zone.length - 1 }]);

    assert.equal(abilityCreature.isTapped, true);
    assert.equal(selected.zone, 'Hand');
    assert.equal(owner.hand.at(-1), selected);
    assert.equal(zone.includes(selected), false);
  });
}

test('mana and graveyard return abilities reject wrong type, civilization, and owner without tapping', () => {
  const cases = [
    {
      ability: 'Tap_ReturnSpellFromManaToHand',
      scope: 'OwnManaZone',
      owner: 'own',
      definition: { cardType: 'Creature' },
    },
    {
      ability: 'Tap_ReturnCreatureFromManaToHand',
      scope: 'OwnManaZone',
      owner: 'own',
      definition: { cardType: 'Spell' },
    },
    {
      ability: 'Tap_ReturnManaCardToHand',
      scope: 'OpponentManaZone',
      owner: 'own',
      definition: { cardType: 'Creature' },
    },
    {
      ability: 'Tap_ReturnGraveCreatureToHand',
      scope: 'OwnGraveyard',
      owner: 'own',
      definition: { cardType: 'Creature', civilization: 'Fire' },
      data: 'Darkness',
    },
  ];

  for (const scenario of cases) {
    const { game, player1, player2, abilityCreature } = gameWithAbility([{
      id: scenario.ability,
      target: scenario.scope,
      value: 0,
      data: scenario.data ?? '',
    }]);
    const owner = scenario.owner === 'own' ? player1 : player2;
    const inGraveyard = scenario.scope === 'OwnGraveyard';
    const zone = inGraveyard ? owner.graveyard : owner.manaZone;
    const target = new CardInstance(card('Illegal Target', scenario.definition), owner);
    target.zone = inGraveyard ? 'Graveyard' : 'ManaZone';
    zone.push(target);

    assert.throws(
      () => game.activateTapAbility(0, [{ owner, index: 0 }]),
      /not a spell|not a creature|must target one of your opponent|cannot be targeted/,
    );
    assert.equal(abilityCreature.isTapped, false);
    assert.equal(target.zone, inGraveyard ? 'Graveyard' : 'ManaZone');
  }
});

test('Tap_GrantUnblockableCivEot and Tap_GrantCanAttackUntappedCivEot affect matching allies', () => {
  const { game, player1 } = gameWithAbility([
    { id: 'Tap_GrantUnblockableCivEot', target: 'None', value: 0, data: 'Fire' },
    { id: 'Tap_GrantCanAttackUntappedCivEot', target: 'None', value: 0, data: 'Fire' },
  ]);
  const fire = new CardInstance(card('Fire Ally', { civilization: 'Fire' }), player1);
  const water = new CardInstance(card('Water Ally', { civilization: 'Water' }), player1);
  player1.battleZone.push(fire, water);

  game.activateTapAbility(0);

  assert.equal(fire.hasKeywordNow('Unblockable'), true);
  assert.equal(fire.hasKeywordNow('CanAttackUntappedCreatures'), true);
  assert.equal(water.hasKeywordNow('Unblockable'), false);
});

test('Tap_UntapOwnCivEot untaps only the owner civilization at end of turn', () => {
  const { game, player1, player2 } = gameWithAbility([
    { id: 'Tap_UntapOwnCivEot', target: 'None', value: 0, data: 'Light' },
  ]);
  const ownLight = new CardInstance(card('Own Light', { civilization: 'Light' }), player1);
  const ownFire = new CardInstance(card('Own Fire', { civilization: 'Fire' }), player1);
  const opponentLight = new CardInstance(card('Opponent Light', { civilization: 'Light' }), player2);
  ownLight.isTapped = true;
  ownFire.isTapped = true;
  opponentLight.isTapped = true;
  player1.battleZone.push(ownLight, ownFire);
  player2.battleZone.push(opponentLight);

  game.activateTapAbility(0);
  assert.equal(ownLight.isTapped, true);
  game.endMainPhase();
  game.endTurn();

  assert.equal(ownLight.isTapped, false);
  assert.equal(ownFire.isTapped, true);
  assert.equal(opponentLight.isTapped, true);
});

test('Tap_ChooseRaceUntapEot untaps matching creatures on both sides at end of turn', () => {
  const { game, player1, player2 } = gameWithAbility([
    { id: 'Tap_ChooseRaceUntapEot', target: 'None', value: 0, data: '' },
  ]);
  const ownHuman = new CardInstance(card('Own Human', { race: 'Human' }), player1);
  const opponentHuman = new CardInstance(card('Opponent Human', { race: 'Human' }), player2);
  const opponentBeast = new CardInstance(card('Opponent Beast', { race: 'Beast' }), player2);
  ownHuman.isTapped = true;
  opponentHuman.isTapped = true;
  opponentBeast.isTapped = true;
  player1.battleZone.push(ownHuman);
  player2.battleZone.push(opponentHuman, opponentBeast);

  game.activateTapAbility(0, [], 'Human');
  game.endMainPhase();
  game.endTurn();

  assert.equal(ownHuman.isTapped, false);
  assert.equal(opponentHuman.isTapped, false);
  assert.equal(opponentBeast.isTapped, true);
});

test('race untap choices reject absent races before tapping the source', () => {
  const { game, abilityCreature } = gameWithAbility([
    { id: 'Tap_ChooseRaceUntapEot', target: 'None', value: 0, data: '' },
  ]);

  assert.throws(() => game.activateTapAbility(0, [], 'Human'), /needs a race in the battle zone/);
  assert.equal(abilityCreature.isTapped, false);
});

test('snapshot preserves deferred tap untap effects through end-turn resolution', () => {
  const { game, player1 } = gameWithAbility([
    { id: 'Tap_UntapOwnCivEot', target: 'None', value: 0, data: 'Light' },
  ], true);
  const light = new CardInstance(card('Light Ally', { civilization: 'Light' }), player1);
  light.isTapped = true;
  player1.battleZone.push(light);
  game.activateTapAbility(0);
  const snapshot = JSON.parse(JSON.stringify(game.captureSnapshot()));

  const restored = DuelGame.restoreSnapshot(snapshot);
  assert.deepEqual(restored.captureSnapshot(), snapshot);
  restored.endMainPhase();
  restored.endTurn();

  assert.equal(restored.player1.battleZone.find((instance) =>
    instance.card.name === 'Light Ally').isTapped, false);
});

test('Tap_ChooseRaceToHandEot replaces destruction only for the owner selected race', () => {
  const { game, player1, player2 } = gameWithAbility([
    { id: 'Tap_ChooseRaceToHandEot', target: 'None', value: 0, data: '' },
  ], true);
  const destroyAbility = {
    id: 'Tap_DestroyPowerAtMost',
    target: 'AnyCreature',
    value: 5000,
    data: '',
  };
  const ownDestroyer = new CardInstance(card('Own Destroyer', {
    tapAbilities: [destroyAbility],
  }), player1);
  const secondOwnDestroyer = new CardInstance(card('Second Own Destroyer', {
    tapAbilities: [destroyAbility],
  }), player1);
  const ownHuman = new CardInstance(card('Own Human', { race: 'Human' }), player1);
  const opponentHuman = new CardInstance(card('Opponent Human', { race: 'Human' }), player2);
  player1.battleZone.push(ownDestroyer, secondOwnDestroyer, ownHuman);
  player2.battleZone.push(opponentHuman);

  game.activateTapAbility(0, [], 'Human');
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );
  const restoredOwnHuman = restored.player1.battleZone.find((instance) =>
    instance.card.name === 'Own Human');
  const restoredOpponentHuman = restored.player2.battleZone[0];

  restored.activateTapAbility(1, [{ owner: restored.player1, index: 3 }]);
  assert.equal(restored.player1.hand.includes(restoredOwnHuman), true);
  assert.equal(restored.player1.graveyard.includes(restoredOwnHuman), false);

  restored.activateTapAbility(2, [{ owner: restored.player2, index: 0 }]);
  assert.equal(restored.player2.graveyard.includes(restoredOpponentHuman), true);
  assert.equal(restored.player2.hand.includes(restoredOpponentHuman), false);
});

test('Tap_GrantOwnCivPowerDoubleBreakerDestroyEot buffs, persists, and destroys survivors after battle', () => {
  const { game, player1, player2 } = gameWithAbility([
    {
      id: 'Tap_GrantOwnCivPowerDoubleBreakerDestroyEot',
      target: 'None',
      value: 4000,
      data: 'Darkness',
    },
  ], true);
  const markedAttacker = new CardInstance(card('Darkness Attacker', {
    civilization: 'Darkness',
    power: 3000,
  }), player1);
  const markedBreaker = new CardInstance(card('Darkness Breaker', {
    civilization: 'Darkness',
    power: 1000,
  }), player1);
  const unrelated = new CardInstance(card('Water Creature', {
    civilization: 'Water',
    power: 1000,
  }), player1);
  const blocker = new CardInstance(card('Tapped Blocker', { power: 6000 }), player2);
  markedAttacker.zone = 'BattleZone';
  markedBreaker.zone = 'BattleZone';
  unrelated.zone = 'BattleZone';
  blocker.zone = 'BattleZone';
  blocker.isTapped = true;
  player1.battleZone.push(markedAttacker, markedBreaker, unrelated);
  player2.battleZone.push(blocker);
  player2.shields.length = 0;
  player2.shields.push(card('Shield 1'), card('Shield 2'), card('Shield 3'), card('Shield 4'));

  game.activateTapAbility(0);
  assert.equal(markedAttacker.tempPower, 4000);
  assert.equal(markedAttacker.hasKeywordNow('DoubleBreaker'), true);
  assert.equal(unrelated.tempPower, 0);

  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );
  const restoredAttacker = restored.player1.battleZone.find((instance) =>
    instance.card.name === 'Darkness Attacker');
  const restoredBreaker = restored.player1.battleZone.find((instance) =>
    instance.card.name === 'Darkness Breaker');
  const restoredBlocker = restored.player2.battleZone[0];
  assert.equal(restoredAttacker.tempPower, 4000);
  assert.equal(restoredAttacker.hasKeywordNow('DoubleBreaker'), true);

  restored.attackCreature(1, 0);
  assert.equal(restored.player1.graveyard.includes(restoredAttacker), true);
  assert.equal(restored.player2.graveyard.includes(restoredBlocker), true);

  restored.attackPlayer(1);
  assert.equal(restored.player2.shieldCount, 2);
  assert.equal(restored.player1.battleZone.includes(restoredBreaker), true);
  restored.endMainPhase();
  restored.endTurn();
  assert.equal(restoredBreaker.tempPower, 0);
  assert.equal(restoredBreaker.hasKeywordNow('DoubleBreaker'), false);
});

test('Tap_ChooseRaceMustAttackPowerAttackerEot persists its buff and attack obligation', () => {
  const { game, player1, player2 } = gameWithAbility([
    {
      id: 'Tap_ChooseRaceMustAttackPowerAttackerEot',
      target: 'None',
      value: 2000,
      data: '',
    },
  ], true);
  const ownHuman = new CardInstance(card('Own Human', {
    race: 'Human',
    power: 3000,
  }), player1);
  const tappedOpponentHuman = new CardInstance(card('Tapped Opponent Human', {
    race: 'Human',
    power: 4000,
  }), player2);
  const reserveOpponentHuman = new CardInstance(card('Reserve Opponent Human', {
    race: 'Human',
    power: 1000,
  }), player2);
  ownHuman.zone = 'BattleZone';
  tappedOpponentHuman.zone = 'BattleZone';
  reserveOpponentHuman.zone = 'BattleZone';
  tappedOpponentHuman.isTapped = true;
  player1.battleZone.push(ownHuman);
  player2.battleZone.push(tappedOpponentHuman, reserveOpponentHuman);

  game.activateTapAbility(0, [], 'Human');
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );
  const restoredOwnHuman = restored.player1.battleZone[1];
  const restoredReserveHuman = restored.player2.battleZone[1];
  assert.equal(restoredOwnHuman.tempAttackPower, 2000);
  assert.equal(restoredReserveHuman.tempAttackPower, 2000);
  assert.throws(() => restored.endMainPhase(), /Own Human.*must attack/);

  restored.attackCreature(1, 0);
  assert.equal(restored.player1.battleZone.includes(restoredOwnHuman), true);
  assert.equal(restored.player2.graveyard.some((instance) =>
    instance.card.name === 'Tapped Opponent Human'), true);
  restored.endMainPhase();
  restored.endTurn();
  assert.equal(restoredOwnHuman.tempAttackPower, 0);
  assert.equal(restoredReserveHuman.tempAttackPower, 0);
  assert.deepEqual(restored.captureSnapshot().pendingMustAttackRaces, []);
});

test('Tap_ChooseRaceUnblockableByPowerEot filters blockers by current power after restore', () => {
  const { game, player1, player2 } = gameWithAbility([
    {
      id: 'Tap_ChooseRaceUnblockableByPowerEot',
      target: 'None',
      value: 3000,
      data: '',
    },
  ], true);
  const attacker = new CardInstance(card('Beast Folk Attacker', {
    race: 'Beast Folk',
    power: 1000,
  }), player1);
  const weakBlocker = new CardInstance(card('Weak Blocker', {
    power: 3000,
    keywords: ['Blocker'],
  }), player2);
  const strongBlocker = new CardInstance(card('Strong Blocker', {
    power: 4000,
    keywords: ['Blocker'],
  }), player2);
  attacker.zone = 'BattleZone';
  weakBlocker.zone = 'BattleZone';
  strongBlocker.zone = 'BattleZone';
  player1.battleZone.push(attacker);
  player2.battleZone.push(weakBlocker, strongBlocker);

  game.activateTapAbility(0, [], 'Beast Folk');
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );
  assert.deepEqual(restored.readyBlockerIndices(1), [1]);
  assert.throws(
    () => restored.attackPlayer(1, 0),
    /power 3000 or less/,
  );
  assert.equal(restored.player1.battleZone[1].isTapped, false);
  assert.equal(restored.player2.battleZone[0].isTapped, false);

  restored.attackPlayer(1, 1);
  assert.equal(restored.player2.battleZone[1].isTapped, true);
});

test('Tap_BlockBreaksShieldEot breaks a shield after a matching-civilization blocked battle', () => {
  const { game, player1, player2 } = gameWithAbility([
    {
      id: 'Tap_BlockBreaksShieldEot',
      target: 'None',
      value: 0,
      data: 'Nature',
    },
  ], true);
  const attacker = new CardInstance(card('Nature Attacker', {
    civilization: 'Nature',
    power: 5000,
    effects: [{
      id: 'BlockedTrigger_BreakOneShield',
      target: 'None',
      value: 0,
      data: '',
    }],
  }), player1);
  const blocker = new CardInstance(card('Blocker', {
    power: 1000,
    keywords: ['Blocker'],
  }), player2);
  attacker.zone = 'BattleZone';
  blocker.zone = 'BattleZone';
  player1.battleZone.push(attacker);
  player2.battleZone.push(blocker);
  const triggerShield = card('Blocked Trigger Shield', { keywords: ['ShieldTrigger'] });
  const secondShield = card('Second Shield');
  player2.shields.length = 0;
  player2.shields.push(triggerShield, secondShield);

  game.activateTapAbility(0);
  const restored = DuelGame.restoreSnapshot(
    JSON.parse(JSON.stringify(game.captureSnapshot())),
  );
  restored.attackPlayer(1, 0);

  assert.equal(restored.player2.shieldCount, 0);
  assert.deepEqual(restored.player2.hand.slice(-2).map((instance) => instance.card.name), [
    triggerShield.name,
    secondShield.name,
  ]);
  assert.equal(restored.shieldTriggerWindowActive, true);
  assert.deepEqual(restored.pendingTriggerHandIndices, [restored.player2.hand.length - 2]);
});

test('Tap_BlockBreaksShieldEot does not add a shield break for a different civilization', () => {
  const { game, player1, player2 } = gameWithAbility([
    {
      id: 'Tap_BlockBreaksShieldEot',
      target: 'None',
      value: 0,
      data: 'Nature',
    },
  ]);
  const attacker = new CardInstance(card('Fire Attacker', {
    civilization: 'Fire',
    power: 5000,
  }), player1);
  const blocker = new CardInstance(card('Blocker', {
    power: 1000,
    keywords: ['Blocker'],
  }), player2);
  attacker.zone = 'BattleZone';
  blocker.zone = 'BattleZone';
  player1.battleZone.push(attacker);
  player2.battleZone.push(blocker);
  player2.shields.length = 0;
  player2.shields.push(card('Shield'));

  game.activateTapAbility(0);
  game.attackPlayer(1, 0);

  assert.equal(player2.shieldCount, 1);
});

test('unsupported tap abilities fail closed without tapping the creature', () => {
  const { game, abilityCreature } = gameWithAbility([
    { id: 'Tap_NotModelled', target: 'None', value: 0, data: '' },
  ]);

  assert.throws(() => game.activateTapAbility(0), /does not yet support tap ability/);
  assert.equal(abilityCreature.isTapped, false);
});

test('tap abilities cannot be used by a summoning-sick creature', () => {
  const { game, abilityCreature } = gameWithAbility([
    { id: 'Tap_Draw', target: 'None', value: 1, data: '' },
  ]);
  abilityCreature.isSummoningSick = true;

  assert.throws(() => game.activateTapAbility(0), /summoning sickness/);
  assert.equal(abilityCreature.isTapped, false);
});

test('Tap_TapOpponentCreature taps the selected legal opponent creature', () => {
  const { game, player2, abilityCreature } = gameWithAbility([
    { id: 'Tap_TapOpponentCreature', target: 'OpponentCreature', value: 0, data: '' },
  ]);
  const target = new CardInstance(card('Opponent Creature'), player2);
  target.zone = 'BattleZone';
  player2.battleZone.push(target);

  game.activateTapAbility(0, [{ owner: player2, index: 0 }]);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(target.isTapped, true);
});

test('a tap ability rejects an illegal target before tapping its source', () => {
  const { game, player1, player2, abilityCreature } = gameWithAbility([
    { id: 'Tap_TapOpponentCreature', target: 'OpponentCreature', value: 0, data: '' },
  ]);
  const ownTarget = new CardInstance(card('Own Creature'), player1);
  ownTarget.zone = 'BattleZone';
  player1.battleZone.push(ownTarget);
  const opponentTarget = new CardInstance(card('Already Tapped'), player2);
  opponentTarget.zone = 'BattleZone';
  opponentTarget.isTapped = true;
  player2.battleZone.push(opponentTarget);

  assert.throws(
    () => game.activateTapAbility(0, [{ owner: player1, index: 1 }]),
    /cannot target that creature/,
  );
  assert.equal(abilityCreature.isTapped, false);
  assert.equal(ownTarget.isTapped, false);

  assert.throws(
    () => game.activateTapAbility(0, [{ owner: player2, index: 0 }]),
    /cannot be targeted by this tap ability/,
  );
  assert.equal(abilityCreature.isTapped, false);
});

test('Tap_DestroyPowerAtMost validates the power limit before paying its tap cost', () => {
  const { game, player2, abilityCreature } = gameWithAbility([
    { id: 'Tap_DestroyPowerAtMost', target: 'OpponentCreature', value: 2000, data: '' },
  ]);
  const target = new CardInstance(card('Too Powerful', { power: 3000 }), player2);
  target.zone = 'BattleZone';
  player2.battleZone.push(target);

  assert.throws(
    () => game.activateTapAbility(0, [{ owner: player2, index: 0 }]),
    /power greater than 2000/,
  );
  assert.equal(abilityCreature.isTapped, false);
  assert.equal(target.zone, 'BattleZone');
});

test('targeted tap abilities apply temporary power and keyword effects', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_BoostPowerEot', target: 'OwnCreature', value: 3000, data: '' },
  ]);
  const target = new CardInstance(card('Own Creature'), player1);
  target.zone = 'BattleZone';
  player1.battleZone.push(target);

  game.activateTapAbility(0, [{ owner: player1, index: 1 }]);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(target.tempPower, 3000);
});

test('race-selected Slayer applies to matching creatures on both battle zones', () => {
  const { game, player1, player2, abilityCreature } = gameWithAbility([
    { id: 'Tap_ChooseRaceGrantSlayerEot', target: 'None', value: 0, data: '' },
  ]);
  const ownDragon = new CardInstance(card('Own Dragon', { race: 'Dragon' }), player1);
  const opposingDragon = new CardInstance(card('Opposing Dragon', { race: 'dragon' }), player2);
  const otherRace = new CardInstance(card('Beast Folk', { race: 'Beast Folk' }), player2);
  for (const [owner, creature] of [
    [player1, ownDragon],
    [player2, opposingDragon],
    [player2, otherRace],
  ]) {
    creature.zone = 'BattleZone';
    owner.battleZone.push(creature);
  }

  game.activateTapAbility(0, [], 'Dragon');

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(ownDragon.hasKeywordNow('Slayer'), true);
  assert.equal(opposingDragon.hasKeywordNow('Slayer'), true);
  assert.equal(otherRace.hasKeywordNow('Slayer'), false);
});

test('race-selected tap ability rejects a race absent from both battle zones before tapping', () => {
  const { game, abilityCreature } = gameWithAbility([
    { id: 'Tap_ChooseRaceGrantSlayerEot', target: 'None', value: 0, data: '' },
  ]);

  assert.throws(
    () => game.activateTapAbility(0, [], 'Dragon'),
    /needs a race in the battle zone/,
  );
  assert.equal(abilityCreature.isTapped, false);
});

test('Tap_ScryTopCards opens a private ordering window and accepts an exact permutation', () => {
  const { game, player1, player2, abilityCreature } = gameWithAbility([
    { id: 'Tap_ScryTopCards', target: 'None', value: 3, data: '' },
  ], true);
  const topCards = ['Scry A', 'Scry B', 'Scry C'].map((name) => card(name));
  player1.deck.unshift(...topCards);

  game.activateTapAbilityScry(0);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(game.scryWindowActive, true);
  assert.equal(game.scryOwnerPlayer, player1);
  assert.deepEqual(game.scryCardsInWindow.map((item) => item.name), ['Scry A', 'Scry B', 'Scry C']);
  assert.throws(() => game.endMainPhase(), /pending deck-order decision/);
  assert.throws(
    () => game.submitScryOrder(player2, [0, 1, 2]),
    /Only the scry owner/,
  );
  assert.throws(
    () => game.submitScryOrder(player1, [0, 0, 2]),
    /does not match the cards/,
  );
  assert.equal(game.scryWindowActive, true);

  const snapshot = JSON.parse(JSON.stringify(game.captureSnapshot()));
  const restored = DuelGame.restoreSnapshot(snapshot);
  restored.submitScryOrder(restored.player1, [2, 0, 1]);

  assert.equal(restored.scryWindowActive, false);
  assert.deepEqual(
    restored.player1.deck.slice(0, 3).map((item) => item.name),
    ['Scry C', 'Scry A', 'Scry B'],
  );
});

test('scry abilities refuse to open a window when too few deck cards remain', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_ScryTopCards', target: 'None', value: 3, data: '' },
  ]);
  player1.deck.splice(0, player1.deck.length, card('Only one'));

  assert.throws(() => game.activateTapAbilityScry(0), /does not have enough cards/);
  assert.equal(abilityCreature.isTapped, false);
  assert.equal(game.scryWindowActive, false);
});

test('Tap_ChooseShieldLook taps its source and returns the selected shield without moving it', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_ChooseShieldLook', target: 'None', value: 0, data: '' },
  ]);
  const shield = card('Private Shield');
  player1.shields[2] = shield;

  const peeked = game.activateTapAbilityShield(0, 2);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(peeked, shield);
  assert.equal(player1.shields[2], shield);
});

test('Tap_ChooseShieldLook rejects an invalid shield index before tapping its source', () => {
  const { game, abilityCreature } = gameWithAbility([
    { id: 'Tap_ChooseShieldLook', target: 'None', value: 0, data: '' },
  ]);

  assert.throws(() => game.activateTapAbilityShield(0, 99), /not in the player's shield zone/);
  assert.equal(abilityCreature.isTapped, false);
});

test('Crew taps a matching ready payer while allowing its holder to be already tapped', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_Draw', target: 'None', value: 1, data: '' },
  ], false, 'Light');
  abilityCreature.isTapped = true;
  const payer = new CardInstance(card('Light Payer', { civilization: 'Light' }), player1);
  payer.zone = 'BattleZone';
  player1.battleZone.push(payer);
  player1.deck.unshift(card('Crew Draw'));
  const previousHandSize = player1.hand.length;

  game.activateCrewAbility(0, 1);

  assert.equal(abilityCreature.isTapped, true);
  assert.equal(payer.isTapped, true);
  assert.equal(player1.hand.length, previousHandSize + 1);
  assert.equal(player1.hand.at(-1).card.name, 'Crew Draw');
});

test('Crew validates payer civilization before spending the tap', () => {
  const { game, player1, abilityCreature } = gameWithAbility([
    { id: 'Tap_Draw', target: 'None', value: 1, data: '' },
  ], false, 'Light');
  const payer = new CardInstance(card('Fire Payer'), player1);
  payer.zone = 'BattleZone';
  player1.battleZone.push(payer);

  assert.throws(() => game.activateCrewAbility(0, 1), /is not a Light creature/);
  assert.equal(abilityCreature.isTapped, false);
  assert.equal(payer.isTapped, false);
});

test('Crew resolves targeted abilities using the separate payer', () => {
  const { game, player1, player2 } = gameWithAbility([
    { id: 'Tap_TapOpponentCreature', target: 'OpponentCreature', value: 0, data: '' },
  ], false, 'Light');
  const payer = new CardInstance(card('Light Payer', { civilization: 'Light' }), player1);
  payer.zone = 'BattleZone';
  player1.battleZone.push(payer);
  const target = new CardInstance(card('Opponent Creature'), player2);
  target.zone = 'BattleZone';
  player2.battleZone.push(target);

  game.activateCrewAbility(0, 1, [{ owner: player2, index: 0 }]);

  assert.equal(payer.isTapped, true);
  assert.equal(target.isTapped, true);
});
