import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import type { PoolClient, QueryResultRow } from 'pg';
import { DatabaseService } from '../database/database.service';
import { Card, CardInstance, Player } from '../game/model';
import type { CardData, CardType, Civilization, Keyword } from '../game/model';
import { parseCardRulesData } from '../game/card-rules';
import { DuelGame } from '../game/duel-game';
import { RuleViolationError } from '../game/rule-violation';
import { SnapshotRandom } from '../game/snapshot-random';
import {
  createDuelGameState,
  DuelSide,
  DuelGameState,
  MatchCardState,
  PendingBlockState,
} from '../game/game-state';
import { applyEloRating } from './elo-rating';
import { matchSnapshotVersion, MatchSnapshot } from './match-snapshot';

const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codeLength = 6;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const civilizations = new Set<Civilization>([
  'Light', 'Water', 'Darkness', 'Fire', 'Nature', 'Zero',
]);
const cardTypes = new Set<CardType>(['Creature', 'Spell', 'EvolutionCreature']);
const keywords = new Set<Keyword>([
  'Blocker', 'ShieldTrigger', 'DoubleBreaker', 'TripleBreaker', 'SpeedAttacker',
  'Slayer', 'PowerAttacker', 'Unblockable', 'CannotAttackPlayers',
  'CannotAttackCreatures', 'CanAttackUntappedCreatures', 'CannotBeAttacked',
  'AttacksEachTurn', 'Charger', 'Survivor', 'Stealth',
  'SummonRequiresSpellCast', 'CannotAttackOutnumbered',
]);

interface CardRow extends QueryResultRow {
  id: string;
  name: string | null;
  civilization: string | null;
  cardType: string;
  manaCost: number;
  power: number | null;
  race: string | null;
  keywords: string[];
  rulesData: unknown;
  count?: number;
}

interface MatchRecordRow extends QueryResultRow {
  code: string;
  hostUserId: string | null;
  hostName: string;
  hostDeckId: string | null;
  joinerUserId: string | null;
  joinerName: string;
  joinerDeckId: string | null;
  snapshotJson: unknown;
  snapshotRevision: string | number;
  winnerSide: string | null;
  finishedAtUtc: Date | null;
  isRanked: boolean;
  isBotMatch: boolean;
}

interface MatchSeat {
  connectionId: string;
  userId: string | null;
  name: string;
  deckId: string | null;
  deck: Card[] | null;
  isBot: boolean;
}

interface MatchRoom {
  code: string;
  host: MatchSeat;
  joiner: MatchSeat | null;
  game: DuelGame | null;
  roundId: string | null;
  roundNumber: number;
  revision: number;
  isRanked: boolean;
  isBotMatch: boolean;
  pendingBlock: PendingBlockState | null;
  rematchRequestedSides: Set<DuelSide>;
  processedActionKeys: Set<string>;
  processedActionResults: Map<string, MatchPrivateActionResult>;
  restoredFromDatabase: boolean;
  persistenceFaulted: boolean;
}

export interface MatchInfo {
  matchCode: string;
  yourSide: DuelSide;
  yourName: string;
  opponentName: string;
}

export interface MatchStateDelivery {
  connectionId: string;
  state: DuelGameState;
}

export interface MatchPrivateActionResult {
  kind: 'ShieldPeek';
  card: MatchCardState;
}

export interface MatchActionResponse {
  deliveries: MatchStateDelivery[];
  privateResult?: MatchPrivateActionResult;
}

export interface MatchActionInput {
  type: string;
  actionId?: string;
  [key: string]: unknown;
}

export interface MatchJoinResult {
  info: MatchInfo;
  deliveries: MatchStateDelivery[];
}

export interface MatchRematchResult {
  restarted: boolean;
  deliveries: MatchStateDelivery[];
}

@Injectable()
export class MatchService {
  private readonly rooms = new Map<string, MatchRoom>();
  private readonly connectionSeats = new Map<string, { code: string; side: DuelSide }>();
  private readonly liveConnections = new Set<string>();
  private readonly roomLocks = new Map<string, Promise<void>>();

  constructor(private readonly database: DatabaseService) {}

  markConnected(connectionId: string): void {
    this.liveConnections.add(connectionId);
  }

  disconnect(connectionId: string): void {
    const assignment = this.connectionSeats.get(connectionId);
    this.liveConnections.delete(connectionId);
    this.connectionSeats.delete(connectionId);
    if (assignment) {
      const room = this.rooms.get(assignment.code);
      if (room?.game?.isGameOver
        && !this.isSeatConnected(room.host)
        && (room.joiner === null || !this.isSeatConnected(room.joiner))) {
        this.rooms.delete(room.code);
      }
    }
  }

  async hostMatch(
    connectionId: string,
    userId: string | null,
    input: { yourName?: unknown; deckId?: unknown; vsAi?: unknown },
  ): Promise<MatchInfo> {
    return this.withRoomLock(`connection:${connectionId}`, () =>
      this.hostMatchLocked(connectionId, userId, input));
  }

  private async hostMatchLocked(
    connectionId: string,
    userId: string | null,
    input: { yourName?: unknown; deckId?: unknown; vsAi?: unknown },
  ): Promise<MatchInfo> {
    if (input.vsAi !== undefined && typeof input.vsAi !== 'boolean') {
      throw new BadRequestException('vsAi must be a boolean.');
    }
    if (this.connectionSeats.has(connectionId)) {
      throw new ConflictException('This connection already has a seat in a match.');
    }
    const name = this.parseName(input.yourName, 'Player 1');
    const deckId = this.parseDeckId(input.deckId);
    const deck = await this.loadDeck(userId, deckId);
    const vsAi = input.vsAi === true;

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = this.generateCode();
      const inserted = await this.database.query<{ code: string }>(
        `INSERT INTO match_records (code, host_user_id, host_name, host_deck_id, is_bot_match)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (code) DO NOTHING
         RETURNING code`,
        [code, userId, name, deckId, vsAi],
      );
      if (inserted.length === 0) {
        continue;
      }

      const room: MatchRoom = {
        code,
        host: { connectionId, userId, name, deckId, deck, isBot: false },
        joiner: null,
        game: null,
        roundId: null,
        roundNumber: 0,
        revision: 0,
        isRanked: false,
        isBotMatch: vsAi,
        pendingBlock: null,
        rematchRequestedSides: new Set(),
        processedActionKeys: new Set(),
        processedActionResults: new Map(),
        restoredFromDatabase: false,
        persistenceFaulted: false,
      };
      if (vsAi) {
        const aiDeck = await this.loadDeck(null, null);
        const bot: MatchSeat = {
          connectionId: `bot:${code}`,
          userId: null,
          name: 'AI (Standard)',
          deckId: null,
          deck: aiDeck,
          isBot: true,
        };
        const random = new SnapshotRandom();
        const game = new DuelGame(new Player(name, deck), new Player(bot.name, aiDeck), random);
        game.startGame();
        const roundId = randomUUID();
        const snapshot: MatchSnapshot = {
          version: matchSnapshotVersion,
          game: game.captureSnapshot(),
          roundId,
          roundNumber: 1,
          processedActionKeys: [],
          pendingBlock: null,
          rematchRequestedSides: [],
        };
        await this.createRound(room, bot, snapshot);
        room.joiner = bot;
        room.game = game;
        room.roundId = roundId;
        room.roundNumber = 1;
        room.revision = 1;
      }
      this.rooms.set(code, room);
      this.connectionSeats.set(connectionId, { code, side: 'Player1' });
      return this.matchInfo(room, 'Player1');
    }
    throw new ServiceUnavailableException('Could not allocate a unique match code.');
  }

  async joinMatch(
    connectionId: string,
    userId: string | null,
    input: { matchCode?: unknown; yourName?: unknown; deckId?: unknown },
  ): Promise<MatchJoinResult> {
    return this.withRoomLock(`connection:${connectionId}`, () =>
      this.joinMatchLocked(connectionId, userId, input));
  }

  private async joinMatchLocked(
    connectionId: string,
    userId: string | null,
    input: { matchCode?: unknown; yourName?: unknown; deckId?: unknown },
  ): Promise<MatchJoinResult> {
    if (this.connectionSeats.has(connectionId)) {
      throw new ConflictException('This connection already has a seat in a match.');
    }
    const code = this.parseCode(input.matchCode);
    return this.withRoomLock(code, async () => {
      let room = this.rooms.get(code);
      if (room === undefined) {
        const restored = await this.restoreRoom(code);
        if (restored === null) {
          throw new NotFoundException('No match found with that code.');
        }
        room = restored;
      }
      if (room.joiner !== null || room.game !== null) {
        throw new ConflictException('That match is already full.');
      }
      if (userId !== null && room.host.userId === userId) {
        throw new ConflictException('You cannot join your own match with the same account.');
      }

      const name = this.parseName(input.yourName, 'Player 2');
      const deckId = this.parseDeckId(input.deckId);
      const deck = await this.loadDeck(userId, deckId);
      const random = new SnapshotRandom();
      const hostDeck = room.host.deck ?? await this.loadDeck(room.host.userId, room.host.deckId);
      const player1 = new Player(room.host.name, hostDeck);
      const player2 = new Player(name, deck);
      const game = new DuelGame(player1, player2, random);
      game.startGame();
      const joiner: MatchSeat = { connectionId, userId, name, deckId, deck, isBot: false };
      const roundId = randomUUID();
      const snapshot: MatchSnapshot = {
        version: matchSnapshotVersion,
        game: game.captureSnapshot(),
        roundId,
        roundNumber: 1,
        processedActionKeys: [],
        pendingBlock: null,
        rematchRequestedSides: [],
      };

      await this.createRound(room, joiner, snapshot);
      room.joiner = joiner;
      room.game = game;
      room.roundId = roundId;
      room.roundNumber = 1;
      room.revision = 1;
      room.isRanked = room.host.userId !== null && joiner.userId !== null;
      this.rooms.set(code, room);
      this.connectionSeats.set(connectionId, { code, side: 'Player2' });
      return {
        info: this.matchInfo(room, 'Player2'),
        deliveries: this.stateDeliveries(room),
      };
    });
  }

  async rejoinMatch(
    connectionId: string,
    userId: string | null,
    input: { matchCode?: unknown; yourSide?: unknown },
  ): Promise<MatchJoinResult> {
    return this.withRoomLock(`connection:${connectionId}`, () =>
      this.rejoinMatchLocked(connectionId, userId, input));
  }

  private async rejoinMatchLocked(
    connectionId: string,
    userId: string | null,
    input: { matchCode?: unknown; yourSide?: unknown },
  ): Promise<MatchJoinResult> {
    const code = this.parseCode(input.matchCode);
    const side = this.parseSide(input.yourSide);
    const currentSeat = this.connectionSeats.get(connectionId);
    if (currentSeat && (currentSeat.code !== code || currentSeat.side !== side)) {
      throw new ConflictException('This connection already has a seat in another match.');
    }
    return this.withRoomLock(code, async () => {
      let room = this.rooms.get(code);
      if (room?.persistenceFaulted) {
        const previousRoom = room;
        const restored = await this.restoreRoom(code);
        if (restored === null) {
          throw new ServiceUnavailableException('The durable match state could not be reloaded.');
        }
        if (this.isSeatConnected(previousRoom.host)) {
          restored.host.connectionId = previousRoom.host.connectionId;
        }
        if (previousRoom.joiner !== null && restored.joiner !== null
          && this.isSeatConnected(previousRoom.joiner)) {
          restored.joiner.connectionId = previousRoom.joiner.connectionId;
        }
        room = restored;
      }
      if (room === undefined) {
        const restored = await this.restoreRoom(code);
        if (restored === null) {
          throw new NotFoundException('No recoverable active match was found with that code.');
        }
        room = restored;
      }
      const seat = this.seatFor(room, side);
      if (seat === null) {
        throw new ConflictException('You have no seat in that match.');
      }
      if (room.restoredFromDatabase && (seat.userId === null || seat.userId !== userId)) {
        throw new ForbiddenException('Only the authenticated owner of a seat can reclaim it after a server restart.');
      }
      if (seat.userId !== null && seat.userId !== userId) {
        throw new ForbiddenException('That seat belongs to another player.');
      }
      if (seat.connectionId && seat.connectionId !== connectionId
        && this.liveConnections.has(seat.connectionId)) {
        throw new ConflictException('Your seat is still occupied by an active connection.');
      }
      seat.connectionId = connectionId;
      this.connectionSeats.set(connectionId, { code, side });
      return {
        info: this.matchInfo(room, side),
        deliveries: this.stateDeliveries(room),
      };
    });
  }

  async requestRematch(connectionId: string): Promise<MatchRematchResult> {
    const assignment = this.connectionSeats.get(connectionId);
    if (!assignment) {
      throw new ForbiddenException('You are not in an active match.');
    }

    return this.withRoomLock(assignment.code, async () => {
      const room = this.rooms.get(assignment.code);
      if (!room?.game || room.joiner === null) {
        throw new ConflictException('The match has not started yet.');
      }
      if (room.persistenceFaulted) {
        throw new ServiceUnavailableException(
          'The match is paused until a player reconnects and reloads the durable state.',
        );
      }
      if (!room.game.isGameOver) {
        throw new ConflictException('The match has not ended yet.');
      }
      const seat = this.seatFor(room, assignment.side);
      if (seat === null || seat.connectionId !== connectionId) {
        throw new ForbiddenException('You are not in an active match.');
      }
      if (room.rematchRequestedSides.has(assignment.side)) {
        return { restarted: false, deliveries: [] };
      }

      const previous = this.createSnapshot(room);
      room.rematchRequestedSides.add(assignment.side);
      const otherSide: DuelSide = assignment.side === 'Player1' ? 'Player2' : 'Player1';
      if (!room.joiner?.isBot && !room.rematchRequestedSides.has(otherSide)) {
        try {
          await this.persistSnapshot(room);
        } catch (error) {
          this.restoreRoomState(room, previous);
          room.persistenceFaulted = true;
          throw new ServiceUnavailableException(
            'The rematch request could not be saved; reconnect to reload the durable state.',
            { cause: error },
          );
        }
        return { restarted: false, deliveries: [] };
      }

      let decks: [Card[], Card[]];
      try {
        decks = this.decksForRematch(room.game);
      } catch (error) {
        this.restoreRoomState(room, previous);
        throw new ServiceUnavailableException(
          'The original decks could not be restored for the rematch.',
          { cause: error },
        );
      }

      const game = new DuelGame(
        new Player(room.host.name, decks[0]),
        new Player(room.joiner.name, decks[1]),
        new SnapshotRandom(),
      );
      game.startGame();
      room.game = game;
      room.roundId = randomUUID();
      room.roundNumber += 1;
      room.pendingBlock = null;
      room.rematchRequestedSides.clear();
      room.processedActionKeys.clear();
      room.processedActionResults.clear();
      try {
        await this.persistNextRound(room);
      } catch (error) {
        this.restoreRoomState(room, previous);
        room.persistenceFaulted = true;
        throw new ServiceUnavailableException(
          'The rematch could not be saved; reconnect to reload the durable state.',
          { cause: error },
        );
      }
      return { restarted: true, deliveries: this.stateDeliveries(room) };
    });
  }

  private async driveBotAfterAction(room: MatchRoom): Promise<void> {
    if (!room.isBotMatch || room.joiner?.isBot !== true || room.game === null) {
      return;
    }
    const previous = this.createSnapshot(room);
    const game = room.game;
    for (let guard = 0; guard < 300; guard += 1) {
      if (game.isGameOver) {
        break;
      }
      if (game.shieldTriggerWindowActive) {
        if (game.shieldTriggerOwnerPlayer === game.player2) {
          game.declineShieldTriggers();
          continue;
        }
        break;
      }
      if (game.scryWindowActive) {
        if (game.scryOwnerPlayer !== game.player2) {
          break;
        }
        game.submitScryOrder(
          game.player2,
          game.scryCardsInWindow.map((_, index) => index),
        );
        continue;
      }
      if (room.pendingBlock !== null) {
        if (game.opponent !== game.player2) {
          break;
        }
        const attackerIndex = room.pendingBlock.attackerIndex;
        const blockers = game.readyBlockerIndices(attackerIndex);
        if (blockers.length === 0) {
          game.attackPlayer(attackerIndex);
        } else {
          const blockerIndex = blockers
            .sort((left, right) => game.player2.battleZone[right]
              .card.power - game.player2.battleZone[left].card.power)[0];
          game.attackPlayer(attackerIndex, blockerIndex);
        }
        room.pendingBlock = null;
        continue;
      }
      if (game.activePlayer !== game.player2) {
        break;
      }
      if (game.currentPhase === 'Untap') {
        game.startTurn();
        continue;
      }
      if (game.currentPhase === 'Draw') {
        game.draw();
        continue;
      }
      if (game.currentPhase === 'End') {
        game.endTurn();
        continue;
      }
      if (game.currentPhase !== 'Main') {
        break;
      }
      if (!game.hasChargedManaThisTurn) {
        const manaIndex = game.player2.hand.findIndex((instance) =>
          instance.card.cardType === 'Creature' || instance.card.cardType === 'Spell');
        if (manaIndex >= 0) {
          game.playManaToManaZone(manaIndex);
          continue;
        }
      }
      const summonIndex = game.player2.hand.findIndex((instance) =>
        game.canSummon(game.player2, instance.card));
      if (summonIndex >= 0) {
        try {
          game.summonCreature(summonIndex);
          continue;
        } catch {
          // Try another action when the selected creature cannot enter play.
        }
      }
      if (!game.hasCreatureAttackedThisTurn) {
        const attackerIndex = game.player2.battleZone.findIndex((instance) =>
          !instance.isTapped && !instance.isSummoningSick
          && !instance.card.hasKeyword('CannotAttackPlayers'));
        if (attackerIndex >= 0) {
          try {
            const blocks = game.readyBlockerIndices(attackerIndex);
            if (blocks.length > 0) {
              room.pendingBlock = { attackerIndex, blocksAvailable: blocks.length };
              break;
            }
            game.attackPlayer(attackerIndex);
            continue;
          } catch {
            // Continue to end the turn if no legal player attack remains.
          }
        }
      }
      try {
        game.endMainPhase();
      } catch {
        break;
      }
    }
    try {
      await this.persistSnapshot(room);
    } catch (error) {
      this.restoreRoomState(room, previous);
      room.persistenceFaulted = true;
      throw new ServiceUnavailableException(
        'The bot turn could not be saved; reconnect to reload the durable state.',
        { cause: error },
      );
    }
  }

  async performAction(
    connectionId: string,
    input: MatchActionInput,
  ): Promise<MatchStateDelivery[]> {
    return (await this.performActionWithResult(connectionId, input)).deliveries;
  }

  async performActionWithResult(
    connectionId: string,
    input: MatchActionInput,
  ): Promise<MatchActionResponse> {
    if (input === null || typeof input !== 'object' || typeof input.type !== 'string') {
      throw new BadRequestException('An action type is required.');
    }
    const assignment = this.connectionSeats.get(connectionId);
    if (!assignment) {
      throw new ForbiddenException('You are not in an active match.');
    }

    return this.withRoomLock(assignment.code, async () => {
      const room = this.rooms.get(assignment.code);
      if (!room?.game) {
        throw new ConflictException('The match has not started yet.');
      }
      if (room.persistenceFaulted) {
        throw new ServiceUnavailableException(
          'The match is paused until a player reconnects and reloads the durable state.',
        );
      }
      const actionKey = this.actionKey(assignment.side, input.actionId);
      if (actionKey !== null && room.processedActionKeys.has(actionKey)) {
        const privateResult = room.processedActionResults.get(actionKey);
        return {
          deliveries: this.stateDeliveries(room),
          ...(privateResult === undefined
            ? {}
            : { privateResult: this.copyPrivateActionResult(privateResult) }),
        };
      }
      const previous = this.createSnapshot(room);
      let privateResult: MatchPrivateActionResult | undefined;
      try {
        privateResult = this.applyAction(room, assignment.side, input);
        if (actionKey !== null) {
          room.processedActionKeys.add(actionKey);
          if (privateResult !== undefined) {
            room.processedActionResults.set(
              actionKey,
              this.copyPrivateActionResult(privateResult),
            );
          }
        }
      } catch (error) {
        this.restoreRoomState(room, previous);
        if (error instanceof RuleViolationError) {
          throw new BadRequestException(error.message);
        }
        if (error instanceof BadRequestException
          || error instanceof ForbiddenException
          || error instanceof ConflictException) {
          throw error;
        }
        throw new ServiceUnavailableException(
          'The match action could not be applied; the game state was restored.',
          { cause: error },
        );
      }
      try {
        await this.persistSnapshot(room);
      } catch (error) {
        this.restoreRoomState(room, previous);
        room.persistenceFaulted = true;
        if (error instanceof ConflictException) {
          throw error;
        }
        throw new ServiceUnavailableException(
          'The match action could not be saved; the game state was restored.',
          { cause: error },
        );
      }
      await this.driveBotAfterAction(room);
      return {
        deliveries: this.stateDeliveries(room),
        ...(privateResult === undefined ? {} : { privateResult }),
      };
    });
  }

  private applyAction(
    room: MatchRoom,
    side: DuelSide,
    input: MatchActionInput,
  ): MatchPrivateActionResult | undefined {
    const game = room.game!;
    const player = this.playerForSide(game, side);
    if (input.type === 'Surrender') {
      game.surrender(player);
      return;
    }
    if (input.type === 'BlockAttack') {
      this.requireBlockDecision(room, side);
      const blockerIndex = this.parseIndex(input.blockerIndex, 'blockerIndex');
      game.attackPlayer(room.pendingBlock!.attackerIndex, blockerIndex);
      room.pendingBlock = null;
      return;
    }
    if (input.type === 'PassBlock') {
      this.requireBlockDecision(room, side);
      game.attackPlayer(room.pendingBlock!.attackerIndex);
      room.pendingBlock = null;
      return;
    }
    if (room.pendingBlock !== null) {
      throw new ConflictException('Resolve the pending block decision before taking another action.');
    }
    if (
      input.type === 'PlayShieldTrigger'
      || input.type === 'PlayShieldTriggerTargeted'
      || input.type === 'DeclineShieldTriggers'
    ) {
      if (game.shieldTriggerOwnerPlayer !== player) {
        throw new ForbiddenException('Only the Shield Trigger owner may resolve this window.');
      }
      if (input.type === 'DeclineShieldTriggers') {
        game.declineShieldTriggers();
      } else if (input.type === 'PlayShieldTriggerTargeted') {
        const handIndex = this.parseIndex(input.handIndex, 'handIndex');
        game.playShieldTrigger(handIndex, this.parseRequiredTarget(game, input));
      } else {
        const handIndex = this.parseIndex(input.handIndex, 'handIndex');
        game.playShieldTrigger(handIndex, this.parseTarget(game, input));
      }
      return;
    }

    if (game.scryWindowActive
      && input.type !== 'SubmitScryOrder'
      && input.type !== 'Surrender') {
      throw new ConflictException('Submit the pending scry order before taking another action.');
    }

    this.requireActiveSide(game, side);
    switch (input.type) {
      case 'StartTurn':
        game.startTurn();
        return;
      case 'Draw':
        game.draw();
        return;
      case 'PlayMana':
        game.playManaToManaZone(this.parseIndex(input.handIndex, 'handIndex'));
        return;
      case 'ActivateTapAbility':
        game.activateTapAbility(this.parseIndex(input.creatureIndex, 'creatureIndex'));
        return;
      case 'ActivateTapAbilityTargeted':
        game.activateTapAbility(
          this.parseIndex(input.creatureIndex, 'creatureIndex'),
          [this.parseRequiredTarget(game, input)],
        );
        return;
      case 'ActivateTapAbilityRace':
        game.activateTapAbility(
          this.parseIndex(input.creatureIndex, 'creatureIndex'),
          [],
          this.parseRace(input.race),
        );
        return;
      case 'ActivateTapAbilityShield': {
        const shieldIndex = this.parseIndex(input.shieldIndex, 'shieldIndex');
        const shield = game.activateTapAbilityShield(
          this.parseIndex(input.creatureIndex, 'creatureIndex'),
          shieldIndex,
        );
        return {
          kind: 'ShieldPeek',
          card: this.cardStateFromCard(shield, `Shield:${shieldIndex}`),
        };
      }
      case 'ActivateTapAbilityScry':
        game.activateTapAbilityScry(this.parseIndex(input.creatureIndex, 'creatureIndex'));
        return;
      case 'SubmitScryOrder':
        game.submitScryOrder(player, this.parseScryOrder(input.orderedScryIds));
        return;
      case 'ActivateCrewAbility':
        game.activateCrewAbility(
          this.parseIndex(input.abilityIndex, 'abilityIndex'),
          this.parseIndex(input.payerIndex, 'payerIndex'),
        );
        return;
      case 'ActivateCrewAbilityTargeted':
        game.activateCrewAbility(
          this.parseIndex(input.abilityIndex, 'abilityIndex'),
          this.parseIndex(input.payerIndex, 'payerIndex'),
          [this.parseRequiredTarget(game, input)],
        );
        return;
      case 'ActivateCrewAbilityRace':
        game.activateCrewAbility(
          this.parseIndex(input.abilityIndex, 'abilityIndex'),
          this.parseIndex(input.payerIndex, 'payerIndex'),
          [],
          this.parseRace(input.race),
        );
        return;
      case 'SummonCreature':
        game.summonCreature(
          this.parseIndex(input.handIndex, 'handIndex'),
          this.parseTarget(game, input),
        );
        return;
      case 'SummonCreatureTargeted':
        game.summonCreature(
          this.parseIndex(input.handIndex, 'handIndex'),
          this.parseRequiredTarget(game, input),
        );
        return;
      case 'EvolveCreature':
      case 'EvolveCreatureTargeted':
        game.evolveCreature(
          this.parseIndex(input.handIndex, 'handIndex'),
          this.parseIndex(input.baseIndex, 'baseIndex'),
          this.parseTarget(game, input),
        );
        return;
      case 'CastSpell':
        game.castSpell(
          this.parseIndex(input.handIndex, 'handIndex'),
          this.parseTargets(game, input),
        );
        return;
      case 'CastSpellTargeted':
        game.castSpell(
          this.parseIndex(input.handIndex, 'handIndex'),
          [this.parseRequiredTarget(game, input)],
        );
        return;
      case 'AttackPlayer': {
        const attackerIndex = this.parseIndex(input.attackerIndex, 'attackerIndex');
        game.validatePlayerAttack(attackerIndex);
        const blocks = game.readyBlockerIndices(attackerIndex);
        if (blocks.length > 0) {
          room.pendingBlock = {
            attackerIndex,
            blocksAvailable: blocks.length,
          };
        } else {
          game.attackPlayer(attackerIndex);
        }
        return;
      }
      case 'AttackCreature':
        game.attackCreature(
          this.parseIndex(input.attackerIndex, 'attackerIndex'),
          this.parseIndex(input.targetIndex, 'targetIndex'),
        );
        return;
      case 'AttackDecisionAcceptLookAtShields':
        game.acceptAttackLookAtShields(this.parseIndices(input.shieldIndices, 'shieldIndices'));
        return;
      case 'AttackDecisionAcceptSearchToHand':
        game.acceptAttackSearchToHand();
        return;
      case 'AttackDecisionAcceptDestroy':
        game.acceptAttackDestroy(
          this.parseTargetPlayer(game, input),
          this.parseIndex(input.targetIndex, 'targetIndex'),
        );
        return;
      case 'AttackDecisionAccept':
        if (game.pendingAttackDecision === 'LookAtShields') {
          game.acceptAttackLookAtShields(this.parseIndices(input.shieldIndices, 'shieldIndices'));
        } else if (game.pendingAttackDecision === 'SearchToHand') {
          game.acceptAttackSearchToHand();
        } else {
          throw new RuleViolationError('There is no pending attack-decision choice.');
        }
        return;
      case 'AttackDecisionAcceptTargeted':
        game.acceptAttackDestroy(
          this.parseTargetPlayer(game, input),
          this.parseIndex(input.targetIndex, 'targetIndex'),
        );
        return;
      case 'AttackDecisionDecline':
        game.declineAttackDecision();
        return;
      case 'EndMainPhase':
        game.endMainPhase();
        return;
      case 'EndTurn':
        game.endTurn();
        return;
      default:
        throw new BadRequestException(`Unsupported match action '${input.type}'.`);
    }
  }

  private async createRound(
    room: MatchRoom,
    joiner: MatchSeat,
    snapshot: MatchSnapshot,
  ): Promise<void> {
    const roundId = snapshot.roundId;
    const isRanked = room.host.userId !== null && joiner.userId !== null;
    await this.database.transaction(async (client) => {
      const claimed = await client.query(
        `UPDATE match_records
         SET joiner_user_id = $1, joiner_name = $2, joiner_deck_id = $3,
             is_ranked = $4, snapshot_json = $5::jsonb, snapshot_revision = 1
         WHERE code = $6 AND joiner_name = '' AND finished_at_utc IS NULL
         RETURNING code`,
        [
          joiner.userId, joiner.name, joiner.deckId, isRanked,
          JSON.stringify(snapshot), room.code,
        ],
      );
      if (claimed.rowCount !== 1) {
        throw new ConflictException('That match is already full.');
      }
      await client.query(
        `INSERT INTO match_rounds
         (id, match_code, round_number, host_user_id, host_deck_id,
          joiner_user_id, joiner_deck_id, is_ranked)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7)`,
        [
          roundId, room.code, room.host.userId, room.host.deckId,
          joiner.userId, joiner.deckId, isRanked,
        ],
      );
    });
  }

  private async persistSnapshot(room: MatchRoom): Promise<void> {
    const previousRevision = room.revision;
    const snapshot = this.createSnapshot(room);
    const nextRevision = previousRevision + 1;
    snapshot.roundNumber = room.roundNumber;
    await this.database.transaction(async (client) => {
      const winnerSide: DuelSide | null = room.game!.winningPlayer === null
        ? null
        : room.game!.winningPlayer === room.game!.player1 ? 'Player1' : 'Player2';
      const result = await client.query(
        `UPDATE match_records
         SET snapshot_json = $1::jsonb, snapshot_revision = $2,
             finished_at_utc = CASE WHEN $3::text IS NULL THEN finished_at_utc ELSE now() END,
             winner_side = COALESCE($3, winner_side)
         WHERE code = $4 AND snapshot_revision = $5
         RETURNING code`,
        [JSON.stringify(snapshot), nextRevision, winnerSide, room.code, previousRevision],
      );
      if (result.rowCount !== 1) {
        throw new ConflictException('The durable match state changed; reload before retrying.');
      }
      if (winnerSide !== null) {
        const round = await client.query(
          `UPDATE match_rounds
           SET finished_at_utc = now(), winner_side = $1
           WHERE id = $2 AND finished_at_utc IS NULL
           RETURNING id`,
          [winnerSide, room.roundId],
        );
        if (round.rowCount === 1) {
          await this.recordRoundResults(client, room, winnerSide);
        } else {
          const existingRound = await client.query(
            'SELECT id FROM match_rounds WHERE id = $1',
            [room.roundId],
          );
          if (existingRound.rowCount !== 1) {
            throw new Error('The active match round is missing.');
          }
        }
      }
    });
    room.revision = nextRevision;
  }

  private async persistNextRound(room: MatchRoom): Promise<void> {
    if (room.roundId === null || room.game === null || room.joiner === null) {
      throw new ConflictException('The match has not started yet.');
    }
    const joiner = room.joiner;
    const previousRevision = room.revision;
    const nextRevision = previousRevision + 1;
    const snapshot = this.createSnapshot(room);
    await this.database.transaction(async (client) => {
      await client.query(
        `INSERT INTO match_rounds
         (id, match_code, round_number, host_user_id, host_deck_id,
          joiner_user_id, joiner_deck_id, is_ranked)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          room.roundId, room.code, room.roundNumber, room.host.userId,
          room.host.deckId, joiner.userId, joiner.deckId, room.isRanked,
        ],
      );
      const result = await client.query(
        `UPDATE match_records
         SET snapshot_json = $1::jsonb, snapshot_revision = $2,
             finished_at_utc = NULL, winner_side = NULL
         WHERE code = $3 AND snapshot_revision = $4
         RETURNING code`,
        [JSON.stringify(snapshot), nextRevision, room.code, previousRevision],
      );
      if (result.rowCount !== 1) {
        throw new ConflictException('The durable match state changed; reload before retrying.');
      }
    });
    room.revision = nextRevision;
  }

  private async recordRoundResults(
    client: PoolClient,
    room: MatchRoom,
    winnerSide: DuelSide,
  ): Promise<void> {
    const playedAt = new Date();
    const owners = new Map<DuelSide, string>();
    for (const [side, seat] of [
      ['Player1', room.host],
      ['Player2', room.joiner],
    ] as const) {
      if (seat === null || seat.userId === null || seat.deckId === null) {
        continue;
      }
      const deckOwner = await client.query<{ userId: string }>(
        'SELECT user_id AS "userId" FROM decks WHERE id = $1',
        [seat.deckId],
      );
      if (deckOwner.rows[0]?.userId !== seat.userId) {
        continue;
      }
      owners.set(side, seat.userId);
      await this.insertDuelResult(client, seat, room, side, winnerSide, playedAt);
    }

    const player1Id = owners.get('Player1');
    const player2Id = owners.get('Player2');
    if (!room.isRanked || player1Id === undefined || player2Id === undefined
      || player1Id === player2Id) {
      return;
    }
    await this.updateRankings(client, player1Id, player2Id, winnerSide, playedAt);
  }

  private async updateRankings(
    client: PoolClient,
    player1Id: string,
    player2Id: string,
    winnerSide: DuelSide,
    playedAt: Date,
  ): Promise<void> {
    for (const userId of [player1Id, player2Id]) {
      await client.query(
        `INSERT INTO player_profiles (user_id, nickname)
         VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`,
        [userId, `Player-${userId.replaceAll('-', '')}`],
      );
    }
    const profiles = await client.query<{ userId: string; rating: number }>(
      `SELECT user_id AS "userId", rating FROM player_profiles
       WHERE user_id = $1 OR user_id = $2 FOR UPDATE`,
      [player1Id, player2Id],
    );
    const ratings = new Map(profiles.rows.map((profile) => [profile.userId, Number(profile.rating)]));
    const player1Rating = ratings.get(player1Id);
    const player2Rating = ratings.get(player2Id);
    if (player1Rating === undefined || player2Rating === undefined) {
      throw new Error('A ranked player profile could not be loaded.');
    }
    const player1Won = winnerSide === 'Player1';
    const { winner, loser } = player1Won
      ? applyEloRating(player1Rating, player2Rating)
      : applyEloRating(player2Rating, player1Rating);
    const player1NewRating = player1Won ? winner : loser;
    const player2NewRating = player1Won ? loser : winner;
    const winnerId = player1Won ? player1Id : player2Id;
    const updated = await client.query(
      `UPDATE player_profiles
       SET rating = CASE WHEN user_id = $1 THEN $3::integer ELSE $4::integer END,
           online_wins = online_wins + CASE WHEN user_id = $5 THEN 1 ELSE 0 END,
           online_losses = online_losses + CASE WHEN user_id = $5 THEN 0 ELSE 1 END,
           updated_at_utc = $6
       WHERE user_id = $1 OR user_id = $2`,
      [player1Id, player2Id, player1NewRating, player2NewRating, winnerId, playedAt],
    );
    if (updated.rowCount !== 2) {
      throw new Error('Both ranked player profiles must be updated together.');
    }
  }

  private async insertDuelResult(
    client: PoolClient,
    seat: MatchSeat,
    room: MatchRoom,
    side: DuelSide,
    winnerSide: DuelSide,
    playedAt: Date,
  ): Promise<void> {
    if (seat.userId === null || seat.deckId === null) {
      return;
    }
    await client.query(
      `INSERT INTO duel_results
       (user_id, match_code, match_round_id, won, deck_id, played_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (match_round_id, user_id) DO NOTHING`,
      [seat.userId, room.code, room.roundId, side === winnerSide, seat.deckId, playedAt],
    );
  }

  private createSnapshot(room: MatchRoom): MatchSnapshot {
    if (room.game === null || room.roundId === null) {
      throw new ConflictException('The match has not started yet.');
    }
    return {
      version: matchSnapshotVersion,
      game: room.game.captureSnapshot(),
      roundId: room.roundId,
      roundNumber: room.roundNumber,
      processedActionKeys: [...room.processedActionKeys],
      processedActionResults: [...room.processedActionResults]
        .map(([key, result]) => [key, this.copyPrivateActionResult(result)] as [string, MatchPrivateActionResult]),
      pendingBlock: room.pendingBlock === null ? null : { ...room.pendingBlock },
      rematchRequestedSides: [...room.rematchRequestedSides],
    };
  }

  private restoreRoomState(room: MatchRoom, snapshot: MatchSnapshot): void {
    room.game = DuelGame.restoreSnapshot(snapshot.game);
    room.roundId = snapshot.roundId;
    room.roundNumber = snapshot.roundNumber;
    room.pendingBlock = snapshot.pendingBlock;
    room.rematchRequestedSides = new Set(snapshot.rematchRequestedSides);
    room.processedActionKeys = new Set(snapshot.processedActionKeys);
    room.processedActionResults = new Map(
      (snapshot.processedActionResults ?? [])
        .map(([key, result]) => [key, this.copyPrivateActionResult(result)]),
    );
  }

  private decksForRematch(game: DuelGame): [Card[], Card[]] {
    const snapshot = game.captureSnapshot();
    const cardByKey = new Map(snapshot.cards.map((card) => [card.key, card]));
    const getDeck = (playerIndex: number): Card[] => {
      const player = snapshot.players[playerIndex];
      if (player === undefined) {
        throw new Error('The saved match has an invalid player index.');
      }
      const keys = [
        ...player.deckCardKeys,
        ...player.shieldCardKeys,
        ...snapshot.instances
          .filter((instance) => instance.ownerIndex === playerIndex)
          .map((instance) => instance.cardKey),
      ];
      if (keys.length !== 40) {
        throw new Error(`The saved player deck contains ${keys.length} cards instead of 40.`);
      }
      return keys.map((key) => {
        const definition = cardByKey.get(key);
        if (definition === undefined) {
          throw new Error(`The saved match is missing card definition '${key}'.`);
        }
        const { key: _key, ...data } = definition;
        return new Card(data);
      });
    };
    return [getDeck(0), getDeck(1)];
  }

  private async restoreRoom(code: string): Promise<MatchRoom | null> {
    const rows = await this.database.query<MatchRecordRow>(
      `SELECT code, host_user_id AS "hostUserId", host_name AS "hostName",
              host_deck_id AS "hostDeckId", joiner_user_id AS "joinerUserId",
              joiner_name AS "joinerName", joiner_deck_id AS "joinerDeckId",
              snapshot_json AS "snapshotJson", snapshot_revision AS "snapshotRevision",
              winner_side AS "winnerSide", finished_at_utc AS "finishedAtUtc",
              is_ranked AS "isRanked", is_bot_match AS "isBotMatch"
       FROM match_records WHERE code = $1`,
      [code],
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    const snapshot = this.parseMatchSnapshot(row.snapshotJson);
    const revision = Number(row.snapshotRevision);
    if (!Number.isSafeInteger(revision) || revision < 0
      || (snapshot === null && revision !== 0)
      || (snapshot !== null && revision < 1)
      || (snapshot !== null && row.joinerName.length === 0)
      || (snapshot === null && row.joinerName.length > 0)) {
      throw new ServiceUnavailableException('The stored match state is inconsistent.');
    }
    let game: DuelGame | null = null;
    try {
      game = snapshot === null ? null : DuelGame.restoreSnapshot(snapshot.game);
    } catch (error) {
      throw new ServiceUnavailableException('The stored match snapshot cannot be restored.', { cause: error });
    }
    const room: MatchRoom = {
      code: row.code,
      host: {
        connectionId: '',
        userId: row.hostUserId,
        name: row.hostName,
        deckId: row.hostDeckId,
        deck: null,
        isBot: false,
      },
      joiner: row.joinerName
        ? {
          connectionId: '',
          userId: row.joinerUserId,
          name: row.joinerName,
          deckId: row.joinerDeckId,
          deck: null,
          isBot: row.isBotMatch,
        }
        : null,
      game,
      roundId: snapshot?.roundId ?? null,
      roundNumber: snapshot?.roundNumber ?? 0,
      revision,
      isRanked: row.isRanked,
      isBotMatch: row.isBotMatch,
      pendingBlock: snapshot?.pendingBlock ?? null,
      rematchRequestedSides: new Set(snapshot?.rematchRequestedSides ?? []),
      processedActionKeys: new Set(snapshot?.processedActionKeys ?? []),
      processedActionResults: new Map(
        (snapshot?.processedActionResults ?? [])
          .map(([key, result]) => [key, this.copyPrivateActionResult(result)]),
      ),
      restoredFromDatabase: true,
      persistenceFaulted: false,
    };
    this.rooms.set(code, room);
    return room;
  }

  private parseMatchSnapshot(value: unknown): MatchSnapshot | null {
    if (value === null || value === undefined) {
      return null;
    }
    let parsed: unknown = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value) as unknown;
      } catch (error) {
        throw new ServiceUnavailableException('The stored match snapshot is invalid.', { cause: error });
      }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ServiceUnavailableException('The stored match snapshot is invalid.');
    }
    const snapshot = parsed as Partial<MatchSnapshot>;
    const isLegacyVersion = snapshot.version === 1;
    const rematchRequestedSides = isLegacyVersion ? [] : snapshot.rematchRequestedSides;
    const processedActionResults = snapshot.processedActionResults ?? [];
    if ((!isLegacyVersion && snapshot.version !== matchSnapshotVersion)
      || typeof snapshot.roundId !== 'string'
      || !uuidPattern.test(snapshot.roundId)
      || !Number.isInteger(snapshot.roundNumber)
      || (snapshot.roundNumber ?? 0) < 1
      || !Array.isArray(snapshot.processedActionKeys)
      || snapshot.processedActionKeys.length > 4096
      || !snapshot.processedActionKeys.every((key) =>
        typeof key === 'string' && key.length > 8 && key.length <= 72
        && (key.startsWith('Player1:') || key.startsWith('Player2:')))
      || !Array.isArray(processedActionResults)
      || processedActionResults.length > 4096
      || new Set(processedActionResults.map((entry) => Array.isArray(entry) ? entry[0] : null)).size
        !== processedActionResults.length
      || !processedActionResults.every((entry) =>
        Array.isArray(entry)
        && typeof entry[0] === 'string'
        && snapshot.processedActionKeys?.includes(entry[0]) === true
        && this.isPrivateActionResult(entry[1]))
      || !Array.isArray(rematchRequestedSides)
      || rematchRequestedSides.length > 2
      || new Set(rematchRequestedSides).size !== rematchRequestedSides.length
      || !rematchRequestedSides.every((side) => side === 'Player1' || side === 'Player2')
      || (snapshot.pendingBlock !== null
        && (typeof snapshot.pendingBlock !== 'object'
          || !Number.isInteger(snapshot.pendingBlock.attackerIndex)
          || snapshot.pendingBlock.attackerIndex < 0
          || !Number.isInteger(snapshot.pendingBlock.blocksAvailable)
          || snapshot.pendingBlock.blocksAvailable < 1))
      || !Object.hasOwn(snapshot, 'pendingBlock')
      || typeof snapshot.game !== 'object'
      || snapshot.game === null) {
      throw new ServiceUnavailableException('The stored match snapshot has an unsupported or invalid format.');
    }
    return {
      ...snapshot,
      version: matchSnapshotVersion,
      rematchRequestedSides,
      processedActionResults,
    } as MatchSnapshot;
  }

  private isPrivateActionResult(value: unknown): value is MatchPrivateActionResult {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return false;
    }
    const result = value as Partial<MatchPrivateActionResult>;
    const card = result.card;
    return result.kind === 'ShieldPeek'
      && typeof card === 'object'
      && card !== null
      && !Array.isArray(card)
      && typeof card.instanceId === 'string'
      && /^Shield:(0|[1-9]\d*)$/.test(card.instanceId)
      && typeof card.cardId === 'string'
      && typeof card.name === 'string'
      && typeof card.civilization === 'string'
      && typeof card.cardType === 'string'
      && Number.isInteger(card.manaCost)
      && Number.isInteger(card.power)
      && typeof card.race === 'string'
      && Array.isArray(card.keywords)
      && card.keywords.every((keyword) => typeof keyword === 'string')
      && typeof card.isTapped === 'boolean'
      && typeof card.isSummoningSick === 'boolean'
      && card.countOnly === false;
  }

  private stateDeliveries(room: MatchRoom): MatchStateDelivery[] {
    if (room.game === null) {
      return [];
    }
    const deliveries: MatchStateDelivery[] = [];
    for (const [side, seat] of [
      ['Player1', room.host],
      ['Player2', room.joiner],
    ] as const) {
      if (seat !== null && seat.connectionId && this.liveConnections.has(seat.connectionId)) {
        deliveries.push({
          connectionId: seat.connectionId,
          state: createDuelGameState(room.game, room.code, side, room.pendingBlock),
        });
      }
    }
    return deliveries;
  }

  private matchInfo(room: MatchRoom, side: DuelSide): MatchInfo {
    const opponent = side === 'Player1' ? room.joiner : room.host;
    const seat = side === 'Player1' ? room.host : room.joiner;
    if (seat === null) {
      throw new ConflictException('You have no seat in that match.');
    }
    return {
      matchCode: room.code,
      yourSide: side,
      yourName: seat.name,
      opponentName: opponent?.name ?? '',
    };
  }

  private seatFor(room: MatchRoom, side: DuelSide): MatchSeat | null {
    return side === 'Player1' ? room.host : room.joiner;
  }

  private isSeatConnected(seat: MatchSeat): boolean {
    return seat.connectionId !== '' && this.liveConnections.has(seat.connectionId);
  }

  private playerForSide(game: DuelGame, side: DuelSide): Player {
    return side === 'Player1' ? game.player1 : game.player2;
  }

  private requireActiveSide(game: DuelGame, side: DuelSide): void {
    if (game.activePlayer !== this.playerForSide(game, side)) {
      throw new ForbiddenException('It is not your turn.');
    }
  }

  private requireBlockDecision(room: MatchRoom, side: DuelSide): void {
    if (room.pendingBlock === null || room.game === null) {
      throw new ConflictException('There is no attack awaiting a blocking decision.');
    }
    const defender = room.game.opponent;
    if (this.playerForSide(room.game, side) !== defender) {
      throw new ForbiddenException('Only the defender may answer the block decision.');
    }
  }

  private parseTarget(
    game: DuelGame,
    input: Record<string, unknown>,
  ): { owner: Player; index: number } | undefined {
    if (input.targetSide === undefined && input.targetIndex === undefined) {
      return undefined;
    }
    return {
      owner: this.parseTargetPlayer(game, input),
      index: this.parseIndex(input.targetIndex, 'targetIndex'),
    };
  }

  private parseRequiredTarget(
    game: DuelGame,
    input: Record<string, unknown>,
  ): { owner: Player; index: number } {
    const target = this.parseTarget(game, input);
    if (target === undefined) {
      throw new BadRequestException('targetSide and targetIndex are required for this action.');
    }
    return target;
  }

  private parseTargets(
    game: DuelGame,
    input: Record<string, unknown>,
  ): { owner: Player; index: number }[] {
    if (input.targets === undefined) {
      const target = this.parseTarget(game, input);
      return target === undefined ? [] : [target];
    }
    if (!Array.isArray(input.targets)) {
      throw new BadRequestException('targets must be an array.');
    }
    return input.targets.map((value) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new BadRequestException('Each target must include a side and index.');
      }
      const target = this.parseTarget(game, value as Record<string, unknown>);
      if (target === undefined) {
        throw new BadRequestException('Each target must include a side and index.');
      }
      return target;
    });
  }

  private parseTargetPlayer(game: DuelGame, input: Record<string, unknown>): Player {
    if (input.targetSide === 'Player1') {
      return game.player1;
    }
    if (input.targetSide === 'Player2') {
      return game.player2;
    }
    throw new BadRequestException('targetSide must be Player1 or Player2.');
  }

  private parseIndex(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new BadRequestException(`${field} must be a non-negative integer.`);
    }
    return value;
  }

  private parseIndices(value: unknown, field: string): number[] {
    if (!Array.isArray(value)) {
      throw new BadRequestException(`${field} must be an array.`);
    }
    return value.map((item) => this.parseIndex(item, field));
  }

  private actionKey(side: DuelSide, actionId: unknown): string | null {
    if (actionId === undefined || actionId === null || actionId === '') {
      return null;
    }
    if (typeof actionId !== 'string' || actionId.length > 64 || actionId.trim() === '') {
      throw new BadRequestException('actionId must be a non-empty string of at most 64 characters.');
    }
    return `${side}:${actionId}`;
  }

  private parseName(value: unknown, fallback: string): string {
    if (value === undefined || value === null || value === '') {
      return fallback;
    }
    if (typeof value !== 'string') {
      throw new BadRequestException('Player name must be a string.');
    }
    const name = value.trim();
    if (name.length === 0 || name.length > 64) {
      throw new BadRequestException('Player name must contain 1 to 64 characters.');
    }
    return name;
  }

  private parseDeckId(value: unknown): string | null {
    if (value === undefined || value === null || value === '') {
      return null;
    }
    if (typeof value !== 'string' || !uuidPattern.test(value)) {
      throw new BadRequestException('deckId must be a valid UUID.');
    }
    return value;
  }

  private parseCode(value: unknown): string {
    if (typeof value !== 'string') {
      throw new BadRequestException('matchCode is required.');
    }
    const code = value.trim().toUpperCase();
    if (!new RegExp(`^[${codeAlphabet}]{${codeLength}}$`).test(code)) {
      throw new BadRequestException('matchCode is invalid.');
    }
    return code;
  }

  private parseSide(value: unknown): DuelSide {
    if (value === 'Player1' || value === 'Player2') {
      return value;
    }
    throw new BadRequestException('yourSide must be Player1 or Player2.');
  }

  private parseRace(value: unknown): string {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 80) {
      throw new BadRequestException('race must be a non-empty string of at most 80 characters.');
    }
    return value.trim();
  }

  private cardStateFromCard(card: Card, instanceId: string): MatchCardState {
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
      isTapped: false,
      isSummoningSick: false,
      countOnly: false,
    };
  }

  private copyPrivateActionResult(result: MatchPrivateActionResult): MatchPrivateActionResult {
    return {
      kind: 'ShieldPeek',
      card: { ...result.card, keywords: [...result.card.keywords] },
    };
  }

  private parseScryOrder(value: unknown): number[] {
    if (!Array.isArray(value) || value.length > 40) {
      throw new BadRequestException('orderedScryIds must be an array of at most 40 scry tokens.');
    }
    return value.map((token) => {
      if (typeof token !== 'string' || token.length > 16) {
        throw new BadRequestException('Each scry token must identify a card in the pending window.');
      }
      const match = /^Scry:(0|[1-9]\d*)$/.exec(token);
      if (match === null) {
        throw new BadRequestException('Each scry token must identify a card in the pending window.');
      }
      const index = Number(match[1]);
      if (!Number.isSafeInteger(index)) {
        throw new BadRequestException('Each scry token must identify a card in the pending window.');
      }
      return index;
    });
  }

  private generateCode(): string {
    return Array.from({ length: codeLength }, () =>
      codeAlphabet[randomInt(codeAlphabet.length)]).join('');
  }

  private async loadDeck(userId: string | null, deckId: string | null): Promise<Card[]> {
    if (deckId !== null) {
      if (userId === null) {
        throw new ForbiddenException('You must sign in to use a saved deck.');
      }
      const rows = await this.database.query<CardRow>(
        `SELECT c.id, c.name, c.civilization, c.card_type AS "cardType",
                c.mana_cost AS "manaCost", c.power, c.race, c.keywords,
                c.rules_data AS "rulesData", dc.count
         FROM decks d
         JOIN (
           SELECT deck_id, card_id, SUM(count)::integer AS count
           FROM deck_cards
           GROUP BY deck_id, card_id
         ) dc ON dc.deck_id = d.id
         JOIN cards c ON c.id = dc.card_id
         WHERE d.id = $1 AND d.user_id = $2
         ORDER BY c.id`,
        [deckId, userId],
      );
      const count = rows.reduce((total, row) => total + Number(row.count), 0);
      if (rows.length === 0 || count !== 40
        || rows.some((row) => !Number.isInteger(Number(row.count))
          || Number(row.count) < 1 || Number(row.count) > 4)) {
        throw new BadRequestException('The saved deck must belong to you and contain exactly 40 cards with at most 4 copies.');
      }
      return rows.flatMap((row) => Array.from(
        { length: Number(row.count) },
        () => this.createCard(row),
      ));
    }

    const rows = await this.database.query<CardRow>(
      `SELECT id, name, civilization, card_type AS "cardType",
              mana_cost AS "manaCost", power, race, keywords,
              rules_data AS "rulesData"
       FROM cards
       WHERE COALESCE(rules_data->'effects', '[]'::jsonb) = '[]'::jsonb
         AND COALESCE(rules_data->'tapAbilities', '[]'::jsonb) = '[]'::jsonb
         AND keywords <@ $1::text[]
         AND civilization = ANY($2::text[])
         AND card_type = ANY($3::text[])
       ORDER BY id`,
      [Array.from(keywords), Array.from(civilizations), ['Creature', 'Spell']],
    );
    if (rows.length < 10) {
      throw new ServiceUnavailableException('The card catalog has too few basic cards to build a match deck.');
    }
    const random = new SnapshotRandom();
    const pool = rows.flatMap((row) => Array.from({ length: 4 }, () => this.createCard(row)));
    const deck: Card[] = [];
    while (deck.length < 40 && pool.length > 0) {
      deck.push(pool.splice(Math.floor(random.next() * pool.length), 1)[0]);
    }
    if (deck.length !== 40) {
      throw new ServiceUnavailableException('Could not build a 40-card match deck from the catalog.');
    }
    return deck;
  }

  private createCard(row: CardRow): Card {
    if (typeof row.id !== 'string' || typeof row.name !== 'string'
      || typeof row.civilization !== 'string' || !civilizations.has(row.civilization as Civilization)
      || !cardTypes.has(row.cardType as CardType)
      || !Number.isInteger(row.manaCost) || row.manaCost < 0
      || !Array.isArray(row.keywords)
      || !row.keywords.every((keyword): keyword is Keyword => keywords.has(keyword as Keyword))) {
      throw new ServiceUnavailableException(`Card catalog row '${row.id}' is invalid.`);
    }
    let rules;
    try {
      rules = parseCardRulesData(row.rulesData, 0);
    } catch (error) {
      throw new ServiceUnavailableException(`Card catalog rules for '${row.id}' are invalid.`, { cause: error });
    }
    const data: CardData = {
      id: row.id,
      name: row.name,
      civilization: row.civilization as Civilization,
      cardType: row.cardType as CardType,
      manaCost: row.manaCost,
      power: row.power ?? 0,
      race: row.race ?? '',
      keywords: row.keywords,
      effects: rules.effects,
      evolutionOf: rules.evolutionOf,
      tapAbilities: rules.tapAbilities,
      crewCivilization: rules.crewCivilization,
    };
    return new Card(data);
  }

  private async withRoomLock<T>(code: string, work: () => Promise<T>): Promise<T> {
    const previous = this.roomLocks.get(code) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.roomLocks.set(code, current);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.roomLocks.get(code) === current) {
        this.roomLocks.delete(code);
      }
    }
  }
}
