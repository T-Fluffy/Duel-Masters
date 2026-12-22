const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');
const { RuleViolationError } = require('../dist/game/rule-violation.js');

function card(name, {
  power = 0,
  keywords = [],
  cardType = 'Creature',
  effects = [],
  civilization = 'Fire',
  race = '',
} = {}) {
  return new Card({
    id: name,
    name,
    civilization,
    cardType,
    manaCost: 1,
    power,
    race,
    keywords,
    effects,
  });
}

function mainGame() {
  const deck1 = Array.from({ length: 12 }, (_, index) => card(`P1-${index}`));
  const deck2 = Array.from({ length: 12 }, (_, index) => card(`P2-${index}`));
  const player1 = new Player('P1', deck1);
  const player2 = new Player('P2', deck2);
  const game = new DuelGame(player1, player2, () => 0.5);
  game.startGame(false);
  game.startTurn();
  game.draw();
  player1.shields.length = 0;
  player2.shields.length = 0;
  return { game, player1, player2 };
}

function putCreature(player, definition, { tapped = false, sick = false } = {}) {
  const instance = new CardInstance(definition, player);
  instance.zone = 'BattleZone';
  instance.isTapped = tapped;
  instance.isSummoningSick = sick;
  player.battleZone.push(instance);
  return instance;
}

function addMana(player, amount = 1) {
  for (let index = 0; index < amount; index += 1) {
    const mana = new CardInstance(card(`Mana-${player.name}-${index}`), player);
    mana.zone = 'ManaZone';
    player.manaZone.push(mana);
  }
}

test('direct attack breaks shields into the defender hand and taps the attacker', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Attacker', { power: 5000 }));
  const shield = card('Shield');
  player2.shields.push(shield);

  game.attackPlayer(0);

  assert.equal(attacker.isTapped, true);
  assert.deepEqual(player2.shields, []);
  assert.equal(player2.hand.at(-1).card, shield);
  assert.equal(player2.graveyard.length, 0);
  assert.equal(game.isGameOver, false);
});

test('race breaker adds one shield per matching allied creature', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Crew Breaker', {
    race: 'Survivor',
    effects: [{
      id: 'Breaker_PerOtherRace',
      target: 'None',
      value: 0,
      data: 'Survivor',
    }],
  }));
  putCreature(player1, card('First Survivor', { race: 'Survivor' }));
  putCreature(player1, card('Second Survivor', { race: 'Survivor' }));
  putCreature(player1, card('Other Race', { race: 'Beast Folk' }));
  putCreature(player2, card('Opponent Survivor', { race: 'Survivor' }));
  player2.shields.push(card('Shield 1'), card('Shield 2'), card('Shield 3'), card('Shield 4'));

  game.attackPlayer(0);

  assert.equal(player2.shieldCount, 1);
});

test('a direct attack with no shields wins, while reaching zero shields alone does not', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('First', { power: 5000, keywords: ['DoubleBreaker'] }));
  player2.shields.push(card('One'), card('Two'));

  game.attackPlayer(0);
  assert.equal(player2.shieldCount, 0);
  assert.equal(game.isGameOver, false);

  putCreature(player1, card('Final', { power: 5000 }));
  game.attackPlayer(1);
  assert.equal(game.winningPlayer, player1);
});

test('blocker intercepts and battles, and illegal targets leave combat state unchanged', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Attacker', { power: 3000 }));
  const blocker = putCreature(player2, card('Blocker', {
    power: 5000,
    keywords: ['Blocker'],
  }), { sick: true });
  player2.shields.push(card('Shield'));

  assert.throws(() => game.attackCreature(0, 0), RuleViolationError);
  assert.equal(attacker.isTapped, false);
  assert.equal(blocker.isTapped, false);

  game.attackPlayer(0, 0);

  assert.equal(attacker.zone, 'Graveyard');
  assert.equal(blocker.isTapped, true);
  assert.equal(player2.shieldCount, 1);
});

test('static race aura increases another matching creature power', () => {
  const { game, player1, player2 } = mainGame();
  const dragon = putCreature(player1, card('Dragon', { power: 3000, race: 'Dragon' }));
  putCreature(player1, card('Dragon Aura', {
    effects: [{
      id: 'StaticPower_AuraRace',
      target: 'None',
      value: 1000,
      data: 'dragon',
    }],
  }));
  const defender = putCreature(player2, card('Defender', { power: 3500 }), { tapped: true });

  game.attackCreature(0, 0);

  assert.equal(defender.zone, 'Graveyard');
  assert.equal(dragon.zone, 'BattleZone');
});

test('always-on power counts matching allies and race requirements', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Growing Creature', {
    power: 3000,
    effects: [
      {
        id: 'StaticPower_AlwaysPerOtherCreature',
        target: 'None',
        value: 500,
        data: 'Dragon',
      },
      {
        id: 'StaticPower_AlwaysWhileHaveRace',
        target: 'None',
        value: 500,
        data: 'Dragon',
      },
    ],
  }));
  putCreature(player1, card('Dragon Ally', { race: 'Dragon' }));
  const defender = putCreature(player2, card('Defender', { power: 3900 }), { tapped: true });

  game.attackCreature(0, 0);

  assert.equal(defender.zone, 'Graveyard');
  assert.equal(attacker.zone, 'BattleZone');
});

test('attack-only static power uses matching allies and graveyard civilizations', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Graveyard Fighter', {
    power: 3000,
    effects: [
      {
        id: 'StaticPower_AttackPerOtherCreature',
        target: 'None',
        value: 1000,
        data: 'Dragon',
      },
      {
        id: 'StaticPower_AttackPerGraveyardCiv',
        target: 'None',
        value: 1000,
        data: 'Water',
      },
      {
        id: 'StaticPower_AttackWhileHaveRace',
        target: 'None',
        value: 500,
        data: 'Dragon',
      },
    ],
  }));
  putCreature(player1, card('Dragon Ally', { race: 'Dragon' }));
  const buried = new CardInstance(card('Buried Water Card', { civilization: 'Water' }), player1);
  buried.zone = 'Graveyard';
  player1.graveyard.push(buried);
  const defender = putCreature(player2, card('Defender', { power: 5000 }), { tapped: true });

  game.attackCreature(0, 0);

  assert.equal(defender.zone, 'Graveyard');
  assert.equal(attacker.zone, 'BattleZone');
});

test('attack restrictions and summoning sickness are checked before tapping the creature', () => {
  const { game, player1 } = mainGame();
  const sick = putCreature(player1, card('Sick', { power: 2000 }), { sick: true });

  assert.throws(() => game.attackPlayer(0), /summoning sickness/);
  assert.equal(sick.isTapped, false);

  sick.isSummoningSick = false;
  const restricted = putCreature(player1, card('Restricted', {
    power: 2000,
    keywords: ['CannotAttackPlayers'],
  }));
  assert.throws(() => game.attackPlayer(1), /can't attack players/);
  assert.equal(restricted.isTapped, false);
});

test('Turbo Speed Attacker aura clears existing sickness for its controller only', () => {
  const { game, player1, player2 } = mainGame();
  const existing = putCreature(player1, card('Existing Creature'), { sick: true });
  const enemy = putCreature(player2, card('Enemy'), { sick: true });
  addMana(player1);
  const aura = new CardInstance(card('Turbo Aura', {
    effects: [{
      id: 'StaticTurbo_SpeedAttackerAll',
      target: 'None',
      value: 0,
      data: '',
    }],
  }), player1);
  aura.zone = 'Hand';
  player1.hand.push(aura);

  const summoned = game.summonCreature(player1.hand.indexOf(aura));

  assert.equal(summoned.isSummoningSick, false);
  assert.equal(existing.isSummoningSick, false);
  assert.equal(enemy.isSummoningSick, true);
});

test('Turbo Speed Attacker aura lets future summons enter without sickness', () => {
  const { game, player1 } = mainGame();
  putCreature(player1, card('Turbo Aura', {
    effects: [{
      id: 'StaticTurbo_SpeedAttackerAll',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));
  addMana(player1);
  const fresh = new CardInstance(card('Fresh Trooper'), player1);
  fresh.zone = 'Hand';
  player1.hand.push(fresh);

  const summoned = game.summonCreature(player1.hand.indexOf(fresh));

  assert.equal(summoned.isSummoningSick, false);
});

test('combat refuses boards with unported effects before changing state', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, new Card({
    id: 'EffectAttacker',
    name: 'EffectAttacker',
    civilization: 'Fire',
    cardType: 'Creature',
    manaCost: 1,
    power: 3000,
    effects: [{ id: 'AttackTrigger_UnportedTestEffect', target: 'None', value: 1, data: '' }],
  }));
  player2.shields.push(card('Shield'));

  assert.throws(() => game.attackPlayer(0), /does not yet support effect/);
  assert.equal(attacker.isTapped, false);
  assert.equal(player2.shieldCount, 1);
});

test('attack triggers draw and charge mana before the attack resolves', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Trigger Attacker', {
    power: 3000,
    effects: [
      { id: 'AttackTrigger_Draw', target: 'None', value: 1, data: '' },
      { id: 'AttackTrigger_ChargeMana', target: 'None', value: 0, data: '' },
    ],
  }));
  const drawn = player1.deck[0];
  const charged = card('Charged');
  player1.deck.push(charged);
  player2.shields.push(card('Shield'));
  const handSize = player1.hand.length;

  game.attackPlayer(0);

  assert.equal(attacker.isTapped, true);
  assert.equal(player1.hand.length, handSize + 1);
  assert.equal(player1.hand.at(-1).card, drawn);
  assert.equal(player1.manaZone.at(-1).card, charged);
  assert.equal(player2.shieldCount, 0);
});

test('attack trigger discards the requested number of random opponent cards', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Discard Attacker', {
    effects: [{
      id: 'AttackTrigger_DiscardOpponentRandom',
      target: 'None',
      value: 2,
      data: '',
    }],
  }));
  const handSize = player2.hand.length;

  game.attackPlayer(0);

  assert.equal(player2.hand.length, handSize - 2);
  assert.equal(player2.graveyard.length, 2);
  assert.ok(player2.graveyard.every((instance) => instance.zone === 'Graveyard'));
});

test('attack trigger can discard the opponent entire hand', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Hand Discard Attacker', {
    effects: [{
      id: 'AttackTrigger_OpponentDiscardsHand',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));

  game.attackPlayer(0);

  assert.equal(player2.hand.length, 0);
  assert.equal(player2.graveyard.length, 5);
});

test('attack trigger taps the weakest opponent creature of a matching civilization', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Civilization Tapper', {
    power: 8000,
    effects: [{
      id: 'AttackTrigger_TapCreature',
      target: 'None',
      value: 0,
      data: 'fire or nature',
    }],
  }));
  const fire = putCreature(player2, card('Fire Creature', {
    power: 1000,
    civilization: 'Fire',
  }));
  const nature = putCreature(player2, card('Nature Creature', {
    power: 7000,
    civilization: 'Nature',
  }), { tapped: true });

  game.attackCreature(0, 1);

  assert.equal(fire.isTapped, true);
  assert.equal(nature.zone, 'Graveyard');
  assert.equal(attacker.zone, 'BattleZone');
});

test('unblocked attack untaps the attackers other creatures', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Untapper', {
    effects: [{
      id: 'AttackTrigger_UntapAllOwnExceptSelf',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));
  const helper = putCreature(player1, card('Tapped Helper'), { tapped: true });
  const enemy = putCreature(player2, card('Tapped Enemy'), { tapped: true });
  player2.shields.push(card('Shield'));

  game.attackPlayer(0);

  assert.equal(attacker.isTapped, true);
  assert.equal(helper.isTapped, false);
  assert.equal(enemy.isTapped, true);
  assert.equal(player2.shieldCount, 0);
});

test('blocked attack trigger breaks one shield after the blocker battle', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Shield Breaker', {
    power: 5000,
    effects: [{
      id: 'BlockedTrigger_BreakOneShield',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));
  const blocker = putCreature(player2, card('Blocker', {
    power: 3000,
    keywords: ['Blocker'],
  }));
  const shield = card('Blocked Attack Shield');
  player2.shields.push(shield);

  game.attackPlayer(0, 0);

  assert.equal(attacker.zone, 'BattleZone');
  assert.equal(blocker.zone, 'Graveyard');
  assert.equal(player2.shieldCount, 0);
  assert.equal(player2.hand.at(-1).card, shield);
});

test('attack decisions pause the hit until the shield look is accepted', () => {
  const { game, player1, player2 } = mainGame();
  const attacker = putCreature(player1, card('Shield Looker', {
    effects: [{
      id: 'AttackTrigger_MayLookAtShields',
      target: 'None',
      value: 1,
      data: '',
    }],
  }));
  player2.shields.push(card('Shield'));

  game.attackPlayer(0);

  assert.equal(game.pendingAttackDecision, 'LookAtShields');
  assert.equal(game.attackDecisionSource, attacker);
  assert.equal(player2.shieldCount, 1);
  assert.throws(() => game.endMainPhase(), /pending attack choice/);

  game.acceptAttackLookAtShields([0]);

  assert.equal(game.attackDecisionWindowActive, false);
  assert.equal(player2.shieldCount, 0);
});

test('attack shield-look decision rejects an invalid selection without closing', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Shield Looker', {
    effects: [{
      id: 'AttackTrigger_MayLookAtShields',
      target: 'None',
      value: 2,
      data: '',
    }],
  }));
  player2.shields.push(card('Shield 1'), card('Shield 2'));

  game.attackPlayer(0);

  assert.throws(() => game.acceptAttackLookAtShields([0]), /exactly 2 distinct shields/);
  assert.equal(game.attackDecisionWindowActive, true);
  assert.equal(player2.shieldCount, 2);
  game.declineAttackDecision();
  assert.equal(player2.shieldCount, 1);
});

test('attack search choice takes the strongest card and resumes shield breaking', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Deck Searcher', {
    effects: [{
      id: 'AttackTrigger_MaySearchToHand',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));
  const weak = card('Weak Search Card', { power: 1000 });
  const strong = card('Strong Search Card', { power: 9000 });
  player1.deck.push(weak, strong);
  player2.shields.push(card('Shield'));

  game.attackPlayer(0);
  assert.equal(game.pendingAttackDecision, 'SearchToHand');
  game.acceptAttackSearchToHand();

  assert.equal(player1.hand.at(-1).card, strong);
  assert.equal(player1.deck.includes(weak), true);
  assert.equal(player1.deck.includes(strong), false);
  assert.equal(player2.shieldCount, 0);
});

test('power-capped attack destroy validates targets and resumes a creature battle', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Destroy Attacker', {
    power: 7000,
    effects: [{
      id: 'AttackTrigger_MayDestroyPowerAtMost',
      target: 'None',
      value: 3000,
      data: '',
    }],
  }));
  const target = putCreature(player2, card('Attack Target', { power: 5000 }), { tapped: true });
  const legalChoice = putCreature(player2, card('Legal Choice', { power: 2000 }));
  const illegalChoice = putCreature(player2, card('Illegal Choice', { power: 4000 }));

  game.attackCreature(0, 0);

  assert.equal(game.pendingAttackDecision, 'DestroyPowerAtMost');
  assert.deepEqual(game.attackDecisionTargets, [legalChoice]);
  assert.throws(() => game.acceptAttackDestroy(player2, 2), /not a legal target/);
  game.acceptAttackDestroy(player2, 1);

  assert.equal(target.zone, 'Graveyard');
  assert.equal(legalChoice.zone, 'Graveyard');
  assert.equal(illegalChoice.zone, 'BattleZone');
  assert.equal(game.attackDecisionWindowActive, false);
});

test('power-capped player attack destroys the chosen legal creature after shield break', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Power Destroyer', {
    effects: [{
      id: 'AttackTrigger_MayDestroyPowerAtMost',
      target: 'None',
      value: 2000,
      data: '',
    }],
  }));
  const victim = putCreature(player2, card('Victim', { power: 2000 }));
  player2.shields.push(card('Shield'));

  game.attackPlayer(0);
  assert.equal(player2.shieldCount, 1);
  game.acceptAttackDestroy(player2, 0);

  assert.equal(player2.shieldCount, 0);
  assert.equal(victim.zone, 'Graveyard');
});

test('unblocked destroy choice opens after the attack breaks a shield', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Unblocked Destroyer', {
    effects: [{
      id: 'AttackTrigger_UnblockedMayDestroy',
      target: 'None',
      value: 0,
      data: '',
    }],
  }));
  const victim = putCreature(player2, card('Victim'));
  player2.shields.push(card('Shield'));

  game.attackPlayer(0);

  assert.equal(player2.shieldCount, 0);
  assert.equal(game.pendingAttackDecision, 'DestroyCreature');
  game.declineAttackDecision();
  assert.equal(victim.zone, 'BattleZone');
  assert.equal(game.attackDecisionWindowActive, false);
});

test('attacks-each-turn creatures must attack when a legal attack exists', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('MustAttack', {
    power: 3000,
    keywords: ['AttacksEachTurn'],
  }));
  player2.shields.push(card('Shield'));

  assert.throws(() => game.endMainPhase(), /must attack before you can end the turn/);
  game.attackPlayer(0);
  game.endMainPhase();
  assert.equal(game.currentPhase, 'End');
});

test('a lone Survivor is destroyed at the end of the turn', () => {
  const { game, player2 } = mainGame();
  const survivor = putCreature(player2, card('Survivor', {
    power: 2000,
    keywords: ['Survivor'],
  }));

  game.endMainPhase();
  game.endTurn();

  assert.equal(survivor.zone, 'Graveyard');
  assert.deepEqual(player2.battleZone, []);
});

test('shield-trigger window prevents other actions until the defender plays or declines it', () => {
  const { game, player1, player2 } = mainGame();
  putCreature(player1, card('Attacker', { power: 5000 }));
  player2.shields.push(card('Trigger', { keywords: ['ShieldTrigger'] }));

  game.attackPlayer(0);

  assert.equal(game.shieldTriggerWindowActive, true);
  assert.deepEqual(game.pendingTriggerHandIndices, [5]);
  assert.throws(() => game.playManaToManaZone(0), /Resolve the pending Shield Trigger/);
  const triggered = game.playShieldTrigger(5);
  assert.equal(triggered.zone, 'BattleZone');
  assert.equal(game.shieldTriggerWindowActive, false);
});
