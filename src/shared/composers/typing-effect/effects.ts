import { createCometPainter } from "./comet";
import { createInkSplatterPainter } from "./ink";
import { createNeonPainter } from "./neon";
import type { TypingEffectName, TypingEffectPainter } from "./painter";
import { createSparksPainter } from "./sparks";

/** Each drawn effect's painter. A new effect adds its name to `TYPING_EFFECTS` and its painter here. */
export const typingEffectPainters: Record<
  Exclude<TypingEffectName, "off">,
  () => TypingEffectPainter
> = {
  ink: createInkSplatterPainter,
  sparks: createSparksPainter,
  neon: createNeonPainter,
  comet: createCometPainter,
};
