import assert from "node:assert/strict";
import { test } from "node:test";
import { aqCategory, km, nearestStation, stationsGeoJSON } from "../src/map/aq.ts";

const st = (station: string, lat: number, lon: number, aqi: number | null, stale = false) =>
  ({ station, city: "X", state: "Y", lat, lon, last_update: null, stale, aqi, category: aqi === null ? null : aqCategory(aqi), prominent: "pm2_5", sub_index: {}, reason: null });

test("CPCB category bands", () => {
  assert.deepEqual([0, 50, 51, 100, 101, 200, 201, 300, 301, 400, 401].map(aqCategory),
    ["Good", "Good", "Satisfactory", "Satisfactory", "Moderate", "Moderate", "Poor", "Poor", "Very Poor", "Very Poor", "Severe"]);
});

test("distance", () => {
  assert.ok(Math.abs(km(23.0225, 72.5714, 28.6139, 77.209) - 775) < 10); // Ahmedabad–Delhi ~775 km
});

test("nearest station skips stale and AQI-less stations and respects the radius", () => {
  const list = [st("near-stale", 23.02, 72.57, 150, true), st("near-noaqi", 23.03, 72.57, null), st("ok", 23.1, 72.6, 180), st("far", 25, 75, 90)];
  const n = nearestStation(list, 23.0225, 72.5714, 30)!;
  assert.equal(n.s.station, "ok");
  assert.equal(nearestStation(list, 10, 77, 30), null);
});

test("geojson colours only live readings", () => {
  const g = stationsGeoJSON([st("a", 1, 2, 237), st("b", 1, 2, 90, true)]);
  assert.equal(g.features[0].properties!.color, "#FF9900");
  assert.equal(g.features[1].properties!.color, "#64748b");
  assert.equal(g.features[1].properties!.live, 0);
});
