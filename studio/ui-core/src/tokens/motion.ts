/**
 * Hybrid motion tokens for KB Labs Studio.
 * Pairs Linear/Raycast instrument precision (80–200ms, crisp press feedback,
 * instant route switches) with soft Apple tactile spring/sheet curves.
 */
export const motionDuration = {
  instant: '80ms',
  fast: '140ms',
  normal: '200ms',
  slow: '280ms',
} as const;

export const motionEase = {
  out: 'cubic-bezier(0.16, 1, 0.3, 1)',
  in: 'cubic-bezier(0.4, 0, 1, 1)',
  standard: 'cubic-bezier(0.2, 0, 0, 1)',
  spring: 'cubic-bezier(0.22, 1.12, 0.36, 1)',
  sheet: 'cubic-bezier(0.32, 0.72, 0, 1)',
} as const;

export type MotionDurationToken = keyof typeof motionDuration;
export type MotionEaseToken = keyof typeof motionEase;
