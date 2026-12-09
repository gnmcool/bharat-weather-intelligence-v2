// Animated wind particles drawn on a canvas over the map (display only).
// Vectors come from CORE's u10m/v10m grid fields (m/s, row-major south→north); positions are advected with
// bilinear interpolation, so a coarse grid still animates smoothly.
import type { Map as MLMap } from "maplibre-gl";
import type { CoreGridField } from "../core-api/types";

interface P { lon: number; lat: number; age: number; max: number }

export class WindParticles {
  private ctx: CanvasRenderingContext2D;
  private ps: P[] = [];
  private raf = 0;
  private u: CoreGridField | null = null;
  private v: CoreGridField | null = null;
  private running = false;

  constructor(private map: MLMap, private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d")!;
    map.on("movestart", this.clear);
    map.on("resize", this.resize);
    this.resize();
  }

  setField(u: CoreGridField | null, v: CoreGridField | null) {
    this.u = u;
    this.v = v;
    if (!u || !v) this.stop();
  }

  start() {
    if (this.running || !this.u) return;
    this.running = true;
    this.seed();
    const tick = () => { if (!this.running) return; this.step(); this.raf = requestAnimationFrame(tick); };
    this.raf = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.clear();
  }

  destroy() {
    this.stop();
    this.map.off("movestart", this.clear);
    this.map.off("resize", this.resize);
  }

  private resize = () => {
    const c = this.map.getCanvas();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = c.clientWidth * dpr;
    this.canvas.height = c.clientHeight * dpr;
    this.canvas.style.width = `${c.clientWidth}px`;
    this.canvas.style.height = `${c.clientHeight}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.seed();
  };

  private clear = () => this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

  private sample(f: CoreGridField, lat: number, lon: number): number | null {
    const [w, s, e, n] = f.bbox;
    if (lat < s || lat > n || lon < w || lon > e) return null;
    const fx = ((lon - w) / (e - w)) * (f.nx - 1);
    const fy = ((lat - s) / (n - s)) * (f.ny - 1);
    const i = Math.min(f.nx - 2, Math.floor(fx)), j = Math.min(f.ny - 2, Math.floor(fy));
    const tx = fx - i, ty = fy - j;
    const g = (x: number, y: number) => f.values[y * f.nx + x];
    const a = g(i, j), b = g(i + 1, j), c = g(i, j + 1), d = g(i + 1, j + 1);
    if (a === null || b === null || c === null || d === null) return null;
    return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
  }

  private spawn(): P {
    const b = this.map.getBounds();
    const [w, s, e, n] = this.u?.bbox ?? [66, 6, 98, 36];
    const lo = Math.max(w, b.getWest()), hi = Math.min(e, b.getEast());
    const so = Math.max(s, b.getSouth()), no = Math.min(n, b.getNorth());
    return { lon: lo + Math.random() * Math.max(0, hi - lo), lat: so + Math.random() * Math.max(0, no - so), age: 0, max: 40 + Math.random() * 60 };
  }

  private seed() {
    const area = (this.canvas.clientWidth || this.canvas.width) * (this.canvas.clientHeight || this.canvas.height);
    const count = Math.min(3500, Math.max(600, Math.round(area / 260)));
    this.ps = Array.from({ length: count }, () => { const p = this.spawn(); p.age = Math.random() * p.max; return p; });
  }

  private step() {
    const { ctx, map } = this;
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    // fade previous trails
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillStyle = "rgba(0,0,0,0.92)";
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = "source-over";
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = "rgba(255,255,255,0.75)";
    ctx.beginPath();
    // degrees per frame per (m/s): scaled to the zoom so motion looks similar at every zoom
    const k = 0.0025 * Math.pow(2, 5 - map.getZoom());
    for (const p of this.ps) {
      const u = this.u && this.sample(this.u, p.lat, p.lon);
      const v = this.v && this.sample(this.v, p.lat, p.lon);
      if (u === null || v === null || u === undefined || v === undefined || p.age++ > p.max) { Object.assign(p, this.spawn()); continue; }
      const a = map.project([p.lon, p.lat]);
      p.lon += (u * k) / Math.max(0.2, Math.cos((p.lat * Math.PI) / 180));
      p.lat += v * k;
      const b = map.project([p.lon, p.lat]);
      if (b.x < 0 || b.y < 0 || b.x > W || b.y > H) { Object.assign(p, this.spawn()); continue; }
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
  }
}
