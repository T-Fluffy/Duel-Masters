import type { AttackDecisionKind, CardData, GamePhase, Keyword, Zone } from './model';
import type { SnapshotRandomState } from './snapshot-random';

export const gameSnapshotVersion = 1;

export interface DuelGameSnapshot {
  version: number;
  cards: SnapshotCard[];
  instances: SnapshotInstance[];
  players: SnapshotPlayer[];
  activeIndex: number;
  phase: GamePhase;
  turnNumber: number;
  manaChargedThisTurn: boolean;
  hasAttackedThisTurn: boolean;
  castSpellThisTurn: boolean;
  winnerIndex: number | null;
  randomState: SnapshotRandomState;
  pendingShieldTriggerIds: string[];
  shieldTriggerOwnerIndex: number | null;
  attackDecision: SnapshotAttackDecision | null;
  attackContinuation: SnapshotAttackContinuation | null;
}

export interface SnapshotCard extends CardData {
  key: string;
}

export interface SnapshotPlayer {
  name: string;
  deckCardKeys: string[];
  shieldCardKeys: string[];
  handInstanceIds: string[];
  manaInstanceIds: string[];
  battleInstanceIds: string[];
  graveyardInstanceIds: string[];
  hasLost: boolean;
}

export interface SnapshotInstance {
  id: string;
  cardKey: string;
  ownerIndex: number | null;
  zone: Zone;
  isTapped: boolean;
  isSummoningSick: boolean;
  attackedThisTurn: boolean;
  tempPower: number;
  tempAttackPower: number;
  tempKeywords: Keyword[];
  underneathIds: string[];
}

export interface SnapshotAttackDecision {
  kind: AttackDecisionKind;
  sourceId: string;
  value: number;
  targetIds: string[];
}

export type SnapshotAttackContinuation =
  | { kind: 'PlayerAttack'; attackerId: string; blockerId: string | null }
  | { kind: 'CreatureAttack'; attackerId: string; targetId: string };
