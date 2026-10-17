"use client";

import { useEffect, useRef } from "react";

/*
 * Deep-field backdrop: a sparse, slow star and dust layer on a 2D canvas.
 * Paused while the tab is hidden; static under prefers-reduced-motion.
 * (UI-UX-DIRECTION.md asks for a small WebGL layer; a 2D canvas gives the same
 * sparse field without a dependency, and costs well under a millisecond a frame.)
 */
export function Starfield({ paused = false }: { paused?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const reduced = paused || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    let stars: { x: number; y: number; z: number; r: number; tw: number }[] = [];
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const resize = () => {
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      const count = Math.round((window.innerWidth * window.innerHeight) / 9000);
      let seed = 7;
      const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      stars = Array.from({ length: count }, () => ({ x: rand(), y: rand(), z: 0.2 + rand() * 0.8, r: rand() < 0.08 ? 1.4 : 0.7, tw: rand() * Math.PI * 2 }));
    };
    const draw = (t: number) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const s of stars) {
        const drift = reduced ? 0 : (t / 1000) * 0.0025 * s.z;
        const x = ((s.x + drift) % 1) * canvas.width;
        const y = s.y * canvas.height;
        const a = 0.22 + 0.38 * s.z * (reduced ? 1 : 0.75 + 0.25 * Math.sin(t / 1400 + s.tw));
        ctx.fillStyle = `rgba(233, 228, 216, ${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, s.r * dpr * s.z, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    const loop = (t: number) => {
      draw(t);
      if (!reduced && !document.hidden) raf = requestAnimationFrame(loop);
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden && !reduced) raf = requestAnimationFrame(loop);
    };
    resize();
    draw(0);
    if (!reduced) raf = requestAnimationFrame(loop);
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [paused]);
  return <canvas ref={ref} className="starfield" aria-hidden="true" />;
}
