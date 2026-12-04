import { useEffect, useRef } from "react";
import { typingEffectPainters } from "./effects";
import { isTypingEffect, type TypingEffectName, type TypingEffectPainter } from "./painter";

interface TypingEffectEngine {
  pulse: () => void;
  stop: () => void;
}

/**
 * Value-driven feedback drawn behind a message composer's toolbar controls. The app root names the
 * effect in `data-typing-effect`, read at each change so a new choice applies to the next keystroke.
 */
export function TypingEffect({ value }: { value: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<TypingEffectEngine>(null);
  const previousValue = useRef(value);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const engine = createEngine(canvas);
    engineRef.current = engine;

    return () => {
      engineRef.current = null;
      engine.stop();
    };
  }, []);

  useEffect(() => {
    if (previousValue.current === value) return;
    previousValue.current = value;
    engineRef.current?.pulse();
  }, [value]);

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      <canvas ref={canvasRef} className="size-full" />
    </div>
  );
}

function createEngine(canvas: HTMLCanvasElement): TypingEffectEngine {
  const context = canvas.getContext("2d");
  if (!context) {
    return {
      pulse() {},
      stop() {},
    };
  }
  const initialSize = canvas.getBoundingClientRect();
  let width = initialSize.width;
  let height = initialSize.height;
  let sizeChanged = true;
  let frame = 0;
  let previousTime = 0;
  let ink = "";
  let effect: TypingEffectName | undefined;
  let painter: TypingEffectPainter | undefined;

  const resizeObserver =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(([entry]) => {
          if (!entry) return;
          width = entry.contentRect.width;
          height = entry.contentRect.height;
          sizeChanged = true;
        });
  resizeObserver?.observe(canvas);

  function synchronizeSize(target: CanvasRenderingContext2D) {
    if (!sizeChanged) return;
    sizeChanged = false;

    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    target.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  const tick = (now: number) => {
    const elapsed = Math.min(0.05, (now - previousTime) / 1000);
    previousTime = now;
    const running = painter?.advance(elapsed) ?? false;

    synchronizeSize(context);
    context.clearRect(0, 0, width, height);
    context.globalAlpha = 1;
    painter?.paint(context, width, height, ink);

    frame = running ? requestAnimationFrame(tick) : 0;
  };

  return {
    pulse() {
      const chosen = chosenEffect();
      if (chosen === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      if (chosen !== effect) {
        effect = chosen;
        painter = typingEffectPainters[chosen]();
      }
      ink = getComputedStyle(canvas).getPropertyValue("--accent").trim();
      painter!.pulse(caretOrigin(canvas));

      if (frame === 0) {
        previousTime = performance.now();
        frame = requestAnimationFrame(tick);
      }
    },
    stop() {
      resizeObserver?.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}

function chosenEffect(): TypingEffectName {
  const chosen = document.documentElement.dataset.typingEffect;
  return isTypingEffect(chosen) ? chosen : "ink";
}

/** Where the caret sits across the toolbar, 0 to 1, when it's in this canvas's composer. */
function caretOrigin(canvas: HTMLCanvasElement): number | undefined {
  const selection = document.getSelection();
  const composer = canvas.closest("form");
  if (!selection?.rangeCount || !composer?.contains(selection.focusNode)) return undefined;
  const caret = selection.getRangeAt(0).getClientRects()[0];
  const bounds = canvas.getBoundingClientRect();
  if (!caret || bounds.width === 0) return undefined;
  return Math.min(1, Math.max(0, (caret.left - bounds.left) / bounds.width));
}
