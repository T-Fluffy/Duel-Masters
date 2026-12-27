import {
  Card,
  CardInstance,
  GamePhase,
  Player,
} from './model';
import { RuleViolationError } from './rule-violation';
import { SnapshotRandom } from './snapshot-random';
import { gameSnapshotVersion } from './snapshot';
import type { AttackDecisionKind } from './model';
import type {
  DuelGameSnapshot,
  SnapshotAttackDecision,
  SnapshotInstance,
  SnapshotPlayer,
} from './snapshot';

const supportedEffectIds = new Set([
  'CostDecrease_Cast_All',
  'CostDecrease_Summon_All',
  'CostDecrease_Summon_ByRace',
  'CostIncrease_Cast_ByCiv',
  'CostIncrease_Summon_ByCiv',
  'OnDestroyed_Draw',
  'OnDestroyed_DiscardHand',
  'OnDestroyed_DestroyAllPowerAtMost',
  'OnDestroyed_DestroyMana',
  'OnDestroyed_OpponentDiscardRandom',
  'OnDestroyed_ReturnFromGraveyard',
  'OnDestroyed_ShieldToGrave',
  'OnDestroyed_ShieldToHand',
  'OnDestroyed_ToHand',
  'OnDestroyed_ToMana',
  'AttackTrigger_ChargeMana',
  'AttackTrigger_DiscardOpponentRandom',
  'AttackTrigger_Draw',
  'AttackTrigger_MayDestroyPowerAtMost',
  'AttackTrigger_MayLookAtShields',
  'AttackTrigger_MaySearchToHand',
  'AttackTrigger_OpponentDiscardsHand',
  'AttackTrigger_ReturnFromGraveyard',
  'AttackTrigger_TapCreature',
  'AttackTrigger_UntapAllOwnExceptSelf',
  'AttackTrigger_UnblockedMayDestroy',
  'BlockedTrigger_BreakOneShield',
  'Breaker_PerOtherRace',
  'OnPlay_ChargeMana',
  'OnPlay_DiscardOpponentRandom',
  'OnPlay_Draw',
  'OnPlay_DestroyAny',
  'OnPlay_DestroyOwnCreature',
  'OnPlay_DestroyPowerAtMost',
  'OnPlay_FromGraveyardToMana',
  'OnPlay_LookAtHand',
  'OnPlay_LookAtShields',
  'OnPlay_ManaToGrave',
  'OnPlay_OpponentSacrifice',
  'OnPlay_ReturnFromGraveyard',
  'OnPlay_ReturnFromMana',
  'OnPlay_ReturnToHand',
  'OnPlay_SearchDeck',
  'OnPlay_TapCreature',
  'OnPlay_UntapAllOwnCreatures',
  'OnPlay_UntapOwnCreature',
  'PowerAttacker_AttackBoost',
  'Spell_ChargeMana',
  'Spell_BoostPower',
  'Spell_DestroyAllCreatures',
  'Spell_DestroyAny',
  'Spell_DestroyPowerAtMost',
  'Spell_Draw',
  'Spell_DiscardRandom',
  'Spell_OpponentSacrifice',
  'Spell_ReturnUpToToHand',
  'Spell_ReturnToHand',
  'Spell_ReturnFromGraveyard',
  'Spell_SearchToHand',
  'Spell_SearchToMana',
  'Spell_TapCreature',
  'Spell_UntapOwnCreature',
  'StaticPower_AuraRace',
  'StaticPower_AlwaysPerOtherCreature',
  'StaticPower_AlwaysWhileHaveRace',
  'StaticPower_AlwaysBoost',
  'StaticPower_AttackPerGraveyardCiv',
  'StaticPower_AttackPerOtherCreature',
  'StaticPower_AttackWhileHaveRace',
  'StaticTurbo_SpeedAttackerAll',
]);

export interface CreatureTarget {
  owner: Player;
  index: number;
}

type AttackContinuation =
  | { kind: 'PlayerAttack'; attacker: CardInstance; blocker?: CardInstance }
  | { kind: 'CreatureAttack'; attacker: CardInstance; target: CardInstance };

export class DuelGame {
  private activeIndex = 0;
  private manaChargedThisTurn = false;
  private hasAttackedThisTurn = false;
  private castSpellThisTurn = false;
  private winner: Player | null = null;
  private shieldTriggerOwner: Player | null = null;
  private readonly pendingShieldTriggers: CardInstance[] = [];
  private attackDecision: {
    kind: AttackDecisionKind;
    source: CardInstance;
    value: number;
    targets: CardInstance[];
  } | null = null;
  private attackContinuation: AttackContinuation | null = null;
  private phase: GamePhase = 'Untap';
  private turnNumber = 1;
  private readonly random: () => number;
  private readonly snapshotRandom: SnapshotRandom | null;

  constructor(
    readonly player1: Player,
    readonly player2: Player,
    random: (() => number) | SnapshotRandom = new SnapshotRandom(),
  ) {
    if (player1 === player2) {
      throw new Error('A duel requires two different players.');
    }
    if (random instanceof SnapshotRandom) {
      this.snapshotRandom = random;
      this.random = () => random.next();
    } else {
      this.snapshotRandom = null;
      this.random = random;
    }
  }

  captureSnapshot(): DuelGameSnapshot {
    if (this.snapshotRandom === null) {
      throw new Error('This game uses a random source that cannot be snapshotted.');
    }

    const cardKeys = new Map<Card, string>();
    const instanceIds = new Map<CardInstance, string>();
    const cards: DuelGameSnapshot['cards'] = [];
    const instances: SnapshotInstance[] = [];
    const playerIndex = (player: Player): number => {
      if (player === this.player1) {
        return 0;
      }
      if (player === this.player2) {
        return 1;
      }
      throw new Error('Game state references a player outside this duel.');
    };
    const addCard = (card: Card): string => {
      const existing = cardKeys.get(card);
      if (existing !== undefined) {
        return existing;
      }
      const key = `c${cards.length}`;
      cardKeys.set(card, key);
      cards.push({
        key,
        id: card.id,
        name: card.name,
        civilization: card.civilization,
        cardType: card.cardType,
        manaCost: card.manaCost,
        power: card.power,
        race: card.race,
        keywords: [...card.keywords],
        effects: card.effects.map((effect) => ({ ...effect })),
        evolutionOf: card.evolutionOf,
        tapAbilities: card.tapAbilities.map((effect) => ({ ...effect })),
        crewCivilization: card.crewCivilization,
      });
      return key;
    };
    const addInstance = (instance: CardInstance): string => {
      const existing = instanceIds.get(instance);
      if (existing !== undefined) {
        return existing;
      }
      const id = `i${instances.length}`;
      instanceIds.set(instance, id);
      const state: SnapshotInstance = {
        id,
        cardKey: addCard(instance.card),
        ownerIndex: instance.owner === null ? null : playerIndex(instance.owner),
        zone: instance.zone,
        isTapped: instance.isTapped,
        isSummoningSick: instance.isSummoningSick,
        attackedThisTurn: instance.attackedThisTurn,
        tempPower: instance.tempPower,
        tempAttackPower: instance.tempAttackPower,
        tempKeywords: [...instance.tempKeywords],
        underneathIds: [],
      };
      instances.push(state);
      state.underneathIds = instance.underneath.map(addInstance);
      return id;
    };
    const capturePlayer = (player: Player): SnapshotPlayer => ({
      name: player.name,
      deckCardKeys: player.deck.map(addCard),
      shieldCardKeys: player.shields.map(addCard),
      handInstanceIds: player.hand.map(addInstance),
      manaInstanceIds: player.manaZone.map(addInstance),
      battleInstanceIds: player.battleZone.map(addInstance),
      graveyardInstanceIds: player.graveyard.map(addInstance),
      hasLost: player.hasLost,
    });

    const players = [capturePlayer(this.player1), capturePlayer(this.player2)];
    const pendingShieldTriggerIds = this.pendingShieldTriggers.map(addInstance);
    const attackDecision: SnapshotAttackDecision | null = this.attackDecision === null
      ? null
      : {
        kind: this.attackDecision.kind,
        sourceId: addInstance(this.attackDecision.source),
        value: this.attackDecision.value,
        targetIds: this.attackDecision.targets.map(addInstance),
      };
    let attackContinuation: DuelGameSnapshot['attackContinuation'] = null;
    if (this.attackContinuation?.kind === 'PlayerAttack') {
      attackContinuation = {
        kind: 'PlayerAttack',
        attackerId: addInstance(this.attackContinuation.attacker),
        blockerId: this.attackContinuation.blocker === undefined
          ? null
          : addInstance(this.attackContinuation.blocker),
      };
    } else if (this.attackContinuation?.kind === 'CreatureAttack') {
      attackContinuation = {
        kind: 'CreatureAttack',
        attackerId: addInstance(this.attackContinuation.attacker),
        targetId: addInstance(this.attackContinuation.target),
      };
    }

    return {
      version: gameSnapshotVersion,
      cards,
      instances,
      players,
      activeIndex: this.activeIndex,
      phase: this.phase,
      turnNumber: this.turnNumber,
      manaChargedThisTurn: this.manaChargedThisTurn,
      hasAttackedThisTurn: this.hasAttackedThisTurn,
      castSpellThisTurn: this.castSpellThisTurn,
      winnerIndex: this.winner === null ? null : playerIndex(this.winner),
      randomState: this.snapshotRandom.captureState(),
      pendingShieldTriggerIds,
      shieldTriggerOwnerIndex: this.shieldTriggerOwner === null
        ? null
        : playerIndex(this.shieldTriggerOwner),
      attackDecision,
      attackContinuation,
    };
  }

  static restoreSnapshot(snapshot: DuelGameSnapshot): DuelGame {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError('A game snapshot is required.');
    }
    if (snapshot.version !== gameSnapshotVersion) {
      throw new Error(`Unsupported duel snapshot version ${snapshot.version}.`);
    }
    if (!Array.isArray(snapshot.players) || snapshot.players.length !== 2) {
      throw new Error('A duel snapshot must contain exactly two players.');
    }
    if (!Array.isArray(snapshot.cards) || !Array.isArray(snapshot.instances)
      || !Array.isArray(snapshot.pendingShieldTriggerIds)) {
      throw new Error('Snapshot cards, instances, and pending triggers must be arrays.');
    }
    for (const player of snapshot.players) {
      if (player === null || typeof player.name !== 'string'
        || !Array.isArray(player.deckCardKeys)
        || !Array.isArray(player.shieldCardKeys)
        || !Array.isArray(player.handInstanceIds)
        || !Array.isArray(player.manaInstanceIds)
        || !Array.isArray(player.battleInstanceIds)
        || !Array.isArray(player.graveyardInstanceIds)) {
        throw new Error('Snapshot contains an invalid player state.');
      }
    }
    const cards = new Map<string, Card>();
    for (const state of snapshot.cards) {
      if (state === null || typeof state.key !== 'string'
        || state.key.length === 0 || cards.has(state.key)) {
        throw new Error(`Snapshot contains a duplicate or empty card key '${state?.key ?? ''}'.`);
      }
      cards.set(state.key, new Card({
        id: state.id,
        name: state.name,
        civilization: state.civilization,
        cardType: state.cardType,
        manaCost: state.manaCost,
        power: state.power,
        race: state.race,
        keywords: state.keywords,
        effects: state.effects,
        evolutionOf: state.evolutionOf,
        tapAbilities: state.tapAbilities,
        crewCivilization: state.crewCivilization,
      }));
    }
    const getCard = (key: string): Card => {
      const card = cards.get(key);
      if (card === undefined) {
        throw new Error(`Snapshot references missing card '${key}'.`);
      }
      return card;
    };
    const players = snapshot.players.map((state) =>
      new Player(state.name, state.deckCardKeys.map(getCard)));
    const getPlayer = (index: number): Player => {
      if (index === 0 || index === 1) {
        return players[index];
      }
      throw new Error('Snapshot contains an invalid player index.');
    };
    const getOwner = (index: number | null): Player | null =>
      index === null ? null : getPlayer(index);
    const random = new SnapshotRandom(snapshot.randomState);
    const game = new DuelGame(players[0], players[1], random);
    const instances = new Map<string, CardInstance>();
    const validZones = new Set([
      'Deck', 'Hand', 'ManaZone', 'BattleZone', 'Graveyard', 'Shields',
      'ShieldZone', 'Underneath',
    ]);

    for (const state of snapshot.instances) {
      if (state === null || typeof state.id !== 'string'
        || state.id.length === 0 || instances.has(state.id)
        || !Array.isArray(state.tempKeywords)
        || !Array.isArray(state.underneathIds)) {
        throw new Error(`Snapshot contains a duplicate or empty instance id '${state?.id ?? ''}'.`);
      }
      if (!validZones.has(state.zone)) {
        throw new Error(`Snapshot contains invalid zone '${state.zone}'.`);
      }
      const instance = new CardInstance(getCard(state.cardKey), getOwner(state.ownerIndex));
      instance.zone = state.zone;
      instance.isTapped = state.isTapped;
      instance.isSummoningSick = state.isSummoningSick;
      instance.attackedThisTurn = state.attackedThisTurn;
      instance.tempPower = state.tempPower;
      instance.tempAttackPower = state.tempAttackPower;
      for (const keyword of state.tempKeywords) {
        instance.tempKeywords.add(keyword);
      }
      instances.set(state.id, instance);
    }
    const getInstance = (id: string): CardInstance => {
      const instance = instances.get(id);
      if (instance === undefined) {
        throw new Error(`Snapshot references missing instance '${id}'.`);
      }
      return instance;
    };
    for (const state of snapshot.instances) {
      getInstance(state.id).underneath.push(...state.underneathIds.map(getInstance));
    }

    for (let index = 0; index < players.length; index += 1) {
      const state = snapshot.players[index];
      const player = players[index];
      player.shields.push(...state.shieldCardKeys.map(getCard));
      player.hand.push(...state.handInstanceIds.map(getInstance));
      player.manaZone.push(...state.manaInstanceIds.map(getInstance));
      player.battleZone.push(...state.battleInstanceIds.map(getInstance));
      player.graveyard.push(...state.graveyardInstanceIds.map(getInstance));
      player.hasLost = state.hasLost;
    }

    if (snapshot.activeIndex !== 0 && snapshot.activeIndex !== 1) {
      throw new Error('Snapshot contains an invalid active player.');
    }
    if (!['Untap', 'Draw', 'Main', 'End'].includes(snapshot.phase)
      || !Number.isInteger(snapshot.turnNumber)
      || snapshot.turnNumber < 1) {
      throw new Error('Snapshot contains invalid turn state.');
    }
    game.activeIndex = snapshot.activeIndex;
    game.phase = snapshot.phase;
    game.turnNumber = snapshot.turnNumber;
    game.manaChargedThisTurn = snapshot.manaChargedThisTurn;
    game.hasAttackedThisTurn = snapshot.hasAttackedThisTurn;
    game.castSpellThisTurn = snapshot.castSpellThisTurn;
    game.winner = snapshot.winnerIndex === null ? null : getPlayer(snapshot.winnerIndex);
    game.pendingShieldTriggers.push(...snapshot.pendingShieldTriggerIds.map(getInstance));
    game.shieldTriggerOwner = snapshot.shieldTriggerOwnerIndex === null
      ? null
      : getPlayer(snapshot.shieldTriggerOwnerIndex);

    if (snapshot.attackDecision !== null) {
      const decision = snapshot.attackDecision;
      if (!['LookAtShields', 'SearchToHand', 'DestroyCreature', 'DestroyPowerAtMost']
        .includes(decision.kind)) {
        throw new Error(`Snapshot contains invalid attack decision '${decision.kind}'.`);
      }
      game.attackDecision = {
        kind: decision.kind,
        source: getInstance(decision.sourceId),
        value: decision.value,
        targets: decision.targetIds.map(getInstance),
      };
    }
    if (snapshot.attackContinuation?.kind === 'PlayerAttack') {
      game.attackContinuation = {
        kind: 'PlayerAttack',
        attacker: getInstance(snapshot.attackContinuation.attackerId),
        blocker: snapshot.attackContinuation.blockerId === null
          ? undefined
          : getInstance(snapshot.attackContinuation.blockerId),
      };
    } else if (snapshot.attackContinuation?.kind === 'CreatureAttack') {
      game.attackContinuation = {
        kind: 'CreatureAttack',
        attacker: getInstance(snapshot.attackContinuation.attackerId),
        target: getInstance(snapshot.attackContinuation.targetId),
      };
    } else if (snapshot.attackContinuation !== null) {
      throw new Error('Snapshot contains an invalid attack continuation.');
    }
    return game;
  }

  get activePlayer(): Player {
    return this.activeIndex === 0 ? this.player1 : this.player2;
  }

  get opponent(): Player {
    return this.activeIndex === 0 ? this.player2 : this.player1;
  }

  get currentPhase(): GamePhase {
    return this.phase;
  }

  get currentTurnNumber(): number {
    return this.turnNumber;
  }

  get isGameOver(): boolean {
    return this.winner !== null;
  }

  get winningPlayer(): Player | null {
    return this.winner;
  }

  get hasChargedManaThisTurn(): boolean {
    return this.manaChargedThisTurn;
  }

  get hasCreatureAttackedThisTurn(): boolean {
    return this.hasAttackedThisTurn;
  }

  get hasCastSpellThisTurn(): boolean {
    return this.castSpellThisTurn;
  }

  get shieldTriggerWindowActive(): boolean {
    return this.pendingShieldTriggers.length > 0;
  }

  get shieldTriggerOwnerPlayer(): Player | null {
    return this.shieldTriggerOwner;
  }

  get pendingTriggerHandIndices(): number[] {
    if (this.shieldTriggerOwner === null) {
      return [];
    }
    return this.pendingShieldTriggers
      .map((trigger) => this.shieldTriggerOwner!.hand.indexOf(trigger))
      .filter((index) => index >= 0);
  }

  get attackDecisionWindowActive(): boolean {
    return this.attackDecision !== null;
  }

  get pendingAttackDecision(): AttackDecisionKind | null {
    return this.attackDecision?.kind ?? null;
  }

  get attackDecisionSource(): CardInstance | null {
    return this.attackDecision?.source ?? null;
  }

  get attackDecisionValue(): number {
    return this.attackDecision?.value ?? 0;
  }

  get attackDecisionShieldCount(): number {
    return Math.max(1, this.attackDecision?.value ?? 0);
  }

  get attackDecisionTargets(): readonly CardInstance[] {
    return this.attackDecision?.targets ?? [];
  }

  acceptAttackLookAtShields(shieldIndices: readonly number[]): void {
    const decision = this.requireAttackDecision('LookAtShields');
    const expectedCount = Math.max(1, decision.value);
    if (shieldIndices.length !== expectedCount
      || new Set(shieldIndices).size !== shieldIndices.length) {
      throw new RuleViolationError(`You must name exactly ${expectedCount} distinct shields to look at.`);
    }
    const owner = decision.source.owner;
    if (owner === null) {
      throw new RuleViolationError('The attack decision has no owner.');
    }
    const defender = this.opponentOf(owner);
    for (const index of shieldIndices) {
      if (!Number.isInteger(index) || index < 0 || index >= defender.shieldCount) {
        throw new RuleViolationError('That shield is not in the defender shield zone.');
      }
    }
    this.closeAttackDecisionWindow();
  }

  acceptAttackSearchToHand(): void {
    const decision = this.requireAttackDecision('SearchToHand');
    const owner = decision.source.owner;
    if (owner === null) {
      throw new RuleViolationError('The attack decision has no owner.');
    }
    this.closeAttackDecisionWindow();
    this.searchStrongestToHand(owner);
  }

  acceptAttackDestroy(owner: Player, index: number): void {
    const decision = this.attackDecision;
    if (decision === null
      || (decision.kind !== 'DestroyCreature' && decision.kind !== 'DestroyPowerAtMost')) {
      throw new RuleViolationError('The pending attack choice is not a destroy choice.');
    }
    if ((owner !== this.player1 && owner !== this.player2)
      || !Number.isInteger(index)
      || index < 0
      || index >= owner.battleZone.length) {
      throw new RuleViolationError('The target is out of range of the battle zone.');
    }
    const target = owner.battleZone[index];
    if (!decision.targets.includes(target)) {
      throw new RuleViolationError('That creature is not a legal target for this choice.');
    }
    this.closeAttackDecisionWindow();
    this.destroyCreature(target);
  }

  declineAttackDecision(): void {
    this.ensureAttackDecisionActive();
    this.closeAttackDecisionWindow();
  }

  startGame(shuffle = true): void {
    for (const player of [this.player1, this.player2]) {
      if (player.deck.length < 10) {
        throw new RuleViolationError(
          `'${player.name}' needs at least 10 cards to start (5 shields + 5 opening hand), but only has ${player.deck.length}.`,
        );
      }

      if (shuffle) {
        this.shuffleDeck(player);
      }

      for (let index = 0; index < 5; index += 1) {
        player.shields.push(player.deck.shift()!);
      }
      this.drawToHand(player, 5);
    }

    this.activeIndex = 0;
    this.turnNumber = 1;
    this.phase = 'Untap';
    this.winner = null;
  }

  startTurn(): void {
    this.ensureGameIsRunning();
    const active = this.activePlayer;

    for (const mana of active.manaZone) {
      mana.isTapped = false;
    }
    for (const creature of active.battleZone) {
      creature.isTapped = false;
      creature.isSummoningSick = false;
      creature.tempPower = 0;
      creature.attackedThisTurn = false;
    }

    this.manaChargedThisTurn = false;
    this.hasAttackedThisTurn = false;
    this.castSpellThisTurn = false;
    this.phase = 'Draw';
  }

  draw(amount = 1): void {
    this.ensureTurnPhase('Draw');
    this.drawToHand(this.activePlayer, amount);
    this.checkDeckOut(this.activePlayer);
    this.phase = 'Main';
  }

  endMainPhase(): void {
    this.ensureTurnPhase('Main');
    const mustAttack = this.mustAttackList();
    if (mustAttack.length > 0) {
      throw new RuleViolationError(
        `'${mustAttack.map((creature) => creature.card.name).join(', ')}' must attack before you can end the turn (attacks each turn if able).`,
      );
    }
    this.phase = 'End';
  }

  endTurn(): void {
    this.ensureTurnPhase('End');

    for (const player of [this.player1, this.player2]) {
      if (player.battleZone.length === 1 && player.battleZone[0].card.hasKeyword('Survivor')) {
        this.destroyCreature(player.battleZone[0]);
      }
      for (const creature of player.battleZone) {
        creature.clearEndOfTurnKeywords();
        creature.tempPower = 0;
        creature.tempAttackPower = 0;
      }
    }

    this.activeIndex = 1 - this.activeIndex;
    this.turnNumber += 1;
    this.phase = 'Untap';
  }

  surrender(player: Player): void {
    if (this.isGameOver) {
      return;
    }
    if (player === this.player1) {
      this.winner = this.player2;
    } else if (player === this.player2) {
      this.winner = this.player1;
    }
  }

  canAfford(player: Player, card: Card): boolean {
    return player.untappedMana.length >= this.cardManaCost(player, card);
  }

  canPlay(player: Player, card: Card): boolean {
    return this.canAfford(player, card)
      && player.untappedMana.some((mana) => mana.card.civilization === card.civilization);
  }

  canSummon(player: Player, card: Card): boolean {
    if (!card.isCreature || card.isEvolution || !this.canPlay(player, card)) {
      return false;
    }
    return !card.hasKeyword('SummonRequiresSpellCast') || this.castSpellThisTurn;
  }

  playManaToManaZone(handIndex: number): void {
    this.ensureTurnPhase('Main');
    this.ensureShieldTriggerWindowClosed();
    if (this.manaChargedThisTurn) {
      throw new RuleViolationError('You may only charge one mana card per turn.');
    }
    this.requireHandCard(this.activePlayer, handIndex);
    const instance = this.activePlayer.hand.splice(handIndex, 1)[0];
    instance.zone = 'ManaZone';
    this.activePlayer.manaZone.push(instance);
    this.manaChargedThisTurn = true;
  }

  summonCreature(handIndex: number, target?: CreatureTarget): CardInstance {
    this.ensureTurnPhase('Main');
    this.ensureShieldTriggerWindowClosed();
    if (this.hasAttackedThisTurn) {
      throw new RuleViolationError('You cannot summon a creature after a creature has attacked.');
    }
    this.requireHandCard(this.activePlayer, handIndex);
    const instance = this.activePlayer.hand[handIndex];
    const card = instance.card;

    if (!card.isCreature) {
      throw new RuleViolationError(`'${card.name}' is not a creature.`);
    }
    if (card.isEvolution) {
      throw new RuleViolationError(
        `'${card.name}' is an Evolution creature and must be evolved onto a ${card.evolutionOf} creature.`,
      );
    }
    if (card.hasKeyword('SummonRequiresSpellCast') && !this.castSpellThisTurn) {
      throw new RuleViolationError(`You can summon '${card.name}' only if you have cast a spell this turn.`);
    }
    this.ensureBattleEffectsSupported();
    this.ensureEffectsSupported(card);
    this.validateOnPlayTarget(card, this.activePlayer, target);

    this.payManaFor(this.activePlayer, card);
    this.activePlayer.hand.splice(handIndex, 1);
    instance.zone = 'BattleZone';
    instance.isSummoningSick = !this.entersUntapped(this.activePlayer, card);
    this.activePlayer.battleZone.push(instance);
    this.resolveBattleZoneEntry(instance, target);
    return instance;
  }

  evolveCreature(handIndex: number, baseIndex: number, target?: CreatureTarget): CardInstance {
    this.ensureTurnPhase('Main');
    this.ensureShieldTriggerWindowClosed();
    if (this.hasAttackedThisTurn) {
      throw new RuleViolationError('You cannot place an evolution creature after a creature has attacked.');
    }
    this.requireHandCard(this.activePlayer, handIndex);
    const instance = this.activePlayer.hand[handIndex];
    const card = instance.card;
    if (!card.isEvolution) {
      throw new RuleViolationError('Only an Evolution creature can be evolved.');
    }
    if (!Number.isInteger(baseIndex) || baseIndex < 0
      || baseIndex >= this.activePlayer.battleZone.length) {
      throw new RuleViolationError('There is no creature to evolve onto.');
    }
    const base = this.activePlayer.battleZone[baseIndex];
    if (!base.card.isCreature || !this.raceMatches(base.card.race, card.evolutionOf)) {
      throw new RuleViolationError(
        `'${card.name}' can only be placed on a ${card.evolutionOf} creature.`,
      );
    }
    this.ensureBattleEffectsSupported();
    this.ensureEffectsSupported(card);
    this.validateOnPlayTarget(card, this.activePlayer, target);

    instance.isSummoningSick = !this.entersUntapped(this.activePlayer, card);
    this.activePlayer.hand.splice(handIndex, 1);
    instance.underneath.push(base, ...base.underneath);
    base.underneath.length = 0;
    base.zone = 'Underneath';
    this.activePlayer.battleZone[baseIndex] = instance;
    instance.zone = 'BattleZone';
    this.resolveBattleZoneEntry(instance, target);
    return instance;
  }

  castSpell(handIndex: number, targets: readonly CreatureTarget[] = []): CardInstance {
    this.ensureTurnPhase('Main');
    this.ensureShieldTriggerWindowClosed();
    if (this.hasAttackedThisTurn) {
      throw new RuleViolationError('You cannot cast a spell after a creature has attacked.');
    }
    this.requireHandCard(this.activePlayer, handIndex);
    const instance = this.activePlayer.hand[handIndex];
    if (instance.card.cardType !== 'Spell') {
      throw new RuleViolationError(`'${instance.card.name}' is not a spell.`);
    }
    this.ensureBattleEffectsSupported();
    this.ensureEffectsSupported(instance.card);
    this.validateSpellTargets(this.activePlayer, instance.card, targets);

    this.payManaFor(this.activePlayer, instance.card);
    this.activePlayer.hand.splice(handIndex, 1);
    if (instance.card.hasKeyword('Charger')) {
      instance.zone = 'ManaZone';
      this.activePlayer.manaZone.push(instance);
    } else {
      instance.zone = 'Graveyard';
      this.activePlayer.graveyard.push(instance);
    }
    this.castSpellThisTurn = true;
    this.resolveSpellEffects(this.activePlayer, instance, targets);
    return instance;
  }

  validatePlayerAttack(attackerIndex: number): void {
    this.ensureTurnPhase('Main');
    this.ensureShieldTriggerWindowClosed();
    const attacker = this.requireReadyAttacker(this.activePlayer, attackerIndex);
    this.requireCanAttackPlayers(attacker);
    this.ensureBattleEffectsSupported();
  }

  readyBlockerIndices(attackerIndex: number): number[] {
    this.validatePlayerAttack(attackerIndex);
    const attacker = this.activePlayer.battleZone[attackerIndex];
    if (!this.canBeBlocked(attacker)) {
      return [];
    }
    return this.opponent.battleZone
      .map((blocker, index) => ({ blocker, index }))
      .filter(({ blocker }) =>
        blocker.card.isCreature
        && blocker.card.hasKeyword('Blocker')
        && !blocker.isTapped)
      .map(({ index }) => index);
  }

  attackPlayer(attackerIndex: number, blockerIndex?: number): void {
    this.validatePlayerAttack(attackerIndex);
    const active = this.activePlayer;
    const attacker = active.battleZone[attackerIndex];

    if (blockerIndex !== undefined) {
      this.requireReadyBlocker(this.opponent, blockerIndex, attacker);
    }
    const blocker = blockerIndex === undefined
      ? undefined
      : this.opponent.battleZone[blockerIndex];

    attacker.isTapped = true;
    attacker.attackedThisTurn = true;
    this.hasAttackedThisTurn = true;
    this.resolveAttackTriggers(attacker);
    if (this.attackDecisionWindowActive) {
      this.attackContinuation = { kind: 'PlayerAttack', attacker, blocker };
      return;
    }
    this.resolvePlayerAttackAgainst(attacker, blocker);
  }

  attackCreature(attackerIndex: number, targetIndex: number): void {
    this.ensureTurnPhase('Main');
    this.ensureShieldTriggerWindowClosed();
    const active = this.activePlayer;
    const defender = this.opponent;
    const attacker = this.requireReadyAttacker(active, attackerIndex);
    this.ensureBattleEffectsSupported();

    if (attacker.hasKeywordNow('CannotAttackCreatures')) {
      throw new RuleViolationError(`'${attacker.card.name}' can't attack creatures.`);
    }
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= defender.battleZone.length) {
      throw new RuleViolationError("The target index is out of range of the defender's battle zone.");
    }
    const target = defender.battleZone[targetIndex];
    if (!target.card.isCreature) {
      throw new RuleViolationError(`'${target.card.name}' is not a creature.`);
    }
    if (target.hasKeywordNow('CannotBeAttacked')) {
      throw new RuleViolationError(`'${target.card.name}' cannot be attacked.`);
    }
    if (!target.isTapped && !attacker.hasKeywordNow('CanAttackUntappedCreatures')) {
      throw new RuleViolationError(`'${target.card.name}' is not tapped and cannot be attacked.`);
    }

    attacker.isTapped = true;
    attacker.attackedThisTurn = true;
    this.hasAttackedThisTurn = true;
    this.resolveAttackTriggers(attacker);
    if (this.attackDecisionWindowActive) {
      this.attackContinuation = { kind: 'CreatureAttack', attacker, target };
      return;
    }
    this.battle(attacker, target);
  }

  private resolvePlayerAttackAgainst(attacker: CardInstance, blocker?: CardInstance): void {
    const active = attacker.owner;
    if (active === null) {
      throw new Error('An attacking creature must have an owner.');
    }
    const defender = this.opponentOf(active);
    if (blocker !== undefined) {
      const blockerIndex = defender.battleZone.indexOf(blocker);
      this.requireReadyBlocker(defender, blockerIndex, attacker);
      blocker.isTapped = true;
      this.battle(attacker, blocker);
      this.resolveBlockedTriggers(attacker, defender);
      return;
    }

    if (defender.shieldCount === 0) {
      this.winner = active;
      return;
    }

    this.breakShields(defender, this.breakerCount(attacker));
    this.resolveUnblockedTriggers(attacker);
  }

  playShieldTrigger(handIndex: number, target?: CreatureTarget): CardInstance {
    const owner = this.shieldTriggerOwner;
    if (owner === null || !this.shieldTriggerWindowActive) {
      throw new RuleViolationError('There are no Shield Trigger cards waiting to be played.');
    }
    this.requireHandCard(owner, handIndex);
    const instance = owner.hand[handIndex];
    if (!this.pendingShieldTriggers.includes(instance)) {
      throw new RuleViolationError('Only a broken Shield Trigger card may be played for free.');
    }
    if (instance.card.isEvolution) {
      throw new RuleViolationError(
        `'${instance.card.name}' is an Evolution creature and cannot be summoned from a shield trigger.`,
      );
    }
    this.ensureEffectsSupported(instance.card);
    if (instance.card.isCreature) {
      this.validateOnPlayTarget(instance.card, owner, target);
    } else {
      this.validateSpellTargets(owner, instance.card, target ? [target] : []);
    }

    this.pendingShieldTriggers.splice(this.pendingShieldTriggers.indexOf(instance), 1);
    if (this.pendingShieldTriggers.length === 0) {
      this.shieldTriggerOwner = null;
    }
    owner.hand.splice(handIndex, 1);
    if (instance.card.isCreature) {
      instance.zone = 'BattleZone';
      instance.isTapped = false;
      instance.isSummoningSick = !this.entersUntapped(owner, instance.card);
      owner.battleZone.push(instance);
      this.resolveBattleZoneEntry(instance, target);
    } else if (instance.card.hasKeyword('Charger')) {
      instance.zone = 'ManaZone';
      owner.manaZone.push(instance);
    } else {
      instance.zone = 'Graveyard';
      owner.graveyard.push(instance);
    }
    if (instance.card.cardType === 'Spell') {
      this.resolveSpellEffects(owner, instance, target ? [target] : []);
    }
    return instance;
  }

  declineShieldTriggers(): void {
    this.pendingShieldTriggers.length = 0;
    this.shieldTriggerOwner = null;
  }

  private cardManaCost(player: Player, card: Card): number {
    let cost = card.manaCost;
    const isSpell = card.cardType === 'Spell';

    for (const creature of player.battleZone) {
      for (const effect of creature.card.effects) {
        if (isSpell && effect.id === 'CostDecrease_Cast_All') {
          cost -= effect.value;
        } else if (!isSpell && effect.id === 'CostDecrease_Summon_All') {
          cost -= effect.value;
        } else if (
          !isSpell
          && effect.id === 'CostDecrease_Summon_ByRace'
          && this.raceMatches(card.race, effect.data)
        ) {
          cost -= effect.value;
        }
      }
    }

    for (const source of [this.player1, this.player2]) {
      for (const creature of source.battleZone) {
        for (const effect of creature.card.effects) {
          if (
            isSpell
            && effect.id === 'CostIncrease_Cast_ByCiv'
            && this.civilizationMatches(card.civilization, effect.data)
          ) {
            cost += effect.value;
          } else if (
            !isSpell
            && effect.id === 'CostIncrease_Summon_ByCiv'
            && this.civilizationMatches(card.civilization, effect.data)
          ) {
            cost += effect.value;
          }
        }
      }
    }
    return Math.max(1, cost);
  }

  private payManaFor(player: Player, card: Card): void {
    const cost = this.cardManaCost(player, card);
    const available = player.untappedMana;
    if (available.length < cost) {
      throw new RuleViolationError(
        `'${card.name}' costs ${cost} mana but you only have ${available.length} untapped mana.`,
      );
    }

    const matching = available.filter((mana) => mana.card.civilization === card.civilization);
    if (matching.length === 0) {
      throw new RuleViolationError(
        `'${card.name}' requires at least 1 ${card.civilization} mana, but you have no untapped ${card.civilization} mana.`,
      );
    }

    const other = available.filter((mana) => mana.card.civilization !== card.civilization);
    const spent = [
      ...matching.slice(0, cost),
      ...other.slice(0, Math.max(0, cost - matching.length)),
    ];
    if (spent.length < cost) {
      throw new RuleViolationError('Not enough mana to play this card.');
    }
    for (const mana of spent) {
      mana.isTapped = true;
    }
  }

  private mustAttackList(): CardInstance[] {
    const active = this.activePlayer;
    const defender = this.opponent;
    return active.battleZone.filter((creature) => {
      if (!creature.card.hasKeyword('AttacksEachTurn')
        || creature.isTapped
        || creature.isSummoningSick
        || creature.attackedThisTurn) {
        return false;
      }
      if (
        defender.battleZone.length > active.battleZone.length
        && creature.hasKeywordNow('CannotAttackOutnumbered')
      ) {
        return false;
      }
      const canAttackPlayer = !creature.hasKeywordNow('CannotAttackPlayers');
      const canAttackCreature = !creature.hasKeywordNow('CannotAttackCreatures')
        && defender.battleZone.some((target) =>
          !target.hasKeywordNow('CannotBeAttacked')
          && (target.isTapped || creature.hasKeywordNow('CanAttackUntappedCreatures')));
      return canAttackPlayer || canAttackCreature;
    });
  }

  private requireReadyAttacker(active: Player, index: number): CardInstance {
    if (!Number.isInteger(index) || index < 0 || index >= active.battleZone.length) {
      throw new RuleViolationError('The attacker index is out of range of the battle zone.');
    }
    const attacker = active.battleZone[index];
    if (!attacker.card.isCreature) {
      throw new RuleViolationError(`'${attacker.card.name}' is not a creature and cannot attack.`);
    }
    if (attacker.isTapped) {
      throw new RuleViolationError(`'${attacker.card.name}' is tapped.`);
    }
    if (attacker.isSummoningSick) {
      throw new RuleViolationError(`'${attacker.card.name}' has summoning sickness and cannot attack yet.`);
    }
    if (
      attacker.hasKeywordNow('CannotAttackOutnumbered')
      && this.opponent.battleZone.length > active.battleZone.length
    ) {
      throw new RuleViolationError(`'${attacker.card.name}' can't attack while the opponent has more creatures.`);
    }
    return attacker;
  }

  private requireCanAttackPlayers(attacker: CardInstance): void {
    if (attacker.hasKeywordNow('CannotAttackPlayers')) {
      throw new RuleViolationError(`'${attacker.card.name}' can't attack players.`);
    }
  }

  private requireReadyBlocker(defender: Player, index: number, attacker: CardInstance): CardInstance {
    if (!Number.isInteger(index) || index < 0 || index >= defender.battleZone.length) {
      throw new RuleViolationError("The blocker index is out of range of the defender's battle zone.");
    }
    const blocker = defender.battleZone[index];
    if (!blocker.card.isCreature || !blocker.card.hasKeyword('Blocker')) {
      throw new RuleViolationError(`'${blocker.card.name}' does not have the Blocker keyword and cannot block.`);
    }
    if (blocker.isTapped) {
      throw new RuleViolationError(`'${blocker.card.name}' is tapped and cannot block.`);
    }
    if (!this.canBeBlocked(attacker)) {
      throw new RuleViolationError(`'${attacker.card.name}' cannot be blocked.`);
    }
    return blocker;
  }

  private canBeBlocked(attacker: CardInstance): boolean {
    return !attacker.hasKeywordNow('Unblockable') && !attacker.hasKeywordNow('Stealth');
  }

  private ensureBattleEffectsSupported(): void {
    const board = [...this.player1.battleZone, ...this.player2.battleZone];
    const unsupported = board
      .flatMap((creature) =>
        creature.card.effects
          .filter((effect) => !supportedEffectIds.has(effect.id))
          .map((effect) => ({ creature, effect })))
      [0];
    if (unsupported !== undefined) {
      throw new RuleViolationError(
        `The NestJS rules engine does not yet support effect '${unsupported.effect.id}' on '${unsupported.creature.card.name}'.`,
      );
    }
  }

  private ensureEffectsSupported(card: Card): void {
    const unsupported = card.effects.find((effect) => !supportedEffectIds.has(effect.id));
    if (unsupported !== undefined) {
      throw new RuleViolationError(
        `The NestJS rules engine does not yet support effect '${unsupported.id}' on '${card.name}'.`,
      );
    }
  }

  private battle(attacker: CardInstance, defender: CardInstance): void {
    const attackerPower = this.currentPower(attacker) + this.attackPowerBoost(attacker);
    const defenderPower = this.currentPower(defender);
    if (attackerPower > defenderPower) {
      this.destroyCreature(defender);
    } else if (defenderPower > attackerPower) {
      this.destroyCreature(attacker);
    } else {
      this.destroyCreature(defender);
      this.destroyCreature(attacker);
    }

    if (defender.hasKeywordNow('Slayer')) {
      this.destroyCreature(attacker);
    }
    if (attacker.hasKeywordNow('Slayer')) {
      this.destroyCreature(defender);
    }
  }

  private destroyCreature(creature: CardInstance): void {
    const owner = creature.owner;
    if (owner === null) {
      return;
    }
    const index = owner.battleZone.indexOf(creature);
    if (index < 0) {
      return;
    }
    owner.battleZone.splice(index, 1);
    creature.attackedThisTurn = false;
    creature.isTapped = false;
    creature.isSummoningSick = false;
    creature.tempPower = 0;
    for (const underneath of creature.underneath) {
      if (underneath.owner !== null && underneath.zone === 'Underneath') {
        underneath.zone = 'Graveyard';
        underneath.owner.graveyard.push(underneath);
      }
    }
    creature.underneath.length = 0;
    if (creature.card.effects.some((effect) => effect.id === 'OnDestroyed_ToHand')) {
      creature.zone = 'Hand';
      owner.hand.push(creature);
      return;
    }
    if (creature.card.effects.some((effect) => effect.id === 'OnDestroyed_ToMana')) {
      creature.zone = 'ManaZone';
      owner.manaZone.push(creature);
      return;
    }
    creature.zone = 'Graveyard';
    owner.graveyard.push(creature);
    for (const effect of creature.card.effects) {
      if (effect.id === 'OnDestroyed_Draw') {
        this.drawToHand(owner, Math.max(0, effect.value));
      } else if (effect.id === 'OnDestroyed_OpponentDiscardRandom') {
        this.discardRandom(this.opponentOf(owner), Math.max(1, effect.value));
      } else if (effect.id === 'OnDestroyed_DiscardHand') {
        this.discardEntireHand(owner);
        this.discardEntireHand(this.opponentOf(owner));
      } else if (effect.id === 'OnDestroyed_DestroyMana') {
        for (let index = 0; index < Math.max(1, effect.value); index += 1) {
          this.moveManaToGrave(owner);
          this.moveManaToGrave(this.opponentOf(owner));
        }
      } else if (effect.id === 'OnDestroyed_DestroyAllPowerAtMost') {
        const victims = [...this.player1.battleZone, ...this.player2.battleZone]
          .filter((candidate) => this.currentPower(candidate) <= effect.value);
        for (const victim of victims) {
          this.destroyCreature(victim);
        }
      } else if (effect.id === 'OnDestroyed_ReturnFromGraveyard') {
        this.moveGraveToHand(owner, Math.max(1, effect.value), effect.data);
      } else if (effect.id === 'OnDestroyed_ShieldToHand') {
        this.moveShieldToHand(owner);
      } else if (effect.id === 'OnDestroyed_ShieldToGrave') {
        this.moveShieldToGrave(owner);
      }
    }
  }

  private requireAttackDecision(kind: AttackDecisionKind) {
    const decision = this.attackDecision;
    if (decision === null || decision.kind !== kind) {
      throw new RuleViolationError(`The pending attack choice is not '${kind}'.`);
    }
    return decision;
  }

  private ensureAttackDecisionActive(): void {
    if (!this.attackDecisionWindowActive) {
      throw new RuleViolationError('There is no pending attack choice.');
    }
  }

  private openAttackDecision(
    kind: AttackDecisionKind,
    source: CardInstance,
    value = 0,
  ): void {
    const owner = source.owner;
    if (owner === null) {
      return;
    }
    let targets: CardInstance[] = [];
    if (kind === 'DestroyCreature') {
      targets = [...this.player1.battleZone, ...this.player2.battleZone];
    } else if (kind === 'DestroyPowerAtMost') {
      targets = this.opponentOf(owner).battleZone
        .filter((creature) => this.currentPower(creature) <= value);
    }
    this.attackDecision = { kind, source, value, targets };
  }

  private closeAttackDecisionWindow(): void {
    this.attackDecision = null;
    this.resumePausedAttack();
  }

  private resumePausedAttack(): void {
    const continuation = this.attackContinuation;
    this.attackContinuation = null;
    if (continuation === null) {
      return;
    }
    if (continuation.kind === 'PlayerAttack') {
      this.resolvePlayerAttackAgainst(continuation.attacker, continuation.blocker);
    } else if (continuation.target.zone === 'BattleZone') {
      this.battle(continuation.attacker, continuation.target);
    }
  }

  private breakShields(defender: Player, count: number): void {
    const broken = defender.shields.splice(0, count);
    for (const shield of broken) {
      const instance = new CardInstance(shield, defender);
      instance.zone = 'Hand';
      defender.hand.push(instance);
      if (shield.hasKeyword('ShieldTrigger')) {
        this.pendingShieldTriggers.push(instance);
      }
    }
    this.shieldTriggerOwner = this.pendingShieldTriggers.length > 0 ? defender : null;
  }

  private ensureShieldTriggerWindowClosed(): void {
    if (this.shieldTriggerWindowActive) {
      throw new RuleViolationError(
        'Resolve the pending Shield Trigger cards (or decline them) before taking another action.',
      );
    }
  }

  private resolveBattleZoneEntry(instance: CardInstance, target?: CreatureTarget): void {
    const owner = instance.owner;
    if (owner === null) {
      throw new Error('A creature entering the battle zone must have an owner.');
    }
    for (const effect of instance.card.effects) {
      if (effect.id === 'OnPlay_Draw') {
        this.drawToHand(owner, Math.max(0, effect.value));
      } else if (effect.id === 'OnPlay_ChargeMana') {
        this.chargeTopOfDeck(owner);
      } else if (effect.id === 'OnPlay_ReturnFromGraveyard') {
        this.moveGraveToHand(owner, Math.max(1, effect.value), effect.data);
      } else if (effect.id === 'OnPlay_ReturnFromMana') {
        this.moveManaToHand(owner, Math.max(1, effect.value));
      } else if (effect.id === 'OnPlay_SearchDeck') {
        this.searchDeckTo(owner, effect.data, false);
      } else if (effect.id === 'OnPlay_FromGraveyardToMana') {
        this.moveGraveToMana(owner, Math.max(1, effect.value), effect.data);
      } else if (effect.id === 'OnPlay_ManaToGrave') {
        this.moveManaToGrave(owner);
      } else if (effect.id === 'OnPlay_UntapAllOwnCreatures') {
        for (const creature of owner.battleZone) {
          creature.isTapped = false;
        }
      } else if (effect.id === 'OnPlay_LookAtHand' || effect.id === 'OnPlay_LookAtShields') {
        // Informational effects do not change game state.
      } else if (effect.id === 'OnPlay_OpponentSacrifice') {
        this.opponentSacrificesCreature(this.opponentOf(owner));
      } else if (effect.id === 'OnPlay_DiscardOpponentRandom') {
        this.discardRandom(this.opponentOf(owner), Math.max(1, effect.value));
      } else if (this.isOnPlayTargetEffect(effect.id) && target !== undefined) {
        const targetCreature = this.resolveCreatureTarget(effect, owner, target);
        if (targetCreature !== null) {
          this.applyTargetedEffect(effect, targetCreature);
        }
      }
    }
    if (this.hasSpeedAttackerAura(owner)) {
      for (const creature of owner.battleZone) {
        creature.isSummoningSick = false;
      }
    }
  }

  private resolveSpellEffects(
    actor: Player,
    spell: CardInstance,
    targets: readonly CreatureTarget[],
  ): void {
    let targetCursor = 0;
    for (const effect of spell.card.effects) {
      if (effect.id === 'Spell_Draw') {
        this.drawToHand(actor, Math.max(0, effect.value));
      } else if (effect.id === 'Spell_DiscardRandom') {
        this.discardRandom(this.opponentOf(actor), Math.max(0, effect.value));
      } else if (effect.id === 'Spell_ChargeMana') {
        this.chargeTopOfDeck(actor);
      } else if (effect.id === 'Spell_DestroyAllCreatures') {
        const creatures = [...this.player1.battleZone, ...this.player2.battleZone];
        for (const creature of creatures) {
          this.destroyCreature(creature);
        }
      } else if (effect.id === 'Spell_OpponentSacrifice') {
        this.opponentSacrificesCreature(this.opponentOf(actor));
      } else if (effect.id === 'Spell_SearchToHand') {
        this.searchDeckTo(actor, effect.data, false);
      } else if (effect.id === 'Spell_SearchToMana') {
        this.searchDeckTo(actor, effect.data, true);
      } else if (effect.id === 'Spell_ReturnFromGraveyard') {
        this.moveGraveToHand(actor, Math.max(1, effect.value), effect.data);
      } else if (effect.id === 'Spell_ReturnUpToToHand') {
        const targetCount = Math.max(1, effect.value);
        for (let index = 0; index < targetCount && targetCursor < targets.length; index += 1) {
          const target = this.resolveCreatureTarget(effect, actor, targets[targetCursor++]);
          if (target !== null) {
            this.returnToHand(target);
          }
        }
      } else if (this.isTargetedEffect(effect) && targetCursor < targets.length) {
        const targetCreature = this.resolveCreatureTarget(effect, actor, targets[targetCursor++]);
        if (targetCreature !== null) {
          this.applyTargetedEffect(effect, targetCreature);
        }
      }
    }
  }

  private resolveAttackTriggers(attacker: CardInstance): void {
    const owner = attacker.owner;
    if (owner === null) {
      return;
    }
    for (const effect of attacker.card.effects) {
      if (effect.id === 'AttackTrigger_Draw') {
        this.drawToHand(owner, Math.max(1, effect.value));
      } else if (effect.id === 'AttackTrigger_ChargeMana') {
        this.chargeTopOfDeck(owner);
      } else if (effect.id === 'AttackTrigger_ReturnFromGraveyard') {
        this.moveGraveToHand(owner, Math.max(1, effect.value), effect.data);
      } else if (effect.id === 'AttackTrigger_DiscardOpponentRandom') {
        this.discardRandom(this.opponentOf(owner), Math.max(1, effect.value));
      } else if (effect.id === 'AttackTrigger_OpponentDiscardsHand') {
        this.discardEntireHand(this.opponentOf(owner));
      } else if (effect.id === 'AttackTrigger_TapCreature') {
        this.tapOpponentCreatureByCivilization(owner, effect.data);
      } else if (effect.id === 'AttackTrigger_MayLookAtShields'
        && !this.attackDecisionWindowActive
        && this.opponentOf(owner).shieldCount > 0) {
        this.openAttackDecision('LookAtShields', attacker, Math.max(1, effect.value));
      } else if (effect.id === 'AttackTrigger_MaySearchToHand'
        && !this.attackDecisionWindowActive) {
        this.openAttackDecision('SearchToHand', attacker);
      } else if (effect.id === 'AttackTrigger_MayDestroyPowerAtMost'
        && !this.attackDecisionWindowActive
        && this.opponentOf(owner).battleZone.some(
          (creature) => this.currentPower(creature) <= effect.value,
        )) {
        this.openAttackDecision('DestroyPowerAtMost', attacker, effect.value);
      }
    }
  }

  private resolveUnblockedTriggers(attacker: CardInstance): void {
    const owner = attacker.owner;
    if (owner === null) {
      return;
    }
    for (const effect of attacker.card.effects) {
      if (effect.id === 'AttackTrigger_UntapAllOwnExceptSelf') {
        for (const creature of owner.battleZone) {
          if (creature !== attacker) {
            creature.isTapped = false;
          }
        }
      } else if (effect.id === 'AttackTrigger_UnblockedMayDestroy'
        && !this.attackDecisionWindowActive
        && this.player1.battleZone.length + this.player2.battleZone.length > 0) {
        this.openAttackDecision('DestroyCreature', attacker);
      }
    }
  }

  private resolveBlockedTriggers(attacker: CardInstance, defender: Player): void {
    if (attacker.card.effects.some((effect) => effect.id === 'BlockedTrigger_BreakOneShield')
      && defender.shieldCount > 0) {
      this.breakShields(defender, 1);
    }
  }

  private tapOpponentCreatureByCivilization(owner: Player, filter: string): void {
    const opponent = this.opponentOf(owner);
    const civilizations = filter.split(/,|\s+or\s+/i)
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0);
    const target = opponent.battleZone
      .filter((creature) =>
        civilizations.length === 0
        || civilizations.includes(creature.card.civilization.toLowerCase()))
      .reduce<CardInstance | null>((weakest, candidate) =>
        weakest === null || this.currentPower(candidate) < this.currentPower(weakest)
          ? candidate
          : weakest,
      null);
    if (target !== null) {
      target.isTapped = true;
    }
  }

  private validateOnPlayTarget(
    card: Card,
    actor: Player,
    target: CreatureTarget | undefined,
  ): void {
    if (target === undefined) {
      return;
    }
    for (const effect of card.effects.filter((item) => this.isOnPlayTargetEffect(item.id))) {
      this.resolveCreatureTarget(effect, actor, target);
    }
  }

  private validateSpellTargets(
    actor: Player,
    card: Card,
    targets: readonly CreatureTarget[],
  ): void {
    const targetEffects = card.effects.filter((effect) => this.isTargetedEffect(effect));
    if (targetEffects.length === 0 || targets.length === 0) {
      return;
    }
    if (targetEffects.length === 1 && targetEffects[0].id === 'Spell_ReturnUpToToHand') {
      if (targets.length > Math.max(1, targetEffects[0].value)) {
        throw new RuleViolationError(`'${card.name}' accepts at most ${Math.max(1, targetEffects[0].value)} targets.`);
      }
      for (const target of targets) {
        this.resolveCreatureTarget(targetEffects[0], actor, target);
      }
      return;
    }
    if (targetEffects.length !== 1 || targets.length !== 1) {
      throw new RuleViolationError(`'${card.name}' requires unsupported target selection.`);
    }
    this.resolveCreatureTarget(targetEffects[0], actor, targets[0]);
  }

  private resolveCreatureTarget(
    effect: Card['effects'][number],
    actor: Player,
    target: CreatureTarget,
  ): CardInstance | null {
    if (effect.target === 'None') {
      return null;
    }
    if (target.owner !== this.player1 && target.owner !== this.player2) {
      throw new RuleViolationError('The target does not belong to this game.');
    }
    if (!Number.isInteger(target.index)
      || target.index < 0
      || target.index >= target.owner.battleZone.length) {
      throw new RuleViolationError('The target index is out of range of the battle zone.');
    }
    const creature = target.owner.battleZone[target.index];
    if (!creature.card.isCreature) {
      throw new RuleViolationError(`'${creature.card.name}' is not a creature and cannot be targeted.`);
    }
    if (
      (effect.target === 'OwnCreature' && target.owner !== actor)
      || (effect.target === 'OpponentCreature' && target.owner === actor)
    ) {
      throw new RuleViolationError(`'${effect.id}' cannot target that creature.`);
    }
    if (effect.target !== 'AnyCreature'
      && effect.target !== 'OwnCreature'
      && effect.target !== 'OpponentCreature') {
      throw new RuleViolationError(`'${effect.id}' uses an unsupported target scope.`);
    }
    if (
      (effect.id === 'Spell_DestroyPowerAtMost' || effect.id === 'OnPlay_DestroyPowerAtMost')
      && this.currentPower(creature) > effect.value
    ) {
      throw new RuleViolationError(
        `'${creature.card.name}' has power greater than ${effect.value} and cannot be destroyed.`,
      );
    }
    if (
      effect.id === 'OnPlay_DestroyOwnCreature'
      && effect.value > 0
      && this.currentPower(creature) > effect.value
    ) {
      throw new RuleViolationError(
        `'${creature.card.name}' has power greater than ${effect.value} and cannot be destroyed.`,
      );
    }
    return creature;
  }

  private isTargetedEffect(effect: Card['effects'][number]): boolean {
    return effect.target !== 'None';
  }

  private isOnPlayTargetEffect(effectId: string): boolean {
    return [
      'OnPlay_TapCreature',
      'OnPlay_ReturnToHand',
      'OnPlay_DestroyPowerAtMost',
      'OnPlay_UntapOwnCreature',
      'OnPlay_DestroyOwnCreature',
      'OnPlay_DestroyAny',
    ].includes(effectId);
  }

  private applyTargetedEffect(effect: Card['effects'][number], target: CardInstance): void {
    switch (effect.id) {
      case 'Spell_DestroyPowerAtMost':
      case 'Spell_DestroyAny':
      case 'OnPlay_DestroyPowerAtMost':
      case 'OnPlay_DestroyAny':
      case 'OnPlay_DestroyOwnCreature':
        this.destroyCreature(target);
        break;
      case 'Spell_ReturnToHand':
      case 'OnPlay_ReturnToHand':
        this.returnToHand(target);
        break;
      case 'Spell_TapCreature':
      case 'OnPlay_TapCreature':
        target.isTapped = true;
        break;
      case 'Spell_UntapOwnCreature':
      case 'OnPlay_UntapOwnCreature':
        target.isTapped = false;
        break;
      case 'Spell_BoostPower':
        target.tempPower += effect.value;
        break;
    }
  }

  private returnToHand(target: CardInstance): void {
    const owner = target.owner;
    if (owner === null) {
      return;
    }
    owner.battleZone.splice(owner.battleZone.indexOf(target), 1);
    target.zone = 'Hand';
    target.isTapped = false;
    target.isSummoningSick = false;
    target.attackedThisTurn = false;
    owner.hand.push(target);
  }

  private moveGraveToHand(player: Player, count: number, filter: string): void {
    let moved = 0;
    for (let index = player.graveyard.length - 1; index >= 0 && moved < count; index -= 1) {
      const instance = player.graveyard[index];
      if (!this.cardMatches(instance.card, filter)) {
        continue;
      }
      player.graveyard.splice(index, 1);
      instance.zone = 'Hand';
      instance.isTapped = false;
      player.hand.push(instance);
      moved += 1;
    }
  }

  private moveManaToHand(player: Player, count: number): void {
    for (let index = 0; index < count && player.manaZone.length > 0; index += 1) {
      const instance = player.manaZone.shift()!;
      instance.zone = 'Hand';
      player.hand.push(instance);
    }
  }

  private moveGraveToMana(player: Player, count: number, filter: string): void {
    let moved = 0;
    for (let index = player.graveyard.length - 1; index >= 0 && moved < count; index -= 1) {
      const instance = player.graveyard[index];
      if (!this.cardMatches(instance.card, filter)) {
        continue;
      }
      player.graveyard.splice(index, 1);
      instance.zone = 'ManaZone';
      player.manaZone.push(instance);
      moved += 1;
    }
  }

  private moveManaToGrave(player: Player): void {
    const instance = player.manaZone.shift();
    if (instance === undefined) {
      return;
    }
    instance.zone = 'Graveyard';
    player.graveyard.push(instance);
  }

  private moveShieldToHand(player: Player): void {
    const shield = player.shields.shift();
    if (shield === undefined) {
      return;
    }
    const instance = new CardInstance(shield, player);
    instance.zone = 'Hand';
    player.hand.push(instance);
  }

  private moveShieldToGrave(player: Player): void {
    const shield = player.shields.shift();
    if (shield === undefined) {
      return;
    }
    const instance = new CardInstance(shield, player);
    instance.zone = 'Graveyard';
    player.graveyard.push(instance);
  }

  private searchDeckTo(player: Player, filter: string, toMana: boolean): void {
    const index = player.deck.findIndex((card) => this.cardMatches(card, filter));
    if (index >= 0) {
      const card = player.deck.splice(index, 1)[0];
      const instance = new CardInstance(card, player);
      instance.zone = toMana ? 'ManaZone' : 'Hand';
      if (toMana) {
        player.manaZone.push(instance);
      } else {
        player.hand.push(instance);
      }
    }
    this.shuffleDeck(player);
  }

  private searchStrongestToHand(player: Player): void {
    let bestIndex = -1;
    for (let index = 0; index < player.deck.length; index += 1) {
      if (bestIndex < 0 || player.deck[index].power > player.deck[bestIndex].power) {
        bestIndex = index;
      }
    }
    if (bestIndex >= 0) {
      const [card] = player.deck.splice(bestIndex, 1);
      const instance = new CardInstance(card, player);
      instance.zone = 'Hand';
      player.hand.push(instance);
    }
    this.shuffleDeck(player);
  }

  private opponentSacrificesCreature(player: Player): void {
    const victim = player.battleZone.reduce<CardInstance | null>((weakest, candidate) =>
      weakest === null || this.currentPower(candidate) < this.currentPower(weakest)
        ? candidate
        : weakest,
    null);
    if (victim !== null) {
      this.destroyCreature(victim);
    }
  }

  private discardRandom(player: Player, count: number): void {
    for (let index = 0; index < count && player.hand.length > 0; index += 1) {
      const value = this.random();
      if (!(value >= 0 && value < 1)) {
        throw new RangeError('Random source must return a value in the range [0, 1).');
      }
      const cardIndex = Math.floor(value * player.hand.length);
      const [instance] = player.hand.splice(cardIndex, 1);
      instance.zone = 'Graveyard';
      player.graveyard.push(instance);
    }
  }

  private discardEntireHand(player: Player): void {
    for (const instance of player.hand.splice(0)) {
      instance.zone = 'Graveyard';
      player.graveyard.push(instance);
    }
  }

  private cardMatches(card: Card, filter: string): boolean {
    const value = filter.trim();
    if (value.length === 0) {
      return true;
    }
    const creatureSuffix = ' creature';
    if (value.toLowerCase().endsWith(creatureSuffix)) {
      const civilization = value.slice(0, -creatureSuffix.length).trim();
      if (card.isCreature && card.civilization.toLowerCase() === civilization.toLowerCase()) {
        return true;
      }
    }
    const filterLower = value.toLowerCase();
    const cardTypeLower = card.cardType.toLowerCase();
    const raceLower = card.race.toLowerCase();
    return cardTypeLower.includes(filterLower)
      || filterLower.includes(cardTypeLower)
      || card.name.toLowerCase().includes(filterLower)
      || (raceLower.length > 0
        && (raceLower.includes(filterLower) || filterLower.includes(raceLower)));
  }

  private chargeTopOfDeck(player: Player): void {
    const topCard = player.deck.shift();
    if (topCard === undefined) {
      return;
    }
    const instance = new CardInstance(topCard, player);
    instance.zone = 'ManaZone';
    player.manaZone.push(instance);
  }

  private currentPower(creature: CardInstance): number {
    const owner = creature.owner;
    const auraPower = [this.player1, this.player2]
      .flatMap((player) => player.battleZone)
      .filter((other) => other !== creature)
      .flatMap((other) => other.card.effects
        .filter((effect) => effect.id === 'StaticPower_AuraRace'
          && this.raceMatches(creature.card.race, effect.data)))
      .reduce((power, effect) => power + effect.value, 0);
    const staticPower = creature.card.effects.reduce((power, effect) => {
      if (effect.id === 'StaticPower_AlwaysBoost') {
        return power + effect.value;
      }
      if (effect.id === 'StaticPower_AlwaysPerOtherCreature' && owner !== null) {
        const matchingCreatures = owner.battleZone.filter((other) =>
          other !== creature
          && (effect.data.trim().length === 0 || this.raceMatches(other.card.race, effect.data)));
        return power + matchingCreatures.length * effect.value;
      }
      if (effect.id === 'StaticPower_AlwaysWhileHaveRace'
        && owner !== null
        && effect.data.trim().length > 0
        && owner.battleZone.some((other) => this.raceMatches(other.card.race, effect.data))) {
        return power + effect.value;
      }
      return power;
    }, 0);

    return creature.card.power + creature.tempPower + auraPower + staticPower;
  }

  private attackPowerBoost(creature: CardInstance): number {
    const owner = creature.owner;
    return creature.tempAttackPower + creature.card.effects.reduce((power, effect) => {
      if (effect.id === 'PowerAttacker_AttackBoost') {
        return power + effect.value;
      }
      if (effect.id === 'StaticPower_AttackPerGraveyardCiv'
        && owner !== null
        && effect.data.trim().length > 0) {
        const matchingCards = owner.graveyard.filter((instance) =>
          this.civilizationMatches(instance.card.civilization, effect.data));
        return power + matchingCards.length * effect.value;
      }
      if (effect.id === 'StaticPower_AttackPerOtherCreature' && owner !== null) {
        const matchingCreatures = owner.battleZone.filter((other) =>
          other !== creature
          && (effect.data.trim().length === 0 || this.raceMatches(other.card.race, effect.data)));
        return power + matchingCreatures.length * effect.value;
      }
      if (effect.id === 'StaticPower_AttackWhileHaveRace'
        && owner !== null
        && effect.data.trim().length > 0
        && owner.battleZone.some((other) => this.raceMatches(other.card.race, effect.data))) {
        return power + effect.value;
      }
      return power;
    }, 0);
  }

  private raceMatches(race: string, filter: string): boolean {
    return filter.trim().length === 0 || race.toLowerCase().includes(filter.toLowerCase());
  }

  private civilizationMatches(civilization: string, filter: string): boolean {
    return filter.trim().length === 0 || civilization.toLowerCase() === filter.toLowerCase();
  }

  private opponentOf(player: Player): Player {
    return player === this.player1 ? this.player2 : this.player1;
  }

  private hasSpeedAttackerAura(player: Player): boolean {
    return player.battleZone.some((creature) =>
      creature.card.effects.some((effect) => effect.id === 'StaticTurbo_SpeedAttackerAll'));
  }

  private entersUntapped(player: Player, card: Card): boolean {
    return card.hasKeyword('SpeedAttacker') || this.hasSpeedAttackerAura(player);
  }

  private breakerCount(attacker: CardInstance): number {
    let count = attacker.hasKeywordNow('TripleBreaker')
      ? 3
      : attacker.hasKeywordNow('DoubleBreaker') ? 2 : 1;
    const owner = attacker.owner;
    if (owner === null) {
      return count;
    }
    for (const effect of attacker.card.effects) {
      if (effect.id !== 'Breaker_PerOtherRace') {
        continue;
      }
      const race = effect.data.trim().length === 0 ? attacker.card.race : effect.data;
      count += owner.battleZone.filter((other) =>
        other !== attacker && this.raceMatches(other.card.race, race)).length;
    }
    return count;
  }

  private drawToHand(player: Player, amount: number): void {
    for (let index = 0; index < amount && player.deck.length > 0; index += 1) {
      const card = player.deck.shift()!;
      const instance = new CardInstance(card, player);
      instance.zone = 'Hand';
      player.hand.push(instance);
    }
  }

  private checkDeckOut(player: Player): void {
    if (player.deck.length === 0 && this.winner === null) {
      this.winner = player === this.player1 ? this.player2 : this.player1;
    }
  }

  private requireHandCard(player: Player, handIndex: number): void {
    if (!Number.isInteger(handIndex) || handIndex < 0 || handIndex >= player.hand.length) {
      throw new RuleViolationError('The hand index is out of range.');
    }
  }

  private ensureTurnPhase(required: GamePhase): void {
    if (this.attackDecisionWindowActive) {
      throw new RuleViolationError('Resolve or decline the pending attack choice before taking another action.');
    }
    if (this.phase !== required) {
      throw new RuleViolationError(
        `This action is only allowed during ${required}. Current phase: ${this.phase}.`,
      );
    }
    this.ensureGameIsRunning();
  }

  private ensureGameIsRunning(): void {
    if (this.isGameOver) {
      throw new RuleViolationError('The game is already over.');
    }
  }

  private shuffleDeck(player: Player): void {
    for (let index = player.deck.length - 1; index > 0; index -= 1) {
      const value = this.random();
      if (!(value >= 0 && value < 1)) {
        throw new RangeError('Random source must return a value in the range [0, 1).');
      }
      const swapIndex = Math.floor(value * (index + 1));
      [player.deck[index], player.deck[swapIndex]] = [player.deck[swapIndex], player.deck[index]];
    }
  }
}
