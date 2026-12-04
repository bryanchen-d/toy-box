import { createDrift, type TypingEffectPainter } from "./painter";

const BINS = 96;
// Light added by one change spreads this far across the toolbar, as a share of its width.
const SPREAD = 0.03;
const DIFFUSION = 5;
const DECAY = 1.8;
const CEILING = 1.6;
const SETTLED = 0.015;

/**
 * A neon tube along the composer's bottom edge. Each change lights it where you type; the light
 * spreads sideways and dims when you pause, so steady typing keeps it humming.
 */
export function createNeonPainter(): TypingEffectPainter {
  let energy = new Float64Array(BINS);
  let next = new Float64Array(BINS);
  const drift = createDrift();

  return {
    pulse(origin = drift()) {
      for (let index = 0; index < BINS; index += 1) {
        const distance = (index + 0.5) / BINS - origin;
        const added = 0.6 * Math.exp(-(distance * distance) / (2 * SPREAD * SPREAD));
        energy[index] = Math.min(CEILING, energy[index]! + added);
      }
    },
    advance(elapsed) {
      const keep = Math.exp(-DECAY * elapsed);
      // Explicit diffusion stays stable while each step moves less than half of a bin's light.
      const rate = Math.min(0.45, DIFFUSION * elapsed);
      let peak = 0;
      for (let index = 0; index < BINS; index += 1) {
        const here = energy[index]!;
        const left = energy[Math.max(0, index - 1)]!;
        const right = energy[Math.min(BINS - 1, index + 1)]!;
        const value = (here + rate * (left + right - 2 * here)) * keep;
        next[index] = value < SETTLED / 4 ? 0 : value;
        peak = Math.max(peak, next[index]!);
      }
      [energy, next] = [next, energy];
      return peak > SETTLED;
    },
    paint(context, width, height, ink) {
      const step = width / BINS;
      const base = height - 1.5;
      context.save();
      context.globalCompositeOperation = "lighter";

      for (let index = 0; index < BINS; index += 1) {
        const value = Math.min(1, energy[index]!);
        if (value < SETTLED) continue;
        const rise = 6 + 22 * value;
        // Whole-pixel columns, since additive blending would brighten any overlap into a stripe.
        const left = Math.round(index * step);
        const right = Math.round((index + 1) * step);
        const halo = context.createLinearGradient(0, base, 0, base - rise);
        halo.addColorStop(0, ink);
        halo.addColorStop(1, "transparent");
        context.globalAlpha = 0.35 * value;
        context.fillStyle = halo;
        context.fillRect(left, base - rise, right - left, rise + 1.5);
      }

      // Square ends meet without overlapping, so the tube doesn't bead where segments join.
      context.lineCap = "butt";
      for (let index = 0; index < BINS - 1; index += 1) {
        const value = Math.min(1, (energy[index]! + energy[index + 1]!) / 2);
        if (value < SETTLED) continue;
        const from = (index + 0.5) * step;
        const to = (index + 1.5) * step;
        context.beginPath();
        context.moveTo(from, base);
        context.lineTo(to, base);
        context.globalAlpha = value;
        context.strokeStyle = ink;
        context.lineWidth = 2.2;
        context.stroke();
        context.globalAlpha = value * value;
        context.strokeStyle = "#ffffff";
        context.lineWidth = 0.9;
        context.stroke();
      }

      context.restore();
    },
  };
}
