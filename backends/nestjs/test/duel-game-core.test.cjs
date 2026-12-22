const test = require('node:test');
const assert = require('node:assert/strict');
const { DuelGame } = require('../dist/game/duel-game.js');
const { Card, CardInstance, Player } = require('../dist/game/model.js');
const { RuleViolationError } = require('../dist/game/rule-violation.js');

function card(name, {
  civilization = 'Fire',
  cardType = 'Creature',
  manaCost = 1,
  effects = [],
  keywords = [],
} = {}) {
  return new Card({
    id: name,
    name,
    civilization,
    cardType,
    manaCost,
    effects,
    keywords,
  });
}

function createGame(deckSize = 12) {
  const firstDeck = Array.from({ length: deckSize }, (_, index) => card(`P1-${index}`));
  const secondDeck = Array.from({ length: deckSize }, (_, index) => card(`P2-${index}`));
  const player1 = new Player('P1', firstDeck);
  const player2 = new Player('P2', secondDeck);
  const game = new DuelGame(player1, player2, () => 0.5);
  return { game, player1, player2 };
}

test('starts with five shields and five hand cards while preserving unshuffled deck order', () => {
  const { game, player1, player2 } = createGame(13);

  game.startGame(false);

  assert.deepEqual(player1.shields.map((value) => value.id), [
    'P1-0', 'P1-1', 'P1-2', 'P1-3', 'P1-4',
  ]);
  assert.deepEqual(player1.hand.map((value) => value.card.id), [
    'P1-5', 'P1-6', 'P1-7', 'P1-8', 'P1-9',
  ]);
  assert.deepEqual(player1.deck.map((value) => value.id), ['P1-10', 'P1-11', 'P1-12']);
  assert.equal(player2.shieldCount, 5);
  assert.equal(game.currentPhase, 'Untap');
});

test('advances through draw and main phases, then switches active player at turn end', () => {
  const { game, player1, player2 } = createGame();
  game.startGame(false);
  const topCardId = player1.deck[0].id;

  game.startTurn();
  assert.equal(game.currentPhase, 'Draw');
  game.draw();
  assert.equal(game.currentPhase, 'Main');
  assert.equal(player1.hand.at(-1).card.id, topCardId);

  game.endMainPhase();
  game.endTurn();
  assert.equal(game.activePlayer, player2);
  assert.equal(game.currentTurnNumber, 2);
  assert.equal(game.currentPhase, 'Untap');
});

test('charges one mana per turn and can spend that new mana immediately', () => {
  const { game, player1 } = createGame();
  game.startGame(false);
  game.startTurn();
  game.draw();
  player1.hand[0] = new CardInstance(card('FireMana'), player1);
  player1.hand[1] = new CardInstance(card('FireSummon'), player1);
  player1.hand[0].zone = 'Hand';
  player1.hand[1].zone = 'Hand';

  game.playManaToManaZone(0);
  const summoned = game.summonCreature(0);

  assert.equal(summoned.zone, 'BattleZone');
  assert.equal(summoned.isSummoningSick, true);
  assert.equal(player1.manaZone[0].isTapped, true);
  assert.throws(() => game.playManaToManaZone(0), RuleViolationError);
});

test('rejects a card with unported effects without spending mana or removing it from hand', () => {
  const { game, player1 } = createGame();
  game.startGame(false);
  game.startTurn();
  game.draw();
  const fireMana = new CardInstance(card('Mana'), player1);
  const effectCard = new CardInstance(
    card('EffectCreature', { effects: [{ id: 'OnPlay_TapCreature', target: 'OpponentCreature', value: 0, data: '' }] }),
    player1,
  );
  player1.manaZone.push(fireMana);
  player1.hand[0] = effectCard;

  assert.throws(() => game.summonCreature(0), /does not yet support effect/);
  assert.equal(player1.hand[0], effectCard);
  assert.equal(fireMana.isTapped, false);
});

test('decking out during draw immediately awards the game to the opponent', () => {
  const { game, player1, player2 } = createGame(10);
  game.startGame(false);
  game.startTurn();

  game.draw();

  assert.equal(game.isGameOver, true);
  assert.equal(game.winningPlayer, player2);
  assert.throws(() => game.endMainPhase(), RuleViolationError);
});
