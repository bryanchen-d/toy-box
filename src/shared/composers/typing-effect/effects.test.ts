import { describe, expect, test } from "bun:test";
import { typingEffectPainters } from "./effects";
import type { TypingEffectPainter } from "./painter";

function settle(painter: TypingEffectPainter): number {
  for (let frame = 1; frame <= 180; frame += 1) {
    if (!painter.advance(1 / 60)) return frame;
  }

  return Number.POSITIVE_INFINITY;
}

describe.each(Object.entries(typingEffectPainters))("%s painter", (_name, createPainter) => {
  test("starts settled and settles after a pulse, with or without the caret's place", () => {
    for (const origin of [undefined, 0, 0.5, 1]) {
      const painter = createPainter();
      expect(painter.advance(1 / 60)).toBe(false);

      painter.pulse(origin);
      expect(painter.advance(1 / 60)).toBe(true);
      expect(settle(painter)).toBeLessThan(180);
    }
  });

  test("settles after sustained input", () => {
    const painter = createPainter();

    for (let pulse = 0; pulse < 500; pulse += 1) {
      painter.pulse((pulse % 10) / 10);
      painter.advance(1 / 60);
    }

    expect(settle(painter)).toBeLessThan(180);
  });

  test("bounds each frame's drawing during sustained input", () => {
    const painter = createPainter();
    const recording = recordingContext();

    for (let pulse = 0; pulse < 400; pulse += 1) painter.pulse();
    painter.advance(1 / 60);
    painter.paint(recording.context, 320, 40, "#facc15");

    expect(recording.calls()).toBeGreaterThan(0);
    expect(recording.calls()).toBeLessThanOrEqual(1000);
  });
});

/** A canvas context that accepts any drawing and counts the calls. */
function recordingContext() {
  let calls = 0;
  const gradient = { addColorStop: () => {} };
  const state: Record<PropertyKey, unknown> = {};
  const context = new Proxy(state, {
    get: (target, property) =>
      property in target
        ? target[property]
        : () => {
            calls += 1;
            return gradient;
          },
    set: (target, property, value) => {
      target[property] = value;
      return true;
    },
  });
  return { context: context as unknown as CanvasRenderingContext2D, calls: () => calls };
}
