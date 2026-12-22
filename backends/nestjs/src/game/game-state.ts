import { CardInstance, Player } from './model';
import { DuelGame } from './duel-game';

export type DuelSide = 'Player1' | 'Player2';

export interface PendingBlockState {
  attackerIndex: number;
  blocksAvailable: number;
}

export interface MatchCardState {
  instanceId: string;
  cardId: string;
  name: string;
  civilization: string;
  cardType: string;
  manaCost: number;
  power: number;
  race: string;
  keywords: string[];
  isTapped: boolean;
  isSummoningSick: boolean;
  countOnly: boolean;
}

export interface MatchPlayerState {
  side: DuelSide;
  name: string;
  hand: MatchCardState[];
  handCount: number;
  manaZone: MatchCardState[];
  battleZone: MatchCardState[];
  graveyard: MatchCardState[];
  graveyardCount: number;
  shieldCount: number;
  deckCount: number;
  untappedMana: number;
}

export interface DuelGameState {
  matchCode: string;
  yourSide: DuelSide;
  activeSide: DuelSide;
  phase: string;
  turnNumber: number;
  yourTurn: boolean;
  canPlayMana: boolean;
  canSummonOrCast: boolean;
  canAttack: boolean;
  shieldTriggerWindowActive: boolean;
  shieldTriggerOwnerSide: DuelSide | null;
  pendingTriggerHandIndices: number[];
  attackDecisionWindowActive: boolean;
  attackDecisionOwnerSide: DuelSide | null;
  attackDecisionKind: string | null;
  attackDecisionShieldCount: number;
  attackDecisionValue: number;
  attackDecisionTargets: MatchCardState[];
  attackPending: boolean;
  attackPendingAttackerIndex: number;
  blocksAvailable: number;
  isGameOver: boolean;
  winnerId: string | null;
  players: MatchPlayerState[];
}

export function createDuelGameState(
  game: DuelGame,
  matchCode: string,
  viewerSide: DuelSide,
  pendingBlock: PendingBlockState | null = null,
): DuelGameState {
  if (viewerSide !== 'Player1' && viewerSide !== 'Player2') {
    throw new TypeError('Viewer side must be Player1 or Player2.');
  }
  const activeSide = sideOf(game, game.activePlayer);
  const shieldTriggerOwner = game.shieldTriggerOwnerPlayer;
  const shieldTriggerOwnerSide = shieldTriggerOwner === null
    ? null
    : sideOf(game, shieldTriggerOwner);
  const attackDecision = game.pendingAttackDecision;
  const attackDecisionSource = game.attackDecisionSource;
  const attackDecisionOwnerSide = attackDecisionSource === null
    ? null
    : sideOf(game, attackDecisionSource.owner);
  const attackDecisionTargets = attackDecisionOwnerSide === viewerSide
    ? game.attackDecisionTargets.map((instance, index) =>
      cardFromInstance(instance, `${sideOf(game, instance.owner)}:T:${index}`))
    : [];
  const isViewerTurn = activeSide === viewerSide;
  const hasPendingChoice = game.shieldTriggerWindowActive || game.attackDecisionWindowActive;

  return {
    matchCode,
    yourSide: viewerSide,
    activeSide,
    phase: game.currentPhase,
    turnNumber: game.currentTurnNumber,
    yourTurn: isViewerTurn,
    canPlayMana: isViewerTurn
      && game.currentPhase === 'Main'
      && !game.hasChargedManaThisTurn
      && !game.isGameOver
      && !hasPendingChoice,
    canSummonOrCast: isViewerTurn
      && game.currentPhase === 'Main'
      && !game.hasCreatureAttackedThisTurn
      && !game.isGameOver
      && !hasPendingChoice,
    canAttack: isViewerTurn
      && game.currentPhase === 'Main'
      && !game.hasCreatureAttackedThisTurn
      && !game.isGameOver
      && !hasPendingChoice,
    shieldTriggerWindowActive: game.shieldTriggerWindowActive,
    shieldTriggerOwnerSide,
    pendingTriggerHandIndices: shieldTriggerOwnerSide === viewerSide
      ? game.pendingTriggerHandIndices
      : [],
    attackDecisionWindowActive: game.attackDecisionWindowActive,
    attackDecisionOwnerSide,
    attackDecisionKind: attackDecision,
    attackDecisionShieldCount: game.attackDecisionWindowActive
      ? game.attackDecisionShieldCount
      : 0,
    attackDecisionValue: game.attackDecisionWindowActive ? game.attackDecisionValue : 0,
    attackDecisionTargets,
    attackPending: pendingBlock !== null,
    attackPendingAttackerIndex: pendingBlock?.attackerIndex ?? -1,
    blocksAvailable: pendingBlock?.blocksAvailable ?? 0,
    isGameOver: game.isGameOver,
    winnerId: game.winningPlayer === null ? null : sideOf(game, game.winningPlayer),
    players: [
      playerState(game.player1, 'Player1', viewerSide),
      playerState(game.player2, 'Player2', viewerSide),
    ],
  };
}

function playerState(
  player: Player,
  side: DuelSide,
  viewerSide: DuelSide,
): MatchPlayerState {
  return {
    side,
    name: player.name,
    hand: player.hand.map((instance, index) => side === viewerSide
      ? cardFromInstance(instance, `${side}:H:${index}`)
      : faceDownCard(`${side}:H:${index}`)),
    handCount: player.hand.length,
    manaZone: player.manaZone.map((instance, index) =>
      cardFromInstance(instance, `${side}:M:${index}`)),
    battleZone: player.battleZone.map((instance, index) =>
      cardFromInstance(instance, `${side}:B:${index}`)),
    graveyard: player.graveyard.map((instance, index) =>
      cardFromInstance(instance, `${side}:G:${index}`)),
    graveyardCount: player.graveyard.length,
    shieldCount: player.shieldCount,
    deckCount: player.deck.length,
    untappedMana: player.untappedMana.length,
  };
}

function cardFromInstance(instance: CardInstance, instanceId: string): MatchCardState {
  return {
    instanceId,
    cardId: instance.card.id,
    name: instance.card.name,
    civilization: instance.card.civilization,
    cardType: instance.card.cardType,
    manaCost: instance.card.manaCost,
    power: instance.card.power,
    race: instance.card.race,
    keywords: [...instance.card.keywords].sort(),
    isTapped: instance.isTapped,
    isSummoningSick: instance.isSummoningSick,
    countOnly: false,
  };
}

function faceDownCard(instanceId: string): MatchCardState {
  return {
    instanceId,
    cardId: '',
    name: '',
    civilization: '',
    cardType: '',
    manaCost: 0,
    power: 0,
    race: '',
    keywords: [],
    isTapped: false,
    isSummoningSick: false,
    countOnly: true,
  };
}

function sideOf(game: DuelGame, player: Player | null): DuelSide {
  if (player === game.player1) {
    return 'Player1';
  }
  if (player === game.player2) {
    return 'Player2';
  }
  throw new Error('Game state references a player outside this duel.');
}
