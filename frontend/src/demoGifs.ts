import type { GifItem } from './types';

export const DEMO_GIFS: GifItem[] = [
  {
    id: 'demo-neon-waves',
    title: 'Neon Synthwave Sunset (Demo)',
    mediaUrl: 'demo://neon-waves',
    previewUrl: 'demo://neon-waves',
    width: 600,
    height: 400,
  },
  {
    id: 'demo-bouncing-cats',
    title: 'Orbiting Planets (Demo)',
    mediaUrl: 'demo://orbit-planets',
    previewUrl: 'demo://orbit-planets',
    width: 600,
    height: 400,
  },
  {
    id: 'demo-pixel-rain',
    title: 'Rainbow Vortex (Demo)',
    mediaUrl: 'demo://rainbow-vortex',
    previewUrl: 'demo://rainbow-vortex',
    width: 400,
    height: 600,
  },
];

export interface DemoAnimator {
  canvas: HTMLCanvasElement;
  update: (timeSec: number) => void;
}

/**
 * Creates a smooth procedural looping canvas animation for built-in demo puzzles
 * so the game can be played immediately before adding a Klipy API key.
 */
export function createDemoAnimator(mediaUrl: string, width: number, height: number): DemoAnimator {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  const update = (t: number) => {
    ctx.clearRect(0, 0, width, height);

    if (mediaUrl === 'demo://neon-waves') {
      const grad = ctx.createLinearGradient(0, 0, 0, height);
      grad.addColorStop(0, '#140b34');
      grad.addColorStop(0.55, '#6b1d75');
      grad.addColorStop(1, '#ff5f6d');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Sun
      const sunY = height * 0.44 + Math.sin(t * 1.4) * 10;
      const sunGrad = ctx.createLinearGradient(0, sunY - 80, 0, sunY + 80);
      sunGrad.addColorStop(0, '#ffe259');
      sunGrad.addColorStop(1, '#ff4e50');
      ctx.fillStyle = sunGrad;
      ctx.beginPath();
      ctx.arc(width / 2, sunY, 82, 0, Math.PI * 2);
      ctx.fill();

      // Horizon & moving grid
      const horizon = height * 0.62;
      ctx.fillStyle = '#120826';
      ctx.fillRect(0, horizon, width, height - horizon);

      ctx.strokeStyle = '#00f5d4';
      ctx.lineWidth = 2;
      for (let i = -8; i <= 8; i++) {
        ctx.beginPath();
        ctx.moveTo(width / 2 + i * 24, horizon);
        ctx.lineTo(width / 2 + i * 110, height);
        ctx.stroke();
      }
      for (let r = 0; r < 8; r++) {
        const p = ((r / 8 + t * 0.35) % 1);
        const y = horizon + p * p * (height - horizon);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }

      // Floating stars
      ctx.fillStyle = '#ffffff';
      for (let i = 0; i < 24; i++) {
        const sx = ((i * 97 + t * 18) % width);
        const sy = (i * 53) % (horizon - 20);
        const radius = 1.5 + Math.sin(t * 3 + i) * 1;
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(0.5, radius), 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (mediaUrl === 'demo://orbit-planets') {
      ctx.fillStyle = '#0b1026';
      ctx.fillRect(0, 0, width, height);

      const cx = width / 2;
      const cy = height / 2;

      // Central glowing star
      const glow = ctx.createRadialGradient(cx, cy, 8, cx, cy, 70);
      glow.addColorStop(0, '#fff7ae');
      glow.addColorStop(0.5, '#ff9f1c');
      glow.addColorStop(1, 'rgba(255,159,28,0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(cx, cy, 70, 0, Math.PI * 2);
      ctx.fill();

      const planets = [
        { r: 78, speed: 1.5, size: 15, color: '#4cc9f0' },
        { r: 122, speed: -1.0, size: 22, color: '#f72585' },
        { r: 168, speed: 0.7, size: 18, color: '#80ed99' },
      ];

      for (const p of planets) {
        ctx.strokeStyle = 'rgba(255,255,255,0.16)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(cx, cy, p.r, p.r * 0.62, 0, 0, Math.PI * 2);
        ctx.stroke();

        const angle = t * p.speed;
        const px = cx + Math.cos(angle) * p.r;
        const py = cy + Math.sin(angle) * p.r * 0.62;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(px, py, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // Portrait Rainbow Vortex
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 0, width, height);
      const cx = width / 2;
      const cy = height / 2;
      const rings = 14;
      for (let i = rings; i >= 1; i--) {
        const hue = (i * 28 + t * 90) % 360;
        const rx = i * 24 + Math.sin(t * 2.5 + i * 0.6) * 10;
        const ry = i * 32 + Math.cos(t * 2.5 + i * 0.6) * 10;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(t * 0.5 * (i % 2 === 0 ? 1 : -1) + i * 0.15);
        ctx.fillStyle = `hsl(${hue}, 82%, 56%)`;
        ctx.beginPath();
        ctx.roundRect(-rx, -ry, rx * 2, ry * 2, 24);
        ctx.fill();
        ctx.restore();
      }
    }
  };

  update(0);
  return { canvas, update };
}
