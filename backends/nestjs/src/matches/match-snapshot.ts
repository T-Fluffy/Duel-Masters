import type { DuelGameSnapshot } from '../game/snapshot';
import type { PendingBlockState } from '../game/game-state';

export const matchSnapshotVersion = 1;

export interface MatchSnapshot {
  version: number;
  game: DuelGameSnapshot;
  roundId: string;
  roundNumber: number;
  processedActionKeys: string[];
  pendingBlock: PendingBlockState | null;
}
