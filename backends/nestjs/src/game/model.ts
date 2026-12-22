import { CardRuleEffect } from './card-rules';

export const civilizations = [
  'Light',
  'Water',
  'Darkness',
  'Fire',
  'Nature',
  'Zero',
] as const;

export type Civilization = (typeof civilizations)[number];
export type CardType = 'Creature' | 'Spell' | 'EvolutionCreature';
export type GamePhase = 'Untap' | 'Draw' | 'Main' | 'End';
export type AttackDecisionKind =
  | 'LookAtShields'
  | 'SearchToHand'
  | 'DestroyCreature'
  | 'DestroyPowerAtMost';
export type Zone =
  | 'Deck'
  | 'Hand'
  | 'ManaZone'
  | 'BattleZone'
  | 'Graveyard'
  | 'Shields'
  | 'ShieldZone'
  | 'Underneath';

export type Keyword =
  | 'Blocker'
  | 'ShieldTrigger'
  | 'DoubleBreaker'
  | 'TripleBreaker'
  | 'SpeedAttacker'
  | 'Slayer'
  | 'PowerAttacker'
  | 'Unblockable'
  | 'CannotAttackPlayers'
  | 'CannotAttackCreatures'
  | 'CanAttackUntappedCreatures'
  | 'CannotBeAttacked'
  | 'AttacksEachTurn'
  | 'Charger'
  | 'Survivor'
  | 'Stealth'
  | 'SummonRequiresSpellCast'
  | 'CannotAttackOutnumbered';

export interface CardData {
  id: string;
  name: string;
  civilization: Civilization;
  cardType: CardType;
  manaCost: number;
  power?: number;
  race?: string;
  keywords?: readonly Keyword[];
  effects?: readonly CardRuleEffect[];
  evolutionOf?: string;
  tapAbilities?: readonly CardRuleEffect[];
  crewCivilization?: string | null;
}

export class Card {
  readonly id: string;
  readonly name: string;
  readonly civilization: Civilization;
  readonly cardType: CardType;
  readonly manaCost: number;
  readonly power: number;
  readonly race: string;
  readonly keywords: ReadonlySet<Keyword>;
  readonly effects: readonly CardRuleEffect[];
  readonly evolutionOf: string;
  readonly tapAbilities: readonly CardRuleEffect[];
  readonly crewCivilization: string | null;

  constructor(data: CardData) {
    if (!Number.isInteger(data.manaCost) || data.manaCost < 0) {
      throw new RangeError('Card mana cost must be a non-negative integer.');
    }

    this.id = data.id;
    this.name = data.name;
    this.civilization = data.civilization;
    this.cardType = data.cardType;
    this.manaCost = data.manaCost;
    this.power = data.power ?? 0;
    this.race = data.race ?? '';
    this.keywords = new Set(data.keywords ?? []);
    this.effects = [...(data.effects ?? [])];
    this.evolutionOf = data.evolutionOf ?? '';
    this.tapAbilities = [...(data.tapAbilities ?? [])];
    this.crewCivilization = data.crewCivilization ?? null;
  }

  get isCreature(): boolean {
    return this.cardType === 'Creature' || this.cardType === 'EvolutionCreature';
  }

  get isEvolution(): boolean {
    return this.cardType === 'EvolutionCreature' && this.evolutionOf.trim().length > 0;
  }

  get hasTapAbility(): boolean {
    return this.tapAbilities.length > 0;
  }

  get hasCrew(): boolean {
    return this.crewCivilization !== null && this.crewCivilization.trim().length > 0;
  }

  get breakerCount(): number {
    if (this.hasKeyword('TripleBreaker')) {
      return 3;
    }
    return this.hasKeyword('DoubleBreaker') ? 2 : 1;
  }

  hasKeyword(keyword: Keyword): boolean {
    return this.keywords.has(keyword);
  }
}

export class CardInstance {
  zone: Zone = 'Deck';
  isTapped = false;
  isSummoningSick = false;
  attackedThisTurn = false;
  tempPower = 0;
  tempAttackPower = 0;
  readonly tempKeywords = new Set<Keyword>();
  readonly underneath: CardInstance[] = [];

  constructor(
    readonly card: Card,
    public owner: Player | null = null,
  ) {}

  hasKeywordNow(keyword: Keyword): boolean {
    return this.card.hasKeyword(keyword) || this.tempKeywords.has(keyword);
  }

  gainKeywordUntilEndOfTurn(keyword: Keyword): void {
    this.tempKeywords.add(keyword);
  }

  clearEndOfTurnKeywords(): void {
    this.tempKeywords.clear();
  }

  tap(): void {
    this.isTapped = true;
  }

  untap(): void {
    this.isTapped = false;
  }
}

export class Player {
  readonly deck: Card[];
  readonly hand: CardInstance[] = [];
  readonly manaZone: CardInstance[] = [];
  readonly battleZone: CardInstance[] = [];
  readonly graveyard: CardInstance[] = [];
  readonly shields: Card[] = [];
  hasLost = false;

  constructor(
    readonly name: string,
    deck: readonly Card[],
  ) {
    this.deck = [...deck];
  }

  get shieldCount(): number {
    return this.shields.length;
  }

  get totalMana(): number {
    return this.manaZone.length;
  }

  get tappedMana(): CardInstance[] {
    return this.manaZone.filter((mana) => mana.isTapped);
  }

  get untappedMana(): CardInstance[] {
    return this.manaZone.filter((mana) => !mana.isTapped);
  }
}
