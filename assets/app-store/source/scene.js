// Spruce key-art scene: a spruce treeline and its reflection in a still lake form an audio
// waveform; the shoreline is the zero line. Shared by every App Store and marketing render.
// drawScene(canvas, opts) draws the full scene. opts:
//   W, H           canvas size in px
//   cx             horizontal centre of the waveform
//   unit           tree-height unit in px (the tallest tree is about 0.65 * unit)
//   shore          y of the shoreline
//   gap            half-width of the clearing at the centre (0 = trees right across)
//   span           how far from cx the treeline runs (default: past both edges)
//   emblem         optional { tree, waves } SVG paths, drawn in the clearing
//   emblemTop      y the emblem's waves must not rise above
window.SPRUCE = { spruce: '#0D2B1D', moss: '#2E5E43', lichen: '#7FA48A',
                  fog: '#C9D9CC', mist: '#EEF3EE', daybreak: '#F4E7C4', deep: '#9FBAA6' };

window.drawScene = function drawScene(canvas, o) {
  const C = window.SPRUCE;
  const { W, H, cx, unit, shore } = o;
  const gap = o.gap ?? unit * 0.42;
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d');
  let seed = 20261204;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

  function sky() {
    const grad = g.createLinearGradient(0, 0, 0, shore);
    grad.addColorStop(0, C.mist); grad.addColorStop(1, C.fog);
    g.fillStyle = grad; g.fillRect(0, 0, W, shore);
    const gy = shore - unit * 0.25;
    const glow = g.createRadialGradient(cx, gy, 0, cx, gy, unit * 1.3);
    glow.addColorStop(0, C.daybreak + 'dd'); glow.addColorStop(1, C.daybreak + '00');
    g.fillStyle = glow; g.fillRect(0, 0, W, shore);
  }

  function water() {
    const grad = g.createLinearGradient(0, shore, 0, H);
    grad.addColorStop(0, C.fog); grad.addColorStop(1, C.deep);
    g.fillStyle = grad; g.fillRect(0, shore, W, H - shore);
  }

  // Narrow spruce silhouette with drooping tiers.
  function spruce(x, base, height, dir) {
    const tiers = Math.max(4, Math.round(height / (unit * 0.03)));
    const half = height * 0.13;
    const y = (t) => base + dir * (height - height * t * 0.95);
    g.beginPath(); g.moveTo(x, base + dir * height);
    for (let i = 1; i <= tiers; i++) {
      const t = i / tiers, w = half * (0.2 + 0.8 * t);
      g.lineTo(x + w, y(t)); g.lineTo(x + w * 0.4, y(t) + dir * height * 0.02);
    }
    g.lineTo(x + half * 0.1, base); g.lineTo(x - half * 0.1, base);
    for (let i = tiers; i >= 1; i--) {
      const t = i / tiers, w = half * (0.2 + 0.8 * t);
      g.lineTo(x - w * 0.4, y(t) + dir * height * 0.02); g.lineTo(x - w, y(t));
    }
    g.closePath(); g.fill();
  }

  // Speech: syllable bursts and short pauses; louder near the centre.
  function envelope(t) {
    let a = 0;
    for (let k = 0; k < 14; k++) {
      const centre = 0.04 + k * 0.071 + (rand() - 0.5) * 0.01;
      a = Math.max(a, Math.exp(-Math.pow((t - centre) / 0.022, 2)) * (0.55 + 0.45 * rand()));
    }
    return a;
  }

  function treeline() {
    const span = o.span ?? Math.max(cx, W - cx) + unit * 0.2, step = unit * 0.016;
    const trees = [];
    for (const side of [-1, 1]) {
      seed = 77;   // mirror-identical rhythm on both sides
      for (let d = gap; d < span; d += step) {
        const t = (d - gap) / (span - gap);
        const loud = 0.25 + 0.75 * Math.pow(1 - t, 1.1);
        const h = unit * (0.05 + 0.6 * envelope(t) * loud) * (0.85 + 0.3 * rand());
        trees.push([cx + side * d, h]);
      }
    }
    g.fillStyle = C.spruce;
    for (const [x, h] of trees) spruce(x, shore, h, -1);
    g.fillRect(0, shore - unit * 0.012, W, unit * 0.014);
    g.globalAlpha = 0.5;
    for (const [x, h] of trees) spruce(x, shore, h * 0.92, 1);
    g.globalAlpha = 1;
  }

  // Deeper water swallows the reflection.
  function depthFade() {
    const grad = g.createLinearGradient(0, shore, 0, shore + unit * 0.75);
    grad.addColorStop(0, C.deep + '00'); grad.addColorStop(1, C.deep + 'ff');
    g.fillStyle = grad; g.fillRect(0, shore + 1, W, H - shore);
  }

  function ripples() {
    g.strokeStyle = C.mist + '55'; g.lineWidth = Math.max(2, unit * 0.003);
    seed = 9;
    for (let y = shore + unit * 0.05; y < H; y += unit * (0.05 + rand() * 0.06)) {
      const x0 = rand() * W, len = W * (0.03 + rand() * 0.12);
      g.beginPath(); g.moveTo(x0, y); g.lineTo(x0 + len, y); g.stroke();
    }
  }

  function farRidge(offset, amp, color) {
    g.fillStyle = color; g.beginPath(); g.moveTo(0, shore);
    for (let x = 0; x <= W; x += 6) {
      const n = Math.sin(x / (unit * 0.9) + offset) * 0.5 + Math.sin(x / (unit * 0.23) + offset * 3) * 0.2;
      g.lineTo(x, shore - unit * offset * 0.2 - amp * (0.6 + n * 0.4) - (rand() < 0.35 ? rand() * amp * 0.5 : 0));
    }
    g.lineTo(W, shore); g.closePath(); g.fill();
  }

  // The favicon artwork spans y 128 (top wave) to y 912 (trunk base) in a 1024 box.
  function emblem(paths, top) {
    const scale = ((shore - top) * 0.97) / (912 - 128);
    const ox = cx - 512 * scale, oy = shore - 912 * scale;
    const draw = (dir, alpha) => {
      g.save(); g.globalAlpha = alpha;
      g.translate(ox, dir < 0 ? oy : shore + (shore - oy));
      g.scale(scale, dir < 0 ? scale : -scale);
      g.fillStyle = C.spruce; g.fill(new Path2D(paths.tree));
      if (dir < 0) {
        g.strokeStyle = C.spruce; g.lineWidth = 32; g.lineCap = 'round';
        for (const d of paths.waves) g.stroke(new Path2D(d));
      }
      g.restore();
    };
    draw(-1, 1); draw(1, 0.42);
  }

  sky();
  farRidge(0.9, unit * 0.06, C.lichen + '66');
  farRidge(0.45, unit * 0.05, C.moss + '55');
  water();
  treeline();
  if (o.emblem) emblem(o.emblem, o.emblemTop);
  depthFade();
  ripples();
};
