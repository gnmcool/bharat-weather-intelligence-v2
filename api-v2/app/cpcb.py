"""CPCB real-time station readings via data.gov.in (OGD Platform India).

Dataset: "Real time Air Quality Index from various locations" (CPCB), resource 3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69.
The API key is read from the DATA_GOV_IN_KEY environment variable (a Vercel secret). It is never logged, echoed or
returned; error messages are scrubbed of it. Measured values, not a model.
"""
from __future__ import annotations

import asyncio
import os
from datetime import datetime, timezone

import httpx

BASE = os.getenv("DATA_GOV_IN_BASE", "https://api.data.gov.in/resource/3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69")
PAGE = 1000
TRANSPORT: httpx.AsyncBaseTransport | None = None  # tests inject a mock transport
SOURCE = "Central Pollution Control Board (CPCB) continuous monitoring stations, via data.gov.in (OGD Platform India)"
LICENCE = "Government Open Data License - India"


class StationError(RuntimeError):
    def __init__(self, status: int | None, message: str):
        super().__init__(f"data.gov.in: {message}")
        self.status = status
        self.message = message


def _key() -> str:
    k = os.getenv("DATA_GOV_IN_KEY", "").strip()
    if not k:
        raise StationError(None, "DATA_GOV_IN_KEY is not configured on the server")
    return k


def _scrub(text: str, key: str) -> str:
    return text.replace(key, "***") if key else text


async def _page(c: httpx.AsyncClient, key: str, offset: int) -> dict:
    params = {"api-key": key, "format": "json", "limit": str(PAGE), "offset": str(offset)}
    for attempt in (1, 2):
        try:
            r = await c.get(BASE, params=params)
            break
        except httpx.TransportError as e:
            if attempt == 2:
                raise StationError(None, _scrub(f"{type(e).__name__}: {e}", key)) from None
            await asyncio.sleep(1.0)
    if r.status_code != 200:
        raise StationError(r.status_code, _scrub(r.text[:300], key))
    try:
        return r.json()
    except ValueError:
        raise StationError(r.status_code, "response was not JSON") from None


async def raw_records(transport: httpx.AsyncBaseTransport | None = None) -> tuple[list[dict], dict]:
    key = _key()
    async with httpx.AsyncClient(timeout=60.0, transport=transport or TRANSPORT, headers={"user-agent": "bwi-api-v2"}) as c:
        first = await _page(c, key, 0)
        recs = list(first.get("records") or [])
        total = int(first.get("total") or len(recs))
        offsets = list(range(PAGE, min(total, 20 * PAGE), PAGE))
        for j in await asyncio.gather(*(_page(c, key, o) for o in offsets)):
            recs.extend(j.get("records") or [])
    meta = {k: first.get(k) for k in ("title", "updated_date", "total", "count", "field") if k in first}
    return recs, meta


def _num(v):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x


POLLUTANT = {"PM2.5": "pm2_5", "PM10": "pm10", "NO2": "no2", "SO2": "so2", "CO": "co", "OZONE": "o3", "O3": "o3", "NH3": "nh3"}


def stations(recs: list[dict]) -> list[dict]:
    """One entry per station with each pollutant's min/max/avg exactly as CPCB publishes them."""
    by: dict[tuple, dict] = {}
    for r in recs:
        lat, lon = _num(r.get("latitude")), _num(r.get("longitude"))
        if lat is None or lon is None:
            continue
        k = (r.get("state"), r.get("city"), r.get("station"))
        s = by.setdefault(k, {"station": r.get("station"), "city": r.get("city"), "state": r.get("state"),
                              "lat": lat, "lon": lon, "last_update": r.get("last_update"), "pollutants": {}})
        p = POLLUTANT.get(str(r.get("pollutant_id", "")).strip().upper())
        if p:
            s["pollutants"][p] = {"min": _num(r.get("min_value")), "max": _num(r.get("max_value")), "avg": _num(r.get("avg_value"))}
    return list(by.values())


async def probe(transport: httpx.AsyncBaseTransport | None = None) -> dict:
    """Temporary preview-only check of the feed's shape. Returns no key material."""
    recs, meta = await raw_records(transport)
    st = stations(recs)
    pick = [s for s in st if (s["city"] or "") in ("Delhi", "Mumbai", "Ahmedabad", "Kolkata", "Chennai")][:12]
    return {"meta": meta, "records": len(recs), "stations": len(st), "sample_raw": recs[:3], "sample_stations": pick,
            "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
