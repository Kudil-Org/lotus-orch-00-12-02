// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

/** Follow the latest conversation turn, not the bottom of unrelated live cards. */
export function latestTurnScrollTop(input: {
  turnTop: number; responseBottom: number; viewportHeight: number; scrollHeight: number; padding?: number;
}):number {
  const {turnTop,responseBottom,viewportHeight,scrollHeight,padding=14}=input;
  const target=Math.max(turnTop-padding,responseBottom-viewportHeight+padding,0);
  return Math.min(target,Math.max(0,scrollHeight-viewportHeight));
}
