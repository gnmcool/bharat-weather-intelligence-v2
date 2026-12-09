"""Air endpoints with a mocked Open-Meteo transport (no network)."""
import httpx
import pytest
from fastapi.testclient import TestClient

from app import air, main

CALLS = []


def _loc(lat, lon, pm25):
    times = [f"2026-12-{8 + d:02d}T{h:02d}:00" for d in range(3) for h in range(24)]
    n = len(times)
    return {"latitude": lat, "longitude": lon, "hourly": {
        "time": times, "pm10": [pm25 * 1.6] * n, "pm2_5": [pm25] * n, "nitrogen_dioxide": [20.0] * n,
        "sulphur_dioxide": [10.0] * n, "ozone": [40.0] * n, "carbon_monoxide": [500.0] * n}}


def _handler(req: httpx.Request) -> httpx.Response:
    CALLS.append(req)
    q = req.url.params
    lats = [float(x) for x in q["latitude"].split(",")]
    lons = [float(x) for x in q["longitude"].split(",")]
    assert q["domains"] == "cams_global" and q["timezone"] == "Asia/Kolkata"
    body = [_loc(a, o, 150.0 if a >= 28 else 20.0) for a, o in zip(lats, lons)]
    return httpx.Response(200, json=body if len(body) > 1 else body[0])


@pytest.fixture
def client(monkeypatch):
    CALLS.clear()
    monkeypatch.setattr(air, "TRANSPORT", httpx.MockTransport(_handler))
    main._reset_for_tests()
    return TestClient(main.app)


def test_india_grid(client):
    r = client.get("/api/v2/air/india")
    assert r.status_code == 200
    assert "s-maxage" in r.headers["cache-control"]
    j = r.json()
    g = j["grid"]
    assert (g["nx"], g["ny"]) == (31, 32)
    assert j["dates"] == ["2026-12-08", "2026-12-09", "2026-12-10"]
    assert len(j["aqi"]) == 3 and len(j["aqi"][0]) == 31 * 32
    # row 0 is the south edge (6N): PM2.5 20 -> 33 but O3 40 -> 40 (Good); top row 37N: PM2.5 150 -> 323 (Very Poor)
    assert j["aqi"][0][0] == 40 and j["prominent"][0][0] == "o3" and j["aqi"][0][-1] == 323
    assert j["prominent"][0][-1] == "pm2_5"
    assert "not a CPCB" in j["note"]
    assert len(CALLS) == 10  # 992 points in batches of 100
    client.get("/api/v2/air/india")
    assert len(CALLS) == 10  # cached


def test_point(client):
    r = client.get("/api/v2/air/point", params={"lat": 23.0225, "lon": 72.5714})
    assert r.status_code == 200
    j = r.json()
    assert (j["lat"], j["lon"]) == (23.0, 72.6)
    assert len(j["days"]) == 3
    d = j["days"][0]
    assert d["category"] == "Good" and d["concentration"]["co"] == 0.5


def test_failure_is_502_without_data(client, monkeypatch):
    monkeypatch.setattr(air, "TRANSPORT", httpx.MockTransport(lambda req: httpx.Response(429, text="rate limited")))
    r = client.get("/api/v2/air/point", params={"lat": 23, "lon": 72})
    assert r.status_code == 502
    assert r.json()["detail"]["status"] == 429


def test_bad_params(client):
    assert client.get("/api/v2/air/point", params={"lat": 123, "lon": 72}).status_code == 422


# ---- CPCB stations (data.gov.in), mocked ----
from datetime import datetime, timedelta, timezone

from app import cpcb

IST = timezone(timedelta(hours=5, minutes=30))
SECRET = "test-key-0000"


def _rec(station, pol, avg, when, city="Delhi", lat="28.6", lon="77.2"):
    return {"country": "India", "state": "Delhi", "city": city, "station": station, "last_update": when,
            "latitude": lat, "longitude": lon, "pollutant_id": pol, "min_value": "1", "max_value": "999", "avg_value": avg}


def _cpcb_handler(req):
    assert req.url.params["api-key"] == SECRET
    now = datetime.now(IST).strftime("%d-%m-%Y %H:00:00")
    old = (datetime.now(IST) - timedelta(hours=6)).strftime("%d-%m-%Y %H:00:00")
    recs = [_rec("Pusa", p, v, now) for p, v in (("PM2.5", "237"), ("PM10", "209"), ("NO2", "18"), ("OZONE", "13"), ("CO", "91"))]
    recs += [_rec("Two only", p, v, now, lat="28.7") for p, v in (("PM2.5", "120"), ("NO2", "30"))]
    recs += [_rec("Old", p, v, old, lat="28.8") for p, v in (("PM2.5", "90"), ("PM10", "80"), ("NO2", "20"))]
    recs += [_rec("NA", "PM10", "NA", now, lat="NA")]
    off = int(req.url.params["offset"])
    return httpx.Response(200, json={"title": "t", "updated_date": "2026-12-09T09:02:45Z", "total": len(recs), "count": len(recs),
                                     "records": recs if off == 0 else []})


@pytest.fixture
def cpcb_client(monkeypatch):
    monkeypatch.setenv("DATA_GOV_IN_KEY", SECRET)
    monkeypatch.setattr(cpcb, "TRANSPORT", httpx.MockTransport(_cpcb_handler))
    main._reset_for_tests()
    return TestClient(main.app)


def test_stations(cpcb_client):
    r = cpcb_client.get("/api/v2/air/stations")
    assert r.status_code == 200
    j = r.json()
    by = {s["station"]: s for s in j["stations"]}
    assert set(by) == {"Pusa", "Two only", "Old"}  # station without coordinates dropped
    assert by["Pusa"]["aqi"] == 237 and by["Pusa"]["category"] == "Poor" and by["Pusa"]["prominent"] == "pm2_5" and not by["Pusa"]["stale"]
    assert by["Two only"]["aqi"] is None and "three pollutants" in by["Two only"]["reason"]
    assert by["Old"]["stale"] is True
    assert j["with_aqi"] == 1
    assert SECRET not in r.text


def test_stations_no_key(monkeypatch):
    monkeypatch.delenv("DATA_GOV_IN_KEY", raising=False)
    main._reset_for_tests()
    r = TestClient(main.app).get("/api/v2/air/stations")
    assert r.status_code == 502 and "not configured" in r.json()["detail"]["message"]


def test_stations_error_scrubs_key(cpcb_client, monkeypatch):
    monkeypatch.setattr(cpcb, "TRANSPORT", httpx.MockTransport(lambda req: httpx.Response(403, text=f"invalid key {SECRET}")))
    r = cpcb_client.get("/api/v2/air/stations")
    assert r.status_code == 502 and SECRET not in r.text and "***" in r.text
