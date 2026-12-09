// Citizen Home: AQI at the nearest CPCB station (measured). Hidden-free: when there is no station nearby it says so.
import { Wind } from "lucide-react";
import { istDateTime, num } from "../lib/format";
import { useApp } from "../lib/store";
import { useCore } from "../lib/useCore";
import { AQ_CATS, AQ_COLOR, nearestStation, POLLUTANT_LABEL } from "../map/aq";
import { v2 } from "../v2-api/client";
import type { V2Stations } from "../v2-api/types";

export default function AirNearYou() {
  const { place } = useApp();
  const aq = useCore<V2Stations>("v2:air-stations", v2.airStations);
  if (aq.state === "loading") return <div className="h-[76px] animate-pulse rounded-xl bg-surface" />;
  if (aq.state === "error") return <p className="text-[12.5px] text-muted" data-testid="air-near">Air quality unavailable right now ({aq.message}).</p>;
  const hit = nearestStation(aq.data.stations, place.lat, place.lon, 30);
  if (!hit) {
    return <p className="text-[13px] text-muted" data-testid="air-near" data-state="none"><Wind size={14} className="mr-1 inline" />No CPCB air-quality station with a current reading within 30 km of {place.name}.</p>;
  }
  const { s, km } = hit;
  const cat = AQ_CATS.find((c) => c.name === s.category)!;
  return (
    <div className="flex items-start gap-3 rounded-xl border border-line bg-surface p-3" data-testid="air-near" data-aqi={s.aqi}>
      <div className="flex h-14 w-14 shrink-0 flex-col items-center justify-center rounded-lg text-black" style={{ background: AQ_COLOR[cat.name] }}>
        <span className="text-[20px] font-semibold leading-none tabular-nums">{s.aqi}</span>
        <span className="text-[9.5px] font-medium uppercase">AQI</span>
      </div>
      <div className="min-w-0 text-[13px]">
        <div><span className="font-semibold">{cat.name}</span>{s.prominent && <span className="text-muted"> · mainly {POLLUTANT_LABEL[s.prominent] ?? s.prominent}</span>}</div>
        <div className="text-muted">{cat.advice}</div>
        <div className="mt-0.5 text-[11.5px] text-muted">{s.station}, {num(km, 0)} km away · measured {s.last_update ? istDateTime(s.last_update) : ""} · CPCB</div>
      </div>
    </div>
  );
}
