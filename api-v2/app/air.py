"""Air quality for India: CAMS global atmospheric-composition forecast (Copernicus), via Open-Meteo's air-quality API.

A model estimate (~45 km), not a CPCB station measurement. Pollutant hours are turned into India's National AQI per
IST day (app/naqi.py). No CORE data is involved and CORE is not called.

- /api/v2/air/india: a 1-degree grid over India, AQI for today and the next two days (IST). ~990 locations, fetched
  in batches; cached for AIR_TTL_S (default 3 h) in-process and at the CDN (Cache-Control s-maxage).
- /api/v2/air/point: one location (rounded to 0.1 degree), the same three days with sub-indices and concentrations.
Failures are raised; no substitute data.
"""
from __future__ import annotations

import asyncio
import os
import time
from datetime import datetime, timezone

import httpx

from .naqi import daily

AQ_BASE = os.getenv("AIR_API_BASE", "https://air-quality-api.open-meteo.com/v1/air-quality")
AIR_TTL = float(os.getenv("AIR_TTL_S", str(3 * 3600)))
BATCH = 100
CONCURRENCY = 4
HOURLY = {"pm10": "pm10", "pm2_5": "pm2_5", "nitrogen_dioxide": "no2", "sulphur_dioxide": "so2", "ozone": "o3", "carbon_monoxide": "co"}
# India and its neighbourhood; the map draws district boundaries on top.
BBOX = (68.0, 6.0, 98.0, 37.0)  # west, south, east, north
STEP = 1.0
TRANSPORT: httpx.AsyncBaseTransport | None = None  # tests inject a mock transport
SOURCE = "CAMS global atmospheric composition forecast (Copernicus Atmosphere Monitoring Service), via Open-Meteo"
MODEL_NOTE = "Model estimate at ~45 km (CAMS global 0.4°), sampled on a 1° grid; not a CPCB station measurement."
LICENCE = "CAMS data: Copernicus licence; Open-Meteo: CC BY 4.0 (attribution required)."


class AirError(RuntimeError):
    def __init__(self, status: int | None, message: str):
        super().__init__(f"air-quality API: {message}")
        self.status = status
        self.message = message


def grid_points() -> tuple[list[float], list[float]]:
    w, s, e, n = BBOX
    nx = int(round((e - w) / STEP)) + 1
    ny = int(round((n - s) / STEP)) + 1
    lons = [round(w + i * STEP, 3) for i in range(nx)]
    lats = [round(s + j * STEP, 3) for j in range(ny)]
    return lats, lons


async def _fetch(lats: list[float], lons: list[float], transport: httpx.AsyncBaseTransport | None = None) -> list[dict]:
    params = {
        "latitude": ",".join(str(x) for x in lats), "longitude": ",".join(str(x) for x in lons),
        "hourly": ",".join(HOURLY), "domains": "cams_global", "timezone": "Asia/Kolkata", "forecast_days": "3",
    }
    r = None
    for attempt in (1, 2):
        try:
            async with httpx.AsyncClient(timeout=90.0, transport=transport or TRANSPORT, headers={"user-agent": "bwi-api-v2"}) as c:
                r = await c.get(AQ_BASE, params=params)
            break
        except httpx.TransportError as e:
            if attempt == 2:
                raise AirError(None, f"{type(e).__name__}: {e}") from e
            await asyncio.sleep(1.0)
    if r.status_code != 200:
        raise AirError(r.status_code, r.text[:300])
    j = r.json()
    return j if isinstance(j, list) else [j]


def _days(loc: dict) -> list[dict]:
    """Split one location's 72 hourly values into IST days and compute the AQI for each."""
    h = loc["hourly"]
    times: list[str] = h["time"]
    out: dict[str, dict[str, list]] = {}
    for k, t in enumerate(times):
        d = t[:10]
        day = out.setdefault(d, {v: [] for v in HOURLY.values()})
        for src, key in HOURLY.items():
            day[key].append(h.get(src, [None] * len(times))[k])
    return [{"date": d, **daily(v)} for d, v in sorted(out.items())]


async def india_grid(transport: httpx.AsyncBaseTransport | None = None) -> dict:
    lats, lons = grid_points()
    pts = [(la, lo) for la in lats for lo in lons]  # row-major, south -> north rows
    sem = asyncio.Semaphore(CONCURRENCY)

    async def batch(chunk):
        async with sem:
            return await _fetch([p[0] for p in chunk], [p[1] for p in chunk], transport)

    chunks = [pts[i:i + BATCH] for i in range(0, len(pts), BATCH)]
    results = await asyncio.gather(*(batch(c) for c in chunks))
    locs = [x for r in results for x in r]
    if len(locs) != len(pts):
        raise AirError(None, f"expected {len(pts)} locations, got {len(locs)}")
    per_loc = [_days(x) for x in locs]
    dates = [d["date"] for d in per_loc[0]][:3]
    aqi = [[(pl[i]["aqi"] if i < len(pl) else None) for pl in per_loc] for i in range(len(dates))]
    prominent = [[(pl[i]["prominent"] if i < len(pl) else None) for pl in per_loc] for i in range(len(dates))]
    return {
        "grid": {"bbox": [BBOX[0], BBOX[1], BBOX[2], BBOX[3]], "nx": len(lons), "ny": len(lats), "step_deg": STEP},
        "dates": dates, "aqi": aqi, "prominent": prominent,
        "index": "India National AQI (CPCB 2014): 24-h means for PM10, PM2.5, NO2, SO2; highest 8-h mean for O3 and CO",
        "source": SOURCE, "note": MODEL_NOTE, "licence": LICENCE,
        "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


async def point(lat: float, lon: float, transport: httpx.AsyncBaseTransport | None = None) -> dict:
    la, lo = round(lat, 1), round(lon, 1)
    loc = (await _fetch([la], [lo], transport))[0]
    return {"lat": la, "lon": lo, "grid_lat": loc.get("latitude"), "grid_lon": loc.get("longitude"), "days": _days(loc)[:3],
            "source": SOURCE, "note": "Model estimate at ~45 km (CAMS global 0.4°); not a CPCB station measurement.",
            "licence": LICENCE, "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}


class _Cache:
    def __init__(self):
        self.v: dict[str, tuple[float, dict]] = {}
        self.locks: dict[str, asyncio.Lock] = {}

    async def get(self, key: str, ttl: float, fetch):
        hit = self.v.get(key)
        if hit and hit[0] > time.time():
            return hit[1]
        async with self.locks.setdefault(key, asyncio.Lock()):
            hit = self.v.get(key)
            if hit and hit[0] > time.time():
                return hit[1]
            val = await fetch()
            self.v[key] = (time.time() + ttl, val)
            return val

    def clear(self):
        self.v.clear()


air_cache = _Cache()
