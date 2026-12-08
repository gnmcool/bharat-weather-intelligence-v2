"""India NAQI (CPCB 2014) arithmetic."""
from app.naqi import category, daily, max_8h, mean_24h, naqi, sub_index


def test_cpcb_worked_example():
    # CPCB / IES Arthapedia: PM2.5 150 ug/m3 -> 300 + (150 - 120) * 100 / 130 = 323
    assert sub_index("pm2_5", 150) == 323


def test_band_edges_match_published_breakpoints():
    assert sub_index("pm2_5", 0) == 0
    assert sub_index("pm2_5", 30) == 50
    assert sub_index("pm2_5", 60) == 100
    assert sub_index("pm2_5", 90) == 200
    assert sub_index("pm2_5", 120) == 300
    assert sub_index("pm2_5", 250) == 400
    assert sub_index("pm2_5", 251) == 401  # Severe: no published upper bound, reported as 401+
    assert sub_index("pm10", 100) == 100 and sub_index("pm10", 250) == 200 and sub_index("pm10", 430) == 400
    assert sub_index("no2", 40) == 50 and sub_index("o3", 168) == 200 and sub_index("co", 2.0) == 100
    assert sub_index("so2", 1600) == 400
    assert sub_index("pm10", None) is None and sub_index("pm10", -1) is None


def test_categories():
    assert [category(x) for x in (0, 50, 51, 100, 101, 200, 201, 300, 301, 400, 401, 500)] == [
        "Good", "Good", "Satisfactory", "Satisfactory", "Moderate", "Moderate", "Poor", "Poor",
        "Very Poor", "Very Poor", "Severe", "Severe"]
    assert category(None) is None


def test_minimum_data_rule():
    # at least three pollutants, one of them PM2.5 or PM10
    assert naqi({"pm2_5": 120, "no2": 40, "o3": 60}) == (120, "pm2_5")
    assert naqi({"no2": 40, "o3": 60, "so2": 10}) == (None, None)
    assert naqi({"pm10": 80, "no2": 40, "o3": None}) == (None, None)
    assert naqi({"pm10": 80, "no2": 140, "o3": 60, "co": 30}) == (140, "no2")


def test_averaging_and_completeness():
    assert mean_24h([10.0] * 16 + [None] * 8) == 10.0
    assert mean_24h([10.0] * 15 + [None] * 9) is None
    vals = [10.0] * 12 + [100.0] * 8 + [10.0] * 4
    assert max_8h(vals) == 100.0
    assert max_8h([None] * 24) is None


def test_daily_uses_24h_and_8h_rules_and_co_units():
    h = {
        "pm2_5": [36.0] * 24, "pm10": [51.0] * 24, "no2": [30.0] * 24, "so2": [8.0] * 24,
        "o3": [40.0] * 16 + [120.0] * 8, "co": [400.0] * 24,  # CO ug/m3 -> 0.4 mg/m3
    }
    d = daily(h)
    assert d["concentration"]["co"] == 0.4
    assert d["concentration"]["o3"] == 120.0
    assert d["sub_index"]["pm2_5"] == 60  # 50 + (36-30)*50/30
    assert d["sub_index"]["o3"] == 129  # 100 + (120-100)*100/68 = 129.4
    assert (d["aqi"], d["category"], d["prominent"]) == (129, "Moderate", "o3")
