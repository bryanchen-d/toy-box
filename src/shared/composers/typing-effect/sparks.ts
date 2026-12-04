import { createDrift, type TypingEffectPainter } from "./painter";

const MAX_BOLTS = 10;
const MAX_EMBERS = 40;
const VERTICES = 7;
const FLICKER_SECONDS = 0.045;
const GRAVITY = 150;

interface Bolt {
  origin: number;
  lean: number;
  jitter: number[];
  age: number;
  lifespan: number;
  flicker: number;
  strength: number;
}

interface Ember {
  origin: number;
  offsetX: number;
  offsetY: number;
  velocityX: number;
  velocityY: number;
  age: number;
  lifespan: number;
}

/**
 * Electric arcs that crackle from the composer's bottom edge up toward the caret, shedding embers
 * where they strike. Typing faster runs hotter: brighter, longer arcs and more embers.
 */
export function createSparksPainter(): TypingEffectPainter {
  const bolts: Bolt[] = [];
  const embers: Ember[] = [];
  const drift = createDrift();
  let heat = 0;

  return {
    pulse(origin = drift()) {
      heat = Math.min(1, heat + 0.18);
      const lean = (Math.random() - 0.5) * 28;
      bolts.push({
        origin,
        lean,
        jitter: jag(),
        age: 0,
        lifespan: 0.16 + Math.random() * 0.1 + heat * 0.08,
        flicker: FLICKER_SECONDS,
        strength: 0.55 + heat * 0.45,
      });

      const count = 1 + Math.round(heat * 2);
      for (let index = 0; index < count; index += 1) {
        embers.push({
          origin,
          offsetX: lean,
          offsetY: 0,
          velocityX: (Math.random() - 0.5) * 90,
          velocityY: -20 - Math.random() * 50,
          age: 0,
          lifespan: 0.35 + Math.random() * 0.35,
        });
      }

      if (bolts.length > MAX_BOLTS) bolts.splice(0, bolts.length - MAX_BOLTS);
      if (embers.length > MAX_EMBERS) embers.splice(0, embers.length - MAX_EMBERS);
    },
    advance(elapsed) {
      heat = Math.max(0, heat - elapsed * 1.4);

      for (let index = bolts.length - 1; index >= 0; index -= 1) {
        const bolt = bolts[index]!;
        bolt.age += elapsed;
        if (bolt.age >= bolt.lifespan) {
          bolts.splice(index, 1);
          continue;
        }
        bolt.flicker -= elapsed;
        if (bolt.flicker <= 0) {
          bolt.jitter = jag();
          bolt.flicker = FLICKER_SECONDS;
        }
      }

      for (let index = embers.length - 1; index >= 0; index -= 1) {
        const ember = embers[index]!;
        ember.age += elapsed;
        if (ember.age >= ember.lifespan) {
          embers.splice(index, 1);
          continue;
        }
        ember.velocityY += GRAVITY * elapsed;
        ember.offsetX += ember.velocityX * elapsed;
        ember.offsetY += ember.velocityY * elapsed;
      }

      return bolts.length > 0 || embers.length > 0;
    },
    paint(context, width, height, ink) {
      const bottom = height - 1;
      const top = 2;
      context.save();
      context.globalCompositeOperation = "lighter";
      context.lineCap = "round";
      context.lineJoin = "round";

      for (const bolt of bolts) {
        const fade = (1 - bolt.age / bolt.lifespan) * bolt.strength;
        const x = bolt.origin * width;
        context.beginPath();
        for (let index = 0; index < VERTICES; index += 1) {
          const along = index / (VERTICES - 1);
          const pointX = x + bolt.lean * along + bolt.jitter[index]! * 7;
          const pointY = bottom - along * (bottom - top);
          if (index === 0) context.moveTo(pointX, pointY);
          else context.lineTo(pointX, pointY);
        }
        context.shadowColor = ink;
        context.shadowBlur = 14;
        context.globalAlpha = 0.85 * fade;
        context.strokeStyle = ink;
        context.lineWidth = 2.6;
        context.stroke();
        context.shadowBlur = 0;
        context.globalAlpha = fade;
        context.strokeStyle = "#ffffff";
        context.lineWidth = 1;
        context.stroke();
      }

      context.shadowColor = ink;
      context.shadowBlur = 6;
      context.fillStyle = ink;
      for (const ember of embers) {
        const progress = ember.age / ember.lifespan;
        context.globalAlpha = 0.9 * (1 - progress) ** 1.4;
        context.beginPath();
        context.arc(
          ember.origin * width + ember.offsetX,
          top + ember.offsetY,
          1.3 * (1 - progress * 0.5),
          0,
          Math.PI * 2,
        );
        context.fill();
      }

      context.restore();
    },
  };
}

/** A fresh zigzag whose ends stay put, so each arc stays anchored to the edge and the caret. */
function jag(): number[] {
  return Array.from({ length: VERTICES }, (_, index) =>
    index === 0 || index === VERTICES - 1 ? 0 : Math.random() * 2 - 1,
  );
}
