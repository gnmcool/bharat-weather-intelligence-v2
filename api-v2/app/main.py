"""Bharat Weather Intelligence V2 API (/api/v2).

A separate service. It reads CORE only through CORE's public /api/v1 over HTTP and never
changes CORE. Endpoints: /events, /evidence, /region/india/risks, /air/stations, /air/india, /air/point, /health.
Air quality is not CORE data: CPCB stations via data.gov.in (app/cpcb.py); CAMS model via Open-Meteo (app/air.py).
"""
from __future__ import annotations

import asyncio

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .catalogue import TITLE
from .config import settings
from .core_client import CoreError, cache, core
from .events import build_events
from .evidence import build_evidence
from .region import build_india_risks
from . import air, cpcb

VERSION = "m2"
app = FastAPI(title="Bharat Weather Intelligence V2 API", version=VERSION,
              description="Events, evidence and India district risk counts built on CORE /api/v1 (read-only).")
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins, allow_methods=["GET"], allow_headers=["*"])


def _core_fail(e: CoreError):
    # No substitute data: the failure is reported with the CORE endpoint that failed.
    raise HTTPException(status_code=502, detail={"error": "CORE API request failed", "core_endpoint": e.path,
                                                 "core_status": e.status, "message": e.message,
                                                 "note": "No substitute data is returned."})


@app.get("/api/v2/health")
async def health():
    try:
        h = await core.health()
        return {"status": "ok", "version": VERSION, "core_api_base": core.base, "core": h}
    except CoreError as e:
        return JSONResponse(status_code=503, content={"status": "core_unreachable", "version": VERSION, "core_api_base": core.base, "error": e.message})


@app.get("/api/v2/events")
async def events(lat: float = Query(..., ge=-90, le=90), lon: float = Query(..., ge=-180, le=180),
                 name: str | None = None, taluka: str | None = None):
    try:
        dash = await core.dashboard(lat, lon, name, taluka)
    except CoreError as e:
        _core_fail(e)
    return build_events(dash)


@app.get("/api/v2/evidence")
async def evidence(lat: float = Query(..., ge=-90, le=90), lon: float = Query(..., ge=-180, le=180),
                   risk: str = Query(..., description="CORE risk id, e.g. rain"), name: str | None = None, taluka: str | None = None):
    if risk not in TITLE:
        raise HTTPException(status_code=404, detail=f"Unknown risk '{risk}'. Known: {', '.join(TITLE)}")
    dash_t = asyncio.create_task(core.dashboard(lat, lon, name, taluka))
    gp_t = asyncio.create_task(core.grid_point(lat, lon))
    try:
        dash = await dash_t
    except CoreError as e:
        gp_t.cancel()
        _core_fail(e)
    gp, gp_err = None, None
    try:
        gp = await gp_t
    except CoreError as e:
        gp_err = e.message[:200]
    try:
        return build_evidence(risk, dash, gp, gp_err)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"CORE returned no '{risk}' risk for this location.")


_india: dict = {}


@app.get("/api/v2/region/india/risks")
async def india_risks():
    import time
    hit = _india.get("v")
    if hit and hit[0] > time.time():
        return hit[1]
    lock = _india.setdefault("lock", asyncio.Lock())
    async with lock:
        hit = _india.get("v")
        if hit and hit[0] > time.time():
            return hit[1]
        try:
            out = await build_india_risks(core)
        except CoreError as e:
            _core_fail(e)
        ttl = settings.region_ttl if out["coverage"]["complete"] else 60
        _india["v"] = (time.time() + ttl, out)
        return out


def _air_fail(e: "air.AirError"):
    raise HTTPException(status_code=502, detail={"error": "Air-quality source request failed", "status": e.status,
                                                 "message": e.message, "note": "No substitute data is returned."})


def _cached_json(body: dict, max_age: int) -> JSONResponse:
    return JSONResponse(body, headers={"Cache-Control": f"public, max-age=600, s-maxage={max_age}, stale-while-revalidate=3600"})


@app.get("/api/v2/air/india")
async def air_india():
    try:
        out = await air.air_cache.get("india", air.AIR_TTL, air.india_grid)
    except air.AirError as e:
        _air_fail(e)
    return _cached_json(out, int(air.AIR_TTL))


@app.get("/api/v2/air/point")
async def air_point(lat: float = Query(..., ge=-90, le=90), lon: float = Query(..., ge=-180, le=180)):
    la, lo = round(lat, 1), round(lon, 1)
    try:
        out = await air.air_cache.get(f"pt:{la}:{lo}", 3600, lambda: air.point(la, lo))
    except air.AirError as e:
        _air_fail(e)
    return _cached_json(out, 3600)


@app.get("/api/v2/air/stations")
async def air_stations():
    try:
        out = await air.air_cache.get("stations", 1200, cpcb.india_stations)
    except cpcb.StationError as e:
        raise HTTPException(status_code=502, detail={"error": "CPCB station request failed", "status": e.status,
                                                     "message": e.message, "note": "No substitute data is returned."})
    return _cached_json(out, 1200)


@app.get("/")
async def root():
    return {"service": "bwi-api-v2", "version": VERSION, "endpoints": ["/api/v2/health", "/api/v2/events", "/api/v2/evidence", "/api/v2/region/india/risks", "/api/v2/air/stations", "/api/v2/air/india", "/api/v2/air/point"],
            "core_api_base": core.base, "docs": "/docs"}


def _reset_for_tests():
    cache.clear()
    air.air_cache.clear()
    _india.clear()
