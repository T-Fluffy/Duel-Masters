export const defaultEloRating = 1000;
export const eloKFactor = 32;

export function expectedEloScore(selfRating: number, opponentRating: number): number {
  return 1 / (1 + 10 ** ((opponentRating - selfRating) / 400));
}

export function applyEloRating(
  winnerRating: number,
  loserRating: number,
): { winner: number; loser: number } {
  return {
    winner: winnerRating + roundToEven(eloKFactor * (1 - expectedEloScore(winnerRating, loserRating))),
    loser: loserRating + roundToEven(eloKFactor * (0 - expectedEloScore(loserRating, winnerRating))),
  };
}

function roundToEven(value: number): number {
  const lower = Math.floor(value);
  const fraction = value - lower;
  if (fraction < 0.5) {
    return lower;
  }
  if (fraction > 0.5) {
    return lower + 1;
  }
  return lower % 2 === 0 ? lower : lower + 1;
}
