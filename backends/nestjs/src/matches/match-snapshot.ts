import type { DuelGameSnapshot } from '../game/snapshot';
import type { DuelSide, PendingBlockState } from '../game/game-state';

export const matchSnapshotVersion = 2;

export interface MatchSnapshot {
  version: number;
  game: DuelGameSnapshot;
  roundId: string;
  roundNumber: number;
  processedActionKeys: string[];
  pendingBlock: PendingBlockState | null;
  rematchRequestedSides: DuelSide[];
}
