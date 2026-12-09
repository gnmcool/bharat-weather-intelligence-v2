// India National AQI (CPCB) categories, bands and colours, and helpers for station readings.
import type { V2Station } from "../v2-api/types";

export const AQ_CATS = [
  { name: "Good", range: "0–50", color: "#00B050", advice: "Minimal impact." },
  { name: "Satisfactory", range: "51–100", color: "#92D050", advice: "Minor breathing discomfort for sensitive people." },
  { name: "Moderate", range: "101–200", color: "#FFFF00", advice: "Breathing discomfort for people with lung or heart disease, children and older adults." },
  { name: "Poor", range: "201–300", color: "#FF9900", advice: "Breathing discomfort for most people on prolonged exposure." },
  { name: "Very Poor", range: "301–400", color: "#FF0000", advice: "Respiratory illness on prolonged exposure." },
  { name: "Severe", range: "401–500", color: "#C00000", advice: "Affects healthy people; serious impact on those with existing disease." },
] as const;

export const AQ_COLOR: Record<string, string> = Object.fromEntries(AQ_CATS.map((c) => [c.name, c.color]));
export const POLLUTANT_LABEL: Record<string, string> = { pm2_5: "PM2.5", pm10: "PM10", no2: "NO₂", so2: "SO₂", co: "CO", o3: "Ozone", nh3: "NH₃" };

export function aqCategory(aqi: number): string {
  return aqi <= 50 ? "Good" : aqi <= 100 ? "Satisfactory" : aqi <= 200 ? "Moderate" : aqi <= 300 ? "Poor" : aqi <= 400 ? "Very Poor" : "Severe";
}

/** Great-circle distance in km. */
export function km(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const r = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * r) / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLon - aLon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Nearest station with a current AQI, within maxKm. */
export function nearestStation(list: V2Station[], lat: number, lon: number, maxKm = 30): { s: V2Station; km: number } | null {
  let best: { s: V2Station; km: number } | null = null;
  for (const s of list) {
    if (s.aqi === null || s.stale) continue;
    const d = km(lat, lon, s.lat, s.lon);
    if (d <= maxKm && (!best || d < best.km)) best = { s, km: d };
  }
  return best;
}

export function stationsGeoJSON(list: V2Station[]): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: list.map((s, i) => ({
      type: "Feature", id: i, geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      properties: { i, color: s.aqi !== null && !s.stale && s.category ? AQ_COLOR[s.category] : "#64748b", live: s.aqi !== null && !s.stale ? 1 : 0, aqi: s.aqi ?? -1 },
    })),
  };
}
