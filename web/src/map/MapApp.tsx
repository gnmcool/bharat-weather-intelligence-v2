// Full-screen map (Windy-style): layer bar on the left, map controls on the right, timeline with play at the bottom.
// Everything shown comes from CORE /api/v1 (forecast grid, official warnings, fires) or api-v2 (CPCB air quality).
import maplibregl, { type GeoJSONSource, type ImageSource, type Map as MLMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  Cloud, CloudFog, CloudRain, Droplets, Flame, Gauge, LocateFixed, Menu, Minus, Pause, Play, Plus, ShieldAlert, Thermometer, Wind, X, Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import LocationPicker from "../components/LocationPicker";
import { config } from "../config";
import { core, coreAsset } from "../core-api/client";
import type { CoreFires, CoreGridField, CoreGridMeta, CoreOfficialWarning } from "../core-api/types";
import { num } from "../lib/format";
import { navigate } from "../lib/router";
import { useApp } from "../lib/store";
import { cached, useCore } from "../lib/useCore";
import { v2 } from "../v2-api/client";
import type { V2Station, V2Stations } from "../v2-api/types";
import { AQ_CATS, AQ_COLOR, km, POLLUTANT_LABEL, stationsGeoJSON } from "./aq";
import { renderFieldSmooth, sample } from "./field";
import { cssGradient, PALETTES, type Palette } from "./palettes";
import { WindParticles } from "./particles";

const STYLE = "https://tiles.openfreemap.org/styles/dark";
const INDIA: [[number, number], [number, number]] = [[67.5, 6.5], [97.5, 36.5]];
const BLANK = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SEV_FILL: Record<string, string> = { Extreme: "#dc2626", Severe: "#f97316", Moderate: "#facc15", Minor: "#38bdf8" };

type LayerId = "wind" | "tp" | "t2m" | "tcc" | "gust" | "rh" | "msl" | "aq";
const LAYERS: { id: LayerId; label: string; icon: typeof Wind; palette?: string }[] = [
  { id: "wind", label: "Wind", icon: Wind, palette: "wind" },
  { id: "tp", label: "Rain", icon: CloudRain, palette: "tp" },
  { id: "t2m", label: "Temp", icon: Thermometer, palette: "t2m" },
  { id: "tcc", label: "Clouds", icon: Cloud, palette: "tcc" },
  { id: "gust", label: "Gusts", icon: Zap, palette: "fg10m" },
  { id: "rh", label: "Humidity", icon: Droplets, palette: "r2m" },
  { id: "msl", label: "Pressure", icon: Gauge, palette: "msl" },
  { id: "aq", label: "Air", icon: CloudFog },
];

const dayFmt = new Intl.DateTimeFormat("en-IN", { weekday: "short", timeZone: "Asia/Kolkata" });
const timeFmt = new Intl.DateTimeFormat("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", timeZone: "Asia/Kolkata" });
const istDay = (t: string) => new Date(t).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

export default function MapApp() {
  const { place, setPlace } = useApp();
  const el = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const map = useRef<MLMap | null>(null);
  const wind = useRef<WindParticles | null>(null);
  const marker = useRef<maplibregl.Marker | null>(null);
  const front = useRef<"A" | "B">("A");
  const [ready, setReady] = useState(false);

  const [layer, setLayer] = useState<LayerId>("wind");
  const [ti, setTi] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [alertsOn, setAlertsOn] = useState(false);
  const [firesOn, setFiresOn] = useState(false);
  const [menu, setMenu] = useState(false);
  const [pick, setPick] = useState<{ lat: number; lon: number } | null>(null);
  const [station, setStation] = useState<V2Station | null>(null);
  const [loaded, setLoaded] = useState(0);

  const meta = useCore<CoreGridMeta>("grid-meta", core.gridMeta);
  const warnings = useCore<CoreOfficialWarning[]>(alertsOn ? "warnings" : null, core.warnings);
  const fires = useCore<CoreFires>(firesOn ? "fires" : null, core.fires);
  const aq = useCore<V2Stations>(layer === "aq" ? "v2:air-stations" : null, v2.airStations);

  const times = meta.state === "ok" ? meta.data.times : [];
  const nowIdx = useMemo(() => {
    let best = 0;
    times.forEach((t, i) => { if (Math.abs(Date.parse(t) - Date.now()) < Math.abs(Date.parse(times[best]) - Date.now())) best = i; });
    return best;
  }, [times]);
  const idx = ti ?? nowIdx;
  const isAq = layer === "aq";
  const spec = LAYERS.find((l) => l.id === layer)!;
  const pal: Palette | undefined = spec.palette ? PALETTES[spec.palette] : undefined;
  const gridKm = meta.state === "ok" ? Math.round(((meta.data as unknown as { dx?: number }).dx ?? 0.25) * 111) : null;

  // ---- map setup ----
  useEffect(() => {
    const m = new maplibregl.Map({ container: el.current!, style: STYLE, bounds: INDIA, fitBoundsOptions: { padding: 20 }, attributionControl: false, dragRotate: false, pitchWithRotate: false });
    m.touchZoomRotate?.disableRotation();
    m.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
    map.current = m;
    m.on("load", () => {
      for (const l of m.getStyle().layers ?? []) if (l.id.includes("boundary")) m.setLayoutProperty(l.id, "visibility", "none");
      const sym = m.getStyle().layers?.find((l) => l.type === "symbol")?.id;
      for (const k of ["A", "B"]) {
        m.addSource(`f${k}`, { type: "image", url: BLANK, coordinates: [[0, 1], [1, 1], [1, 0], [0, 0]] });
        m.addLayer({ id: `f${k}`, type: "raster", source: `f${k}`, paint: { "raster-opacity": 0, "raster-opacity-transition": { duration: 450, delay: 0 }, "raster-resampling": "linear", "raster-fade-duration": 0 } }, sym);
      }
      m.addSource("districts", { type: "geojson", data: coreAsset("geo/india_districts.geojson"), promoteId: "id" });
      m.addLayer({ id: "district-fill", type: "fill", source: "districts", paint: { "fill-color": ["coalesce", ["feature-state", "fill"], "rgba(0,0,0,0)"], "fill-opacity": 0.6 } }, sym);
      m.addLayer({ id: "district-line", type: "line", source: "districts", minzoom: 5, paint: { "line-color": "rgba(220,230,245,0.14)", "line-width": 0.5 } }, sym);
      m.addSource("states", { type: "geojson", data: coreAsset("geo/india_states.geojson") });
      m.addLayer({ id: "state-line", type: "line", source: "states", paint: { "line-color": "rgba(235,240,248,0.5)", "line-width": 0.8 } }, sym);
      m.addSource("fires", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      m.addLayer({ id: "fires", type: "circle", source: "fires", layout: { visibility: "none" }, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 4, 2, 8, 4], "circle-color": "#ff7a1a", "circle-stroke-color": "#1b1b1b", "circle-stroke-width": 0.5 } });
      m.addSource("aq", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      m.addLayer({ id: "aq", type: "circle", source: "aq", layout: { visibility: "none", "circle-sort-key": ["get", "aqi"] },
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 4, ["case", ["==", ["get", "live"], 1], 5, 3], 9, 10], "circle-color": ["get", "color"], "circle-stroke-color": "#0b1220", "circle-stroke-width": 1, "circle-opacity": ["case", ["==", ["get", "live"], 1], 0.95, 0.5] } });
      m.on("mouseenter", "aq", () => { m.getCanvas().style.cursor = "pointer"; });
      m.on("mouseleave", "aq", () => { m.getCanvas().style.cursor = ""; });
      wind.current = new WindParticles(m, cv.current!);
      setReady(true);
    });
    return () => { wind.current?.destroy(); m.remove(); };
  }, []);

  // ---- forecast frames: prefetch every time step of the active layer so play is smooth ----
  const frame = useCallback((v: string, t: string) => cached<CoreGridField>(`field:${v}:${t}`, () => core.gridField(v, t)), []);
  useEffect(() => {
    if (isAq || !times.length) return;
    let live = true;
    setLoaded(0);
    const order = [...times.keys()].sort((a, b) => Math.abs(a - idx) - Math.abs(b - idx));
    let next = 0, done = 0;
    const worker = async () => {
      while (live && next < order.length) {
        const t = times[order[next++]];
        await Promise.all([frame(layer, t), ...(layer === "wind" || layer === "gust" ? [frame("u10m", t), frame("v10m", t)] : [])]).catch(() => undefined);
        if (live) setLoaded(++done);
      }
    };
    for (let i = 0; i < 6; i++) void worker();
    return () => { live = false; };
  }, [layer, times, isAq, frame]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- draw the current frame with a cross-fade ----
  const imgCache = useRef(new Map<string, string>());
  const [fieldNow, setFieldNow] = useState<CoreGridField | null>(null);
  const [fieldErr, setFieldErr] = useState<string | null>(null);
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    if (isAq || !times.length || !pal) {
      m.setPaintProperty("fA", "raster-opacity", 0);
      m.setPaintProperty("fB", "raster-opacity", 0);
      return;
    }
    let live = true;
    const t = times[idx];
    frame(layer, t).then((f) => {
      if (!live) return;
      setFieldErr(null);
      setFieldNow(f);
      const key = `${layer}:${t}`;
      let url = imgCache.current.get(key);
      const r = renderFieldSmooth(f, pal);
      if (!url) { url = r.url; imgCache.current.set(key, url); }
      const back = front.current === "A" ? "B" : "A";
      (m.getSource(`f${back}`) as ImageSource).updateImage({ url, coordinates: r.coords });
      m.setPaintProperty(`f${back}`, "raster-opacity", 0.78);
      m.setPaintProperty(`f${front.current}`, "raster-opacity", 0);
      front.current = back;
    }).catch((e) => live && setFieldErr(String(e.message ?? e)));
    if (layer === "wind" || layer === "gust") {
      Promise.all([frame("u10m", t), frame("v10m", t)]).then(([u, v]) => { if (live) { wind.current?.setField(u, v); wind.current?.start(); } }).catch(() => wind.current?.setField(null, null));
    } else wind.current?.setField(null, null);
    return () => { live = false; };
  }, [ready, layer, idx, times, isAq, pal, frame]);

  // ---- play ----
  useEffect(() => {
    if (!playing || isAq || !times.length) return;
    const id = setInterval(() => setTi((cur) => ((cur ?? nowIdx) + 1) % times.length), 900);
    return () => clearInterval(id);
  }, [playing, isAq, times.length, nowIdx]);
  useEffect(() => { if (isAq) setPlaying(false); }, [isAq]);

  // ---- overlays ----
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    m.setLayoutProperty("aq", "visibility", isAq && aq.state === "ok" ? "visible" : "none");
    if (isAq && aq.state === "ok") (m.getSource("aq") as GeoJSONSource).setData(stationsGeoJSON(aq.data.stations));
  }, [ready, isAq, aq]);

  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    m.setLayoutProperty("fires", "visibility", firesOn && fires.state === "ok" ? "visible" : "none");
    if (firesOn && fires.state === "ok") (m.getSource("fires") as GeoJSONSource).setData(fires.data as unknown as GeoJSON.FeatureCollection);
  }, [ready, firesOn, fires]);

  const lastFill = useRef<string[]>([]);
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    const fill: Record<string, string> = {};
    if (alertsOn && warnings.state === "ok") {
      const rank: Record<string, number> = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1 };
      const r: Record<string, number> = {};
      for (const w of warnings.data) for (const id of w.district_ids) {
        const k = rank[w.severity ?? ""] ?? 0;
        if (!(id in r) || k > r[id]) { r[id] = k; fill[id] = SEV_FILL[w.severity ?? ""] ?? "#94a3b8"; }
      }
    }
    const apply = () => {
      for (const id of lastFill.current) m.setFeatureState({ source: "districts", id }, { fill: null });
      for (const [id, c] of Object.entries(fill)) m.setFeatureState({ source: "districts", id }, { fill: c });
      lastFill.current = Object.keys(fill);
    };
    if (m.isSourceLoaded("districts")) apply(); else m.once("sourcedata", apply);
  }, [ready, alertsOn, warnings]);

  // ---- place marker + clicks ----
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    marker.current?.remove();
    const dot = document.createElement("div");
    dot.className = "h-3.5 w-3.5 rounded-full border-2 border-white bg-accent shadow-[0_0_0_4px_rgba(59,154,225,0.35)]";
    marker.current = new maplibregl.Marker({ element: dot }).setLngLat([place.lon, place.lat]).addTo(m);
  }, [ready, place.lat, place.lon]);

  const stationsRef = useRef<V2Station[]>([]);
  stationsRef.current = aq.state === "ok" ? aq.data.stations : [];
  const layerRef = useRef(layer);
  layerRef.current = layer;
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    const onClick = (e: maplibregl.MapMouseEvent) => {
      setMenu(false);
      if (layerRef.current === "aq") {
        const p = 8;
        const hit = m.queryRenderedFeatures([[e.point.x - p, e.point.y - p], [e.point.x + p, e.point.y + p]], { layers: ["aq"] })[0];
        if (hit) { setPick(null); setStation(stationsRef.current[Number(hit.properties.i)] ?? null); return; }
      }
      setStation(null);
      setPick({ lat: e.lngLat.lat, lon: e.lngLat.lng });
    };
    m.on("click", onClick);
    return () => { m.off("click", onClick); };
  }, [ready]);

  const flyHome = () => map.current?.flyTo({ center: [place.lon, place.lat], zoom: 6.5, duration: 900 });
  useEffect(() => { if (ready && place.via !== "default") flyHome(); }, [ready, place.lat, place.lon]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickVal = pick && fieldNow && !isAq ? sample(fieldNow, pick.lat, pick.lon) : null;
  const nearest = useMemo(() => {
    if (!pick || !isAq || aq.state !== "ok") return null;
    let best: { s: V2Station; d: number } | null = null;
    for (const s of aq.data.stations) { if (s.aqi === null || s.stale) continue; const d = km(pick.lat, pick.lon, s.lat, s.lon); if (!best || d < best.d) best = { s, d }; }
    return best;
  }, [pick, isAq, aq]);

  // timeline day markers
  const days = useMemo(() => {
    const out: { i: number; label: string }[] = [];
    times.forEach((t, i) => { if (i === 0 || istDay(t) !== istDay(times[i - 1])) out.push({ i, label: dayFmt.format(new Date(t)) }); });
    return out;
  }, [times]);

  return (
    <div className="fixed inset-0 overflow-hidden bg-bg text-text" data-testid="map-app">
      <div ref={el} style={{ position: "absolute", inset: 0 }} />
      <canvas ref={cv} className="pointer-events-none absolute inset-0" />

      {/* top bar */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start gap-2 bg-gradient-to-b from-black/55 to-transparent p-2.5 pb-8 sm:p-3">
        <button onClick={() => setMenu(!menu)} className="pointer-events-auto flex h-10 items-center gap-2 rounded-full bg-surface/90 pl-1.5 pr-3 shadow-lg backdrop-blur" aria-label="Menu">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="h-7 w-7" />
          <span className="hidden text-[13.5px] font-semibold sm:inline">Bharat Weather</span>
          <Menu size={16} className="text-muted" />
        </button>
        <div className="pointer-events-auto min-w-0 [&_button]:h-10 [&_button]:rounded-full [&_button]:border-0 [&_button]:bg-surface/90 [&_button]:shadow-lg [&_button]:backdrop-blur"><LocationPicker compact /></div>
      </div>

      {/* left: layers */}
      <nav aria-label="Map layers" className="absolute left-2 top-1/2 flex -translate-y-1/2 flex-col gap-1 rounded-2xl bg-surface/85 p-1 shadow-xl backdrop-blur sm:left-3">
        {LAYERS.map(({ id, label, icon: Icon }) => (
          <button key={id} onClick={() => { setLayer(id); setPick(null); setStation(null); }} aria-pressed={layer === id} data-layer={id}
            className={`flex w-[52px] flex-col items-center gap-0.5 rounded-xl py-1.5 text-[10px] font-medium transition-colors ${layer === id ? "bg-accent text-white" : "text-slate-300 hover:bg-white/10"}`}>
            <Icon size={18} />{label}
          </button>
        ))}
      </nav>

      {/* right: controls */}
      <div className="absolute right-2 top-1/2 flex -translate-y-1/2 flex-col gap-2 sm:right-3">
        <div className="flex flex-col overflow-hidden rounded-2xl bg-surface/85 shadow-xl backdrop-blur">
          <IconBtn label="Zoom in" onClick={() => map.current?.zoomIn()}><Plus size={18} /></IconBtn>
          <IconBtn label="Zoom out" onClick={() => map.current?.zoomOut()}><Minus size={18} /></IconBtn>
          <IconBtn label="My place" onClick={flyHome}><LocateFixed size={18} /></IconBtn>
        </div>
        <div className="flex flex-col overflow-hidden rounded-2xl bg-surface/85 shadow-xl backdrop-blur">
          <IconBtn label="Official alerts" on={alertsOn} onClick={() => setAlertsOn(!alertsOn)}><ShieldAlert size={18} /></IconBtn>
          <IconBtn label="Active fires" on={firesOn} onClick={() => setFiresOn(!firesOn)}><Flame size={18} /></IconBtn>
        </div>
      </div>

      {/* bottom: card, legend, timeline */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-stretch gap-2 bg-gradient-to-t from-black/60 to-transparent p-2 pt-10 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-3">
        {(pick || station) && (
          <div className="pointer-events-auto mx-auto w-full max-w-md rounded-2xl bg-surface/95 p-3 text-[13px] shadow-2xl backdrop-blur" data-testid="pick-card">
            <div className="flex items-start justify-between gap-3">
              {station ? <StationBody s={station} /> : pick && (isAq ? (
                nearest ? <StationBody s={nearest.s} distance={nearest.d} /> : <div className="text-muted">No CPCB station with a current reading.</div>
              ) : (
                <div>
                  <div className="text-[11.5px] text-muted">{pick.lat.toFixed(2)}°N {pick.lon.toFixed(2)}°E · {times[idx] ? timeFmt.format(new Date(times[idx])) : ""}</div>
                  <div className="text-[22px] font-semibold tabular-nums leading-tight">{pal ? `${num(pickVal, layer === "tp" ? 1 : 0)} ${pal.unit}` : "—"}</div>
                  <div className="text-[11.5px] text-muted">{pal?.label} · forecast grid value{gridKm ? ` (~${gridKm} km grid)` : ""}, not a measurement</div>
                </div>
              ))}
              <button onClick={() => { setPick(null); setStation(null); }} aria-label="Close" className="text-muted"><X size={16} /></button>
            </div>
            {pick && (
              <button onClick={() => { setPlace({ name: `${pick.lat.toFixed(3)}, ${pick.lon.toFixed(3)}`, lat: +pick.lat.toFixed(4), lon: +pick.lon.toFixed(4), via: "map" }); navigate({ screen: "home" }); }}
                className="mt-2 w-full rounded-xl bg-accent py-2 text-[13px] font-medium text-white">Full forecast for this place</button>
            )}
          </div>
        )}

        <div className="pointer-events-auto mx-auto flex w-full max-w-3xl flex-col gap-1.5 rounded-2xl bg-surface/90 p-2 shadow-2xl backdrop-blur">
          {/* legend */}
          <div className="flex items-center gap-2 px-1 text-[10.5px] text-muted">
            {isAq ? (
              <div className="flex flex-wrap gap-x-2 gap-y-0.5" data-testid="aq-legend">
                {AQ_CATS.map((c) => <span key={c.name} className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: c.color }} />{c.name}</span>)}
              </div>
            ) : pal && (
              <>
                <span className="shrink-0 font-medium text-text">{pal.label}</span>
                <div className="relative h-2 flex-1 rounded-full" style={{ background: cssGradient(pal) }} />
                <span className="shrink-0 tabular-nums">{pal.ticks[0]}–{pal.ticks[pal.ticks.length - 1]} {pal.unit}</span>
              </>
            )}
          </div>

          {isAq ? (
            <div className="px-1 pb-0.5 text-[12px]">
              {aq.state === "ok" && <><span className="font-medium">Measured now</span> · {aq.data.with_aqi} CPCB stations · India AQI · tap a dot</>}
              {aq.state === "loading" && <span className="text-muted">Loading CPCB station readings…</span>}
              {aq.state === "error" && <span className="text-red-300">Air quality unavailable: {aq.message}</span>}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button onClick={() => setPlaying(!playing)} disabled={!times.length} aria-label={playing ? "Pause" : "Play forecast"} data-testid="play"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-white shadow disabled:opacity-40">
                {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="ml-0.5" />}
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2 text-[12px]">
                  <span className="font-semibold tabular-nums" data-testid="map-time">{times.length ? timeFmt.format(new Date(times[idx])) : "Loading…"}</span>
                  <span className="truncate text-[10.5px] text-muted">
                    {fieldErr ? <span className="text-red-300">Layer unavailable</span> : loaded < times.length && times.length ? `Loading frames ${loaded}/${times.length}` : idx === nowIdx ? "Now" : `${idx > nowIdx ? "+" : ""}${Math.round((Date.parse(times[idx]) - Date.parse(times[nowIdx])) / 3600e3)} h`}
                  </span>
                </div>
                <div className="relative mt-1">
                  <input type="range" min={0} max={Math.max(0, times.length - 1)} value={idx} onChange={(e) => { setPlaying(false); setTi(+e.target.value); }}
                    aria-label="Forecast time" className="bwi-range w-full" />
                  <div className="pointer-events-none relative mt-0.5 h-3 text-[9.5px] text-muted">
                    {days.map((d) => (
                      <span key={d.i} className="absolute -translate-x-0" style={{ left: `${(d.i / Math.max(1, times.length - 1)) * 100}%` }}>
                        <span className="mr-0.5 inline-block h-2 w-px bg-white/30 align-middle" />{d.label}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
          <div className="truncate px-1 text-[9.5px] text-muted/80">
            {isAq ? "CPCB via data.gov.in · measured at stations, not a forecast" : meta.state === "ok" ? `${meta.data.model} · ${meta.data.source}` : ""}
            {" · "}Weather data <a className="underline" href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a> (CC BY 4.0)
          </div>
        </div>
      </div>

      {menu && <MenuSheet onClose={() => setMenu(false)} />}
    </div>
  );
}

function IconBtn({ label, on, onClick, children }: { label: string; on?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} aria-label={label} title={label} aria-pressed={on}
      className={`flex h-11 w-11 items-center justify-center transition-colors ${on ? "bg-accent text-white" : "text-slate-200 hover:bg-white/10"}`}>{children}</button>
  );
}

function StationBody({ s, distance }: { s: V2Station; distance?: number }) {
  const cat = AQ_CATS.find((c) => c.name === s.category);
  const live = s.aqi !== null && !s.stale && cat;
  return (
    <div className="min-w-0" data-testid="aq-card">
      <div className="truncate font-medium">{s.station}{distance !== undefined ? <span className="font-normal text-muted"> · {num(distance, 0)} km</span> : null}</div>
      {live ? (
        <>
          <div className="mt-1 flex items-center gap-2">
            <span className="rounded-lg px-2 py-0.5 text-[20px] font-bold tabular-nums text-black" style={{ background: AQ_COLOR[cat.name] }}>{s.aqi}</span>
            <span className="font-semibold">{cat.name}</span>
            {s.prominent && <span className="text-muted">· {POLLUTANT_LABEL[s.prominent]}</span>}
          </div>
          <div className="mt-1 text-[12px] text-muted">{cat.advice}</div>
        </>
      ) : <div className="mt-1 text-muted">{s.stale ? "No current reading." : s.reason}</div>}
      <div className="mt-1 text-[10.5px] text-muted">Measured by CPCB{s.last_update ? ` · ${new Date(s.last_update).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}` : ""}</div>
    </div>
  );
}

function MenuSheet({ onClose }: { onClose: () => void }) {
  const go = (to: Parameters<typeof navigate>[0]) => { onClose(); navigate(to); };
  const item = "flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-[14px] hover:bg-white/10";
  return (
    <div className="absolute left-2 top-14 z-20 w-[min(320px,calc(100%-16px))] rounded-2xl bg-surface/95 p-2 shadow-2xl backdrop-blur sm:left-3" data-testid="menu">
      <div className="flex items-center justify-between px-3 py-1.5">
        <div><div className="text-[14px] font-semibold">Bharat Weather Intelligence</div><div className="text-[11px] text-muted">Made by Gaurav Makwana · V2 preview</div></div>
        <button onClick={onClose} aria-label="Close menu" className="text-muted"><X size={16} /></button>
      </div>
      <button className={item} onClick={() => go({ screen: "home", mode: "citizen" })}>Forecast for my place</button>
      <button className={item} onClick={() => go({ screen: "risks", mode: "citizen" })}>Risks & official alerts</button>
      <button className={item} onClick={() => go({ screen: "insights", mode: "citizen" })}>Weather vs normal</button>
      <button className={item} onClick={() => go({ screen: "home", mode: "government" })}>Government view</button>
      <a className={item} href="#/kisan" onClick={onClose}>Farmer site (ખેડૂત / किसान)</a>
      <div className="mt-1 border-t border-line px-3 pt-2 text-[11px] leading-relaxed text-muted">
        Official warnings come only from IMD, CWC and SDMAs; map layers are forecasts, not warnings.
 Built on <a className="underline" href={config.coreSite}>Bharat Weather Intelligence</a>.
      </div>
    </div>
  );
}
