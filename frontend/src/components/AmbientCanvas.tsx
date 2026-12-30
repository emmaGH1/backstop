import { useEffect, useRef } from "react";

interface AmbientCanvasProps {
  variant?: "hero" | "warm" | "cool" | "telemetry";
  className?: string;
}

/**
 * Lightweight Zed-inspired subtle drifting coordinate dot-matrix + faint atmospheric wash.
 * Throttled to ~24fps, paused when tab is hidden, static under prefers-reduced-motion.
 */
export function AmbientCanvas({ variant = "hero", className = "" }: AmbientCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let rafId = 0;
    let lastDraw = 0;
    let width = 0;
    let height = 0;

    const tintRGB =
      variant === "warm"
        ? "212, 167, 90"
        : variant === "cool"
        ? "148, 175, 224"
        : variant === "telemetry"
        ? "62, 207, 142"
        : "226, 232, 240";

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = Math.max(1, Math.floor(rect.width));
      height = Math.max(1, Math.floor(rect.height));
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const drawFrame = (ts: number) => {
      const t = ts * 0.00035;
      ctx.clearRect(0, 0, width, height);

      // Faint drifting atmospheric radial wash (strictly 5-8% opacity, zero neon glow).
      const cx = width * (0.5 + 0.22 * Math.sin(t * 0.9));
      const cy = height * (0.5 + 0.18 * Math.cos(t * 0.7));
      const radius = Math.max(width, height) * 0.62;
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
      grad.addColorStop(0, `rgba(${tintRGB}, 0.065)`);
      grad.addColorStop(0.5, `rgba(${tintRGB}, 0.022)`);
      grad.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Subtle coordinate dot-matrix responding softly to the wash position.
      const step = variant === "telemetry" ? 20 : 22;
      const driftX = (ts * 0.006) % step;
      const driftY = (ts * 0.003) % step;

      for (let x = -step + driftX; x < width + step; x += step) {
        for (let y = -step + driftY; y < height + step; y += step) {
          const dx = x - cx;
          const dy = y - cy;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const wave = Math.max(0, 1 - dist / (radius * 0.85));
          const alpha = 0.045 + wave * 0.09;
          ctx.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
          ctx.fillRect(x, y, 1.25, 1.25);
        }
      }
    };

    const tick = (ts: number) => {
      if (document.hidden) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      if (ts - lastDraw >= 42) {
        lastDraw = ts;
        drawFrame(ts);
      }
      rafId = window.requestAnimationFrame(tick);
    };

    resize();
    drawFrame(0);
    window.addEventListener("resize", resize);
    if (!reducedMotion) {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      window.removeEventListener("resize", resize);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [variant]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 h-full w-full ${className}`}
    />
  );
}
