/*
 * Procedural model sigils (UI-UX-DIRECTION.md §2): concentric orbit rings, a
 * radial tick pattern and a central mark, all derived from the model's slug.
 * Each provider family shares a ring motif; the ticks, mark and hue are
 * model-specific. Abstract by design: no logos, faces or robots.
 */

export interface SigilSpec {
  hue: number;
  /** Ring motif shared by a family. */
  rings: { r: number; dash: string | null; width: number }[];
  ticks: { angle: number; inner: number; outer: number }[];
  mark: { sides: number; radius: number; rotation: number; inset: number };
  /** CSS color for the model's narrow-band spectral hue. */
  color: string;
  dim: string;
}

/** FNV-1a: small, stable, good enough to spread slugs. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function rng(seed: number): () => number {
  let a = seed || 1;
  return () => {
    a ^= a << 13;
    a ^= a >>> 17;
    a ^= a << 5;
    return ((a >>> 0) % 1_000_000) / 1_000_000;
  };
}

const FAMILY_RINGS: Record<string, SigilSpec["rings"]> = {
  openai: [
    { r: 44, dash: null, width: 1 },
    { r: 36, dash: "2 3", width: 1 },
  ],
  anthropic: [
    { r: 44, dash: "14 4", width: 1.2 },
    { r: 34, dash: null, width: 0.8 },
  ],
  google: [
    { r: 44, dash: null, width: 0.8 },
    { r: 40, dash: null, width: 0.8 },
    { r: 30, dash: "1 4", width: 1 },
  ],
  deepseek: [
    { r: 44, dash: "6 2 1 2", width: 1 },
    { r: 32, dash: null, width: 1 },
  ],
  qwen: [
    { r: 44, dash: "1 2", width: 1.4 },
    { r: 37, dash: null, width: 0.8 },
  ],
  meta: [
    { r: 44, dash: null, width: 1.4 },
    { r: 33, dash: "8 3", width: 0.8 },
  ],
};

export function sigilFor(modelId: string, family: string): SigilSpec {
  const seed = hashString(modelId);
  const next = rng(seed);
  // Narrow lightness/chroma band that reads on graphite; only the hue varies.
  const hue = seed % 360;
  const tickCount = 10 + Math.floor(next() * 20);
  const ticks = Array.from({ length: tickCount }, (_, i) => {
    const long = next() > 0.62;
    return { angle: (360 / tickCount) * i, inner: long ? 21 : 24, outer: 27 };
  });
  return {
    hue,
    rings: FAMILY_RINGS[family.toLowerCase()] ?? [
      { r: 44, dash: null, width: 1 },
      { r: 34, dash: "3 3", width: 1 },
    ],
    ticks,
    mark: { sides: 3 + Math.floor(next() * 5), radius: 9 + next() * 6, rotation: next() * 360, inset: 0.35 + next() * 0.4 },
    color: `oklch(0.78 0.11 ${hue})`,
    dim: `oklch(0.55 0.07 ${hue})`,
  };
}

export function polygonPoints(sides: number, radius: number, rotationDeg: number, cx = 50, cy = 50): string {
  return Array.from({ length: sides }, (_, i) => {
    const a = ((rotationDeg + (360 / sides) * i) * Math.PI) / 180;
    return `${(cx + radius * Math.cos(a)).toFixed(2)},${(cy + radius * Math.sin(a)).toFixed(2)}`;
  }).join(" ");
}
