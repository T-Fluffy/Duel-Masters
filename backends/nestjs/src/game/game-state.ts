import { CardInstance, Player } from './model';
import type { AttackDecisionKind } from './model';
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
  crewCivilization: string;
  hasCrew: boolean;
  crewPayerIndices: number[];
  attackDecisionPending: boolean;
  attackDecisionKind: string | null;
  attackDecisionShieldCount: number;
  attackDecisionValue: number;
  isEvolution: boolean;
  evolutionOf: string;
  hasTapAbility: boolean;
  canUseTapAbility: boolean;
  tapAbilityTargets: MatchTapTargetState[] | null;
  tapAbilityRaces: string[] | null;
  tapDecisionKind: string | null;
  isTapped: boolean;
  isSummoningSick: boolean;
  countOnly: boolean;
}

export interface MatchTapTargetState {
  side: DuelSide;
  index: number;
  label: string;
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
  scryWindowActive: boolean;
  scryOwnerSide: DuelSide | null;
  scryCards: MatchCardState[];
  attackDecisionWindowActive: boolean;
  attackDecisionOwnerSide: DuelSide | null;
  attackDecisionKind: string | null;
  attackDecisionShieldCount: number;
  attackDecisionValue: number;
  attackDecisionTargets: MatchTapTargetState[];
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
  const scryOwner = game.scryOwnerPlayer;
  const scryOwnerSide = scryOwner === null ? null : sideOf(game, scryOwner);
  const scryCards = scryOwnerSide === viewerSide
    ? game.scryCardsInWindow.map((card, index) => cardFromCard(card, `Scry:${index}`))
    : [];
  const attackDecision = game.pendingAttackDecision;
  const attackDecisionSource = game.attackDecisionSource;
  const attackDecisionOwnerSide = attackDecisionSource === null
    ? null
    : sideOf(game, attackDecisionSource.owner);
  const attackDecisionTargets = attackDecisionOwnerSide === viewerSide
    ? game.attackDecisionTargets.flatMap((instance) => {
      const location = locateTarget(instance, game);
      if (location === null) {
        return [];
      }
      return [{
        side: sideOf(game, location.owner),
        index: location.index,
        label: tapTargetLabel(location.owner === game.activePlayer, instance),
      }];
    })
    : [];
  const isViewerTurn = activeSide === viewerSide;
  const hasPendingChoice = game.shieldTriggerWindowActive
    || game.attackDecisionWindowActive
    || game.scryWindowActive;

  const state: DuelGameState = {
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
    scryWindowActive: game.scryWindowActive,
    scryOwnerSide,
    scryCards,
    attackDecisionWindowActive: game.attackDecisionWindowActive,
    attackDecisionOwnerSide,
    attackDecisionKind: attackDecision === null ? null : decisionKindForClient(attackDecision),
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
  annotateBattleZoneAbilities(game, state, viewerSide);
  annotateAttackDecisionSource(game, state);
  return state;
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
  return cardFromCard(instance.card, instanceId, instance.isTapped, instance.isSummoningSick);
}

function cardFromCard(
  card: CardInstance['card'],
  instanceId: string,
  isTapped = false,
  isSummoningSick = false,
): MatchCardState {
  return {
    instanceId,
    cardId: card.id,
    name: card.name,
    civilization: card.civilization,
    cardType: card.cardType,
    manaCost: card.manaCost,
    power: card.power,
    race: card.race,
    keywords: [...card.keywords].sort(),
    crewCivilization: card.crewCivilization ?? '',
    hasCrew: false,
    crewPayerIndices: [],
    attackDecisionPending: false,
    attackDecisionKind: null,
    attackDecisionShieldCount: 0,
    attackDecisionValue: 0,
    isEvolution: card.isEvolution,
    evolutionOf: card.evolutionOf,
    hasTapAbility: false,
    canUseTapAbility: false,
    tapAbilityTargets: null,
    tapAbilityRaces: null,
    tapDecisionKind: null,
    isTapped,
    isSummoningSick,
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
    crewCivilization: '',
    hasCrew: false,
    crewPayerIndices: [],
    attackDecisionPending: false,
    attackDecisionKind: null,
    attackDecisionShieldCount: 0,
    attackDecisionValue: 0,
    isEvolution: false,
    evolutionOf: '',
    hasTapAbility: false,
    canUseTapAbility: false,
    tapAbilityTargets: null,
    tapAbilityRaces: null,
    tapDecisionKind: null,
    isTapped: false,
    isSummoningSick: false,
    countOnly: true,
  };
}

function annotateBattleZoneAbilities(
  game: DuelGame,
  state: DuelGameState,
  viewerSide: DuelSide,
): void {
  const active = game.activePlayer;
  if (state.yourSide !== viewerSide || state.activeSide !== viewerSide
    || state.phase !== 'Main' || game.isGameOver || game.hasCreatureAttackedThisTurn
    || game.shieldTriggerWindowActive || game.scryWindowActive) {
    return;
  }
  const activeState = state.players.find((player) => player.side === viewerSide);
  if (activeState === undefined) {
    return;
  }
  for (let index = 0; index < active.battleZone.length; index += 1) {
    const creature = active.battleZone[index];
    const cardState = activeState.battleZone[index];
    if (cardState === undefined) {
      continue;
    }
    cardState.hasTapAbility = creature.card.hasTapAbility;
    const legalToUse = game.canUseTapAbility(active, index);
    cardState.canUseTapAbility = legalToUse;
    if (legalToUse) {
      const targeted = creature.card.tapAbilities.find((effect) => effect.target !== 'None');
      if (targeted !== undefined) {
        const targets = game.tapAbilityTargetPool(active, targeted).flatMap((target) => {
          const location = locateTarget(target, game);
          if (location === null) {
            return [];
          }
          return [{
            side: sideOf(game, location.owner),
            index: location.index,
            label: tapTargetLabel(location.owner === active, target),
          }];
        });
        if (targets.length > 0) {
          cardState.tapAbilityTargets = targets;
        }
      }
      const requiresRace = creature.card.tapAbilities.some((effect) =>
        effect.target === 'None'
        && [
          'Tap_ChooseRaceUntapEot',
          'Tap_ChooseRaceGrantSlayerEot',
          'Tap_ChooseRaceToHandEot',
          'Tap_ChooseRaceMustAttackPowerAttackerEot',
          'Tap_ChooseRaceUnblockableByPowerEot',
        ].includes(effect.id));
      if (requiresRace) {
        cardState.tapAbilityRaces = legalRaceChoices(game);
      }
      if (creature.card.tapAbilities.some((effect) =>
        effect.id === 'Tap_ChooseShieldLook' && effect.target === 'None')) {
        cardState.tapDecisionKind = 'shield';
      } else if (creature.card.tapAbilities.some((effect) =>
        effect.id === 'Tap_ScryTopCards' && effect.target === 'None')) {
        cardState.tapDecisionKind = 'scry';
      }
    }
  }

  for (let abilityIndex = 0; abilityIndex < active.battleZone.length; abilityIndex += 1) {
    const holder = active.battleZone[abilityIndex];
    if (!holder.card.hasCrew) {
      continue;
    }
    if (holder.card.tapAbilities.some((effect) =>
      effect.id === 'Tap_ChooseShieldLook' || effect.id === 'Tap_ScryTopCards')) {
      continue;
    }
    const payers: number[] = [];
    for (let payerIndex = 0; payerIndex < active.battleZone.length; payerIndex += 1) {
      if (game.canUseCrewAbility(active, abilityIndex, payerIndex)) {
        payers.push(payerIndex);
      }
    }
    const holderState = activeState.battleZone[abilityIndex];
    if (holderState !== undefined && payers.length > 0) {
      holderState.hasCrew = true;
      holderState.crewPayerIndices = payers;
    }
  }
}

function annotateAttackDecisionSource(game: DuelGame, state: DuelGameState): void {
  const source = game.attackDecisionSource;
  if (source === null || source.owner === null
    || state.attackDecisionOwnerSide !== state.yourSide) {
    return;
  }
  const owner = state.players.find((player) => player.side === sideOf(game, source.owner));
  const index = source.owner.battleZone.indexOf(source);
  const cardState = owner?.battleZone[index];
  if (cardState === undefined) {
    return;
  }
  cardState.attackDecisionPending = true;
  cardState.attackDecisionKind = state.attackDecisionKind;
  cardState.attackDecisionShieldCount = state.attackDecisionShieldCount;
  cardState.attackDecisionValue = state.attackDecisionValue;
}

function legalRaceChoices(game: DuelGame): string[] {
  return [...new Set(
    [game.player1, game.player2]
      .flatMap((player) => player.battleZone)
      .map((creature) => creature.card.race.trim())
      .filter((race) => race.length > 0),
  )].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }));
}

function locateTarget(
  instance: CardInstance,
  game: DuelGame,
): { owner: Player; index: number } | null {
  const players = [game.activePlayer, game.opponent];
  for (const owner of players) {
    for (const zone of [owner.battleZone, owner.manaZone, owner.graveyard]) {
      const index = zone.indexOf(instance);
      if (index >= 0) {
        return { owner, index };
      }
    }
  }
  return null;
}

function tapTargetLabel(own: boolean, instance: CardInstance): string {
  const ownerWord = own ? 'Your' : 'Their';
  return instance.card.isCreature
    ? `${ownerWord} creature - ${instance.card.name} (${instance.card.power} power)`
    : `${ownerWord} card - ${instance.card.name}`;
}

function decisionKindForClient(kind: AttackDecisionKind): string {
  switch (kind) {
    case 'LookAtShields':
      return 'lookAtShields';
    case 'SearchToHand':
      return 'searchToHand';
    case 'DestroyCreature':
      return 'destroyCreature';
    case 'DestroyPowerAtMost':
      return 'destroyPowerAtMost';
  }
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
