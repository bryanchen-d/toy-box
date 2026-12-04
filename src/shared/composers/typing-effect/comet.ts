import { createDrift, type TypingEffectPainter } from "./painter";

const MAX_COMETS = 12;
const TRAIL_POINTS = 16;
const HEAD_RADIUS = 9;

interface Comet {
  position: number;
  direction: 1 | -1;
  speed: number;
  age: number;
  lifespan: number;
  trail: number[];
}

/**
 * Each change launches a streak of light from where you type that races along the composer's
 * bottom edge, alternating direction and leaving a fading trail.
 */
export function createCometPainter(): TypingEffectPainter {
  const comets: Comet[] = [];
  const drift = createDrift();
  let direction: 1 | -1 = 1;

  return {
    pulse(origin = drift()) {
      direction = direction === 1 ? -1 : 1;
      comets.push({
        position: origin,
        direction,
        speed: 0.7 + Math.random() * 0.5,
        age: 0,
        lifespan: 0.5 + Math.random() * 0.25,
        trail: [origin],
      });
      if (comets.length > MAX_COMETS) comets.splice(0, comets.length - MAX_COMETS);
    },
    advance(elapsed) {
      for (let index = comets.length - 1; index >= 0; index -= 1) {
        const comet = comets[index]!;
        comet.age += elapsed;
        if (comet.age >= comet.lifespan) {
          comets.splice(index, 1);
          continue;
        }
        comet.position += comet.direction * comet.speed * elapsed;
        comet.trail.push(comet.position);
        if (comet.trail.length > TRAIL_POINTS) comet.trail.shift();
      }
      return comets.length > 0;
    },
    paint(context, width, height, ink) {
      const y = height - 2;
      context.save();
      context.globalCompositeOperation = "lighter";
      // Square ends meet without overlapping, so a trail doesn't bead where its segments join.
      context.lineCap = "butt";

      for (const comet of comets) {
        const fade = 1 - comet.age / comet.lifespan;
        const { trail } = comet;
        context.strokeStyle = ink;
        for (let index = 1; index < trail.length; index += 1) {
          const along = index / (trail.length - 1);
          context.globalAlpha = fade * along * 0.8;
          context.lineWidth = 0.6 + 2.4 * along;
          context.beginPath();
          context.moveTo(trail[index - 1]! * width, y);
          context.lineTo(trail[index]! * width, y);
          context.stroke();
        }

        const x = comet.position * width;
        const head = context.createRadialGradient(x, y, 0, x, y, HEAD_RADIUS);
        head.addColorStop(0, "#ffffff");
        head.addColorStop(0.35, ink);
        head.addColorStop(1, "transparent");
        context.globalAlpha = fade;
        context.fillStyle = head;
        context.fillRect(x - HEAD_RADIUS, y - HEAD_RADIUS, HEAD_RADIUS * 2, HEAD_RADIUS * 2);
      }

      context.restore();
    },
  };
}
