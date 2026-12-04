/** How a composer answers typing. Ink is the original; off draws nothing. */
export const TYPING_EFFECTS = ["ink", "sparks", "neon", "comet", "off"] as const;
export type TypingEffectName = (typeof TYPING_EFFECTS)[number];

export interface TypingEffectPainter {
  /** Starts the effect of one change, at `origin` across the toolbar (0 to 1) when the caret's place is known. */
  pulse: (origin?: number) => void;
  /** Advances the effect and reports whether the engine should request another frame. */
  advance: (elapsed: number) => boolean;
  paint: (context: CanvasRenderingContext2D, width: number, height: number, ink: string) => void;
}

export function isTypingEffect(value: unknown): value is TypingEffectName {
  return TYPING_EFFECTS.includes(value as TypingEffectName);
}

/** A spot that wanders across the toolbar from change to change, for when the caret's is unknown. */
export function createDrift(): () => number {
  let drift = 0;
  return () => {
    drift += 0.014;
    return ((Math.sin(drift * 7.3) + 1) / 2) * 0.7 + 0.15;
  };
}
