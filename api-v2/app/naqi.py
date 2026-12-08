"""India's National Air Quality Index (CPCB, 2014) from pollutant concentrations.

Breakpoints are CPCB's published health breakpoints (24-h averages; 8-h for O3 and CO, CO in mg/m3).
Sub-index within a band follows CPCB's worked example: PM2.5 = 150 ug/m3 -> 300 + (150 - 120) * 100 / 130 = 323.
Overall AQI = the highest sub-index, only when at least three pollutants are available and one is PM2.5 or PM10.
The Severe band (401-500) has no published upper concentration, so a Severe sub-index is reported as 401 and the
value is displayed as "401+" rather than invented.
"""
from __future__ import annotations

import math
from statistics import fmean

CATEGORIES = ["Good", "Satisfactory", "Moderate", "Poor", "Very Poor", "Severe"]
AQI_BANDS = [(0, 50), (51, 100), (101, 200), (201, 300), (301, 400), (401, 500)]

# Upper concentration of bands Good..Very Poor; above the last value is Severe.
BREAKPOINTS: dict[str, list[float]] = {
    "pm10": [50, 100, 250, 350, 430],
    "pm2_5": [30, 60, 90, 120, 250],
    "no2": [40, 80, 180, 280, 400],
    "so2": [40, 80, 380, 800, 1600],
    "o3": [50, 100, 168, 208, 748],
    "co": [1.0, 2.0, 10, 17, 34],  # mg/m3
}
AVERAGING = {"pm10": 24, "pm2_5": 24, "no2": 24, "so2": 24, "o3": 8, "co": 8}
SEVERE_SUBINDEX = 401


def sub_index(pollutant: str, conc: float | None) -> int | None:
    if conc is None or (isinstance(conc, float) and math.isnan(conc)) or conc < 0:
        return None
    bp = BREAKPOINTS[pollutant]
    lo_c, lo_i = 0.0, 0
    for k, hi_c in enumerate(bp):
        if conc <= hi_c:
            top = AQI_BANDS[k][1]
            if k == 0:
                return round(conc * top / hi_c)
            return round(lo_i + (conc - lo_c) * (top - lo_i) / (hi_c - lo_c))
        lo_c, lo_i = hi_c, AQI_BANDS[k][1]
    return SEVERE_SUBINDEX


def category(aqi: int | None) -> str | None:
    if aqi is None:
        return None
    for name, (_, hi) in zip(CATEGORIES, AQI_BANDS):
        if aqi <= hi:
            return name
    return "Severe"


def naqi(subs: dict[str, int | None]) -> tuple[int | None, str | None]:
    """(AQI, prominent pollutant) or (None, None) when CPCB's minimum-data rule is not met."""
    have = {p: v for p, v in subs.items() if v is not None}
    if len(have) < 3 or not ({"pm2_5", "pm10"} & have.keys()):
        return None, None
    p = max(have, key=lambda k: have[k])
    return have[p], p


def mean_24h(values: list[float | None], min_hours: int = 16) -> float | None:
    """24-h mean; CPCB-style completeness: at least 16 of 24 hourly values."""
    v = [x for x in values if x is not None]
    return fmean(v) if len(v) >= min_hours else None


def max_8h(values: list[float | None], min_hours: int = 6) -> float | None:
    """Highest 8-h running mean within the day; each window needs 6 of its 8 hourly values."""
    best = None
    for s in range(0, max(0, len(values) - 7)):
        w = [x for x in values[s:s + 8] if x is not None]
        if len(w) >= min_hours:
            m = fmean(w)
            best = m if best is None else max(best, m)
    return best


def daily(hourly: dict[str, list[float | None]]) -> dict:
    """One IST day of hourly concentrations (ug/m3; CO in ug/m3 as Open-Meteo gives it) -> AQI and its parts."""
    conc: dict[str, float | None] = {}
    for p in ("pm10", "pm2_5", "no2", "so2"):
        conc[p] = mean_24h(hourly.get(p, []))
    conc["o3"] = max_8h(hourly.get("o3", []))
    co = max_8h(hourly.get("co", []))
    conc["co"] = None if co is None else co / 1000.0  # ug/m3 -> mg/m3
    subs = {p: sub_index(p, c) for p, c in conc.items()}
    aqi, prominent = naqi(subs)
    return {"aqi": aqi, "category": category(aqi), "prominent": prominent, "sub_index": subs,
            "concentration": {p: (None if c is None else round(c, 2)) for p, c in conc.items()}}
