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
