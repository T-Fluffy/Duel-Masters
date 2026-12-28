import type { DuelGameSnapshot } from '../game/snapshot';
import type { DuelSide, MatchCardState, PendingBlockState } from '../game/game-state';

export const matchSnapshotVersion = 2;

export interface MatchSnapshot {
  version: number;
  game: DuelGameSnapshot;
  roundId: string;
  roundNumber: number;
  processedActionKeys: string[];
  processedActionResults?: [string, { kind: 'ShieldPeek'; card: MatchCardState }][];
  pendingBlock: PendingBlockState | null;
  rematchRequestedSides: DuelSide[];
}
