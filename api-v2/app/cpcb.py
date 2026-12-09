"""CPCB real-time station readings via data.gov.in (OGD Platform India).

Dataset: "Real time Air Quality Index from various locations" (CPCB), resource 3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69.
The API key is read from the DATA_GOV_IN_KEY environment variable (a Vercel secret). It is never logged, echoed or
returned; error messages are scrubbed of it. Measured values, not a model.
"""
from __future__ import annotations

import asyncio
import os
from datetime import datetime, timedelta, timezone

import httpx

from .naqi import category

IST = timezone(timedelta(hours=5, minutes=30))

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


NAQI_POLLUTANTS = ("pm10", "pm2_5", "no2", "so2", "co", "o3", "nh3")
STALE_H = 3


def _ist(ts: str | None) -> datetime | None:
    try:
        return datetime.strptime(ts or "", "%d-%m-%Y %H:%M:%S").replace(tzinfo=IST)
    except ValueError:
        return None


def station_aqi(st: dict, now: datetime | None = None) -> dict:
    """CPCB publishes each pollutant's sub-index; station AQI is the highest of them (CPCB rule: at least three
    pollutants, one of them PM2.5 or PM10)."""
    subs = {k: v["avg"] for k, v in st["pollutants"].items() if k in NAQI_POLLUTANTS and v.get("avg") is not None}
    ok = len(subs) >= 3 and ("pm2_5" in subs or "pm10" in subs)
    aqi = prominent = None
    if ok:
        prominent = max(subs, key=lambda k: subs[k])
        aqi = int(round(subs[prominent]))
    t = _ist(st.get("last_update"))
    now = now or datetime.now(IST)
    stale = t is None or (now - t).total_seconds() > STALE_H * 3600
    return {"station": st["station"], "city": st["city"], "state": st["state"], "lat": st["lat"], "lon": st["lon"],
            "last_update": t.isoformat() if t else None, "stale": stale,
            "aqi": aqi, "category": category(aqi) if aqi is not None else None, "prominent": prominent,
            "sub_index": {k: int(round(v)) for k, v in subs.items()},
            "reason": None if ok else "Fewer than three pollutants reported, or no PM2.5/PM10: CPCB does not compute an AQI."}


async def india_stations(transport: httpx.AsyncBaseTransport | None = None) -> dict:
    recs, meta = await raw_records(transport)
    now = datetime.now(IST)
    out = sorted((station_aqi(s, now) for s in stations(recs)), key=lambda x: (x["state"] or "", x["city"] or "", x["station"] or ""))
    return {"stations": out, "count": len(out), "with_aqi": sum(1 for x in out if x["aqi"] is not None and not x["stale"]),
            "index": "India National AQI (CPCB). Values are CPCB's published pollutant sub-indices (24-hour averages; 8-hour for CO and O3); station AQI is the highest sub-index.",
            "source": SOURCE, "licence": LICENCE, "dataset_updated": meta.get("updated_date"),
            "note": f"Measured at CPCB/SPCB stations. Readings older than {STALE_H} hours are marked stale and not coloured.",
            "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
