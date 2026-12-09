import type { CoreGridField } from "../core-api/types";
import { colorAt, type Palette } from "./palettes";

// Renders a CORE grid field (row-major, south→north rows) to an image for a MapLibre image source.
// Rows are resampled to Web Mercator spacing so cells sit at the right latitudes. Display only:
// no value is changed; the point readout (sample) uses the raw CORE values.

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMercY = (y: number) => (Math.atan(Math.exp(y)) * 360) / Math.PI - 90;

export function renderField(f: CoreGridField, p: Palette): { url: string; coords: [[number, number], [number, number], [number, number], [number, number]] } {
  const [w, s, e, n] = f.bbox;
  const H = f.ny * 2;
  const cv = document.createElement("canvas");
  cv.width = f.nx;
  cv.height = H;
  const ctx = cv.getContext("2d")!;
  const img = ctx.createImageData(f.nx, H);
  const yN = mercY(n);
  const yS = mercY(s);
  const dy = (n - s) / (f.ny - 1);
  for (let row = 0; row < H; row++) {
    const lat = invMercY(yN - ((row + 0.5) / H) * (yN - yS));
    const fy = (lat - s) / dy;
    const j0 = Math.max(0, Math.min(f.ny - 1, Math.floor(fy)));
    const j1 = Math.min(f.ny - 1, j0 + 1);
    const ty = Math.min(1, Math.max(0, fy - j0));
    for (let i = 0; i < f.nx; i++) {
      const a = f.values[j0 * f.nx + i];
      const b = f.values[j1 * f.nx + i];
      const k = (row * f.nx + i) * 4;
      if (a === null || b === null) { img.data[k + 3] = 0; continue; }
      const c = colorAt(p, a + (b - a) * ty);
      img.data[k] = c[0]; img.data[k + 1] = c[1]; img.data[k + 2] = c[2]; img.data[k + 3] = c[3];
    }
  }
  ctx.putImageData(img, 0, 0);
  return { url: cv.toDataURL("image/png"), coords: [[w, n], [e, n], [e, s], [w, s]] };
}

/** Bilinear value at a point from the raw CORE grid (null outside the grid). */
export function sample(f: CoreGridField, lat: number, lon: number): number | null {
  const [w, s, e, n] = f.bbox;
  if (lat < s || lat > n || lon < w || lon > e) return null;
  const fx = ((lon - w) / (e - w)) * (f.nx - 1);
  const fy = ((lat - s) / (n - s)) * (f.ny - 1);
  const i = Math.floor(fx), j = Math.floor(fy);
  const i1 = Math.min(f.nx - 1, i + 1), j1 = Math.min(f.ny - 1, j + 1);
  const g = (x: number, y: number) => f.values[y * f.nx + x];
  const q = [g(i, j), g(i1, j), g(i, j1), g(i1, j1)];
  if (q.some((x) => x === null)) return null;
  const tx = fx - i, ty = fy - j;
  const [a, b, c, d] = q as number[];
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}

/** Smooth rendering for the full-screen map: bilinear upsampling in both directions and a soft fade at the
 *  edge of the data box (feather, in degrees), so no hard rectangle shows. Display only. */
export function renderFieldSmooth(f: CoreGridField, p: Palette, scale = 8, feather = 3): { url: string; coords: [[number, number], [number, number], [number, number], [number, number]] } {
  const [w, s, e, n] = f.bbox;
  const W = (f.nx - 1) * scale + 1;
  const H = (f.ny - 1) * scale * 2;
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const ctx = cv.getContext("2d")!;
  const img = ctx.createImageData(W, H);
  const yN = mercY(n), yS = mercY(s);
  const g = (i: number, j: number) => f.values[j * f.nx + i];
  for (let row = 0; row < H; row++) {
    const lat = invMercY(yN - ((row + 0.5) / H) * (yN - yS));
    const fy = ((lat - s) / (n - s)) * (f.ny - 1);
    const j = Math.max(0, Math.min(f.ny - 2, Math.floor(fy)));
    const ty = Math.min(1, Math.max(0, fy - j));
    const fadeY = Math.min(1, Math.min(lat - s, n - lat) / feather);
    for (let col = 0; col < W; col++) {
      const fx = col / scale;
      const i = Math.min(f.nx - 2, Math.floor(fx));
      const tx = fx - i;
      const a = g(i, j), b = g(i + 1, j), c = g(i, j + 1), d = g(i + 1, j + 1);
      const k = (row * W + col) * 4;
      if (a === null || b === null || c === null || d === null) { img.data[k + 3] = 0; continue; }
      const v = a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
      const lon = w + (col / (W - 1)) * (e - w);
      const fade = Math.max(0, Math.min(fadeY, Math.min(lon - w, e - lon) / feather));
      const sm = fade * fade * (3 - 2 * fade);
      // soft threshold instead of a hard cut where a palette clears low values (rain, cloud)
      let ramp = 1;
      let vv = v;
      if (p.clearBelow !== undefined) {
        const t = Math.max(0, Math.min(1, v / (p.clearBelow * 3)));
        ramp = t * t * (3 - 2 * t);
        vv = Math.max(v, p.clearBelow);
      }
      const col4 = colorAt(p, vv);
      img.data[k] = col4[0]; img.data[k + 1] = col4[1]; img.data[k + 2] = col4[2]; img.data[k + 3] = col4[3] * sm * ramp;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { url: cv.toDataURL("image/png"), coords: [[w, n], [e, n], [e, s], [w, s]] };
}
