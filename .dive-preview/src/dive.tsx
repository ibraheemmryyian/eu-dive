import { useEffect, useMemo, useRef, useState } from "react";
import { useSQLQuery, useDiveState } from "@motherduck/react-sql-query";
import {
  AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
} from "recharts";
import { Play, Pause, ArrowRight, MapPin, Factory, Recycle } from "lucide-react";

export const REQUIRED_DATABASES = [
  {
    type: "share",
    path: "md:_share/waste_atlas_share/6d90ba00-72b2-4d58-a4ca-b36e43e4d703",
    alias: "waste_atlas",
  },
];

const N = (v: unknown): number => (v != null ? Number(v) : 0);

const BG = "#070d1a";
const PANEL = "#0b1426";
const TEXT = "#e7edf7";
const MUTED = "#8fa3bf";
const FAINT = "#3b4d6b";
const AMBER = "#fcd34d";
const NHW_COLOR = "#38bdf8";
const HAZ_COLOR = "#fb7185";

const YEARS_MIN = 2007;
const YEARS_MAX = 2024;

// Map frame (Mercator), tuned to where E-PRTR facilities actually sit.
const LON0 = -11.5, LON1 = 35, LAT0 = 34.5, LAT1 = 71.2;
const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const MY0 = mercY(LAT0), MY1 = mercY(LAT1);

const INDUSTRIES = [
  "Energy", "Metals", "Minerals", "Chemicals", "Food & beverage",
  "Paper & wood", "Livestock", "Waste management", "Other",
];

const FLOWS = [
  { flow: "Slag to cement clinker substitute", from: "Metals", to: "Minerals" },
  { flow: "Fly ash and gypsum to cement and plasterboard", from: "Energy", to: "Minerals" },
  { flow: "Organic waste to biogas and heat", from: "Food & beverage", to: "Energy" },
  { flow: "Solvent residues to energy recovery", from: "Chemicals", to: "Energy" },
  { flow: "Wood residue to biomass fuel", from: "Paper & wood", to: "Energy" },
  { flow: "Food byproducts to animal feed", from: "Food & beverage", to: "Livestock" },
  { flow: "Manure to anaerobic digestion", from: "Livestock", to: "Energy" },
  { flow: "Manure to fertilizer feedstock", from: "Livestock", to: "Chemicals" },
];

const fmtTons = (t: number): string => {
  if (t >= 1e9) return (t / 1e9).toFixed(1) + "B";
  if (t >= 1e6) return (t / 1e6).toFixed(1) + "M";
  if (t >= 1e3) return (t / 1e3).toFixed(0) + "K";
  return t.toFixed(0);
};

type Cell = { x: number; y: number; tons: number; haz: boolean };
type ScreenPt = { sx: number; sy: number; tons: number; haz: boolean };

// Rough country-centroid markers for orientation (no basemap, labels only)
const LABELS: Array<[string, number, number]> = [
  ["ES", 40.0, -3.7], ["FR", 47.0, 2.5], ["UK", 52.8, -1.5], ["DE", 51.0, 10.0],
  ["IT", 42.8, 12.8], ["PL", 52.0, 19.3], ["SE", 60.5, 15.0], ["RO", 45.8, 25.0],
  ["GR", 39.0, 22.5], ["FI", 62.5, 26.0],
];

export default function WasteAtlas() {
  const [hazFilter, setHazFilter] = useDiveState<"all" | "nhw" | "haz">("haz", "all");
  const [industry, setIndustry] = useDiveState<string>("industry", "All");
  const [year, setYear] = useDiveState<number>("year", 0); // 0 = all years
  const [flowIdx, setFlowIdx] = useDiveState<number>("flow", 0);
  const [playing, setPlaying] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ptsRef = useRef<ScreenPt[]>([]);
  const [hover, setHover] = useState<{ x: number; y: number; tons: number; haz: boolean } | null>(null);

  const indCond = industry === "All" ? "" : ` AND industry = '${industry.replace(/'/g, "''")}'`;
  const hazCond = hazFilter === "all" ? "" : ` AND haz = ${hazFilter === "haz"}`;

  // KPIs (static, whole dataset)
  const kpi = useSQLQuery(`
    SELECT
      (SELECT SUM(tons) FROM "waste_atlas"."main"."trends") AS total_tons,
      (SELECT COUNT(DISTINCT company) FROM "waste_atlas"."main"."facility") AS facilities,
      (SELECT COUNT(DISTINCT country) FROM "waste_atlas"."main"."trends") AS countries,
      (SELECT SUM(tons_yr) FROM "waste_atlas"."main"."matches") AS match_tons
  `);

  // Map cells: every year at once, animated client-side
  const grid = useSQLQuery(`
    SELECT lat_g, lon_g, year, haz, SUM(tons) AS tons
    FROM "waste_atlas"."main"."grid"
    WHERE 1=1${indCond}${hazCond}
    GROUP BY 1,2,3,4
  `);

  // Yearly trend, split hazardous / non-hazardous
  const trend = useSQLQuery(`
    SELECT year,
      SUM(CASE WHEN haz THEN tons ELSE 0 END) AS haz_tons,
      SUM(CASE WHEN NOT haz THEN tons ELSE 0 END) AS nhw_tons
    FROM "waste_atlas"."main"."trends"
    WHERE 1=1${indCond}
    GROUP BY 1 ORDER BY 1
  `);

  const selectedFlow = FLOWS[Math.max(0, Math.min(FLOWS.length - 1, N(flowIdx)))];
  const matches = useSQLQuery(`
    SELECT p_company, country, tons_yr, c_company, dist_km
    FROM "waste_atlas"."main"."matches"
    WHERE flow = '${selectedFlow.flow}'
    ORDER BY tons_yr DESC LIMIT 4
  `);
  const flowAgg = useSQLQuery(`
    SELECT COUNT(*) AS n, SUM(tons_yr) AS tons, MEDIAN(dist_km) AS med_km
    FROM "waste_atlas"."main"."matches"
    WHERE flow = '${selectedFlow.flow}'
  `);

  // Index map rows by year for instant scrubbing
  const { byYear, allYears, maxTons } = useMemo(() => {
    const rows = Array.isArray(grid.data) ? grid.data : [];
    const byYear = new Map<number, Cell[]>();
    const allMap = new Map<string, Cell>();
    let maxTons = 1;
    for (const r of rows) {
      const lon = N(r.lon_g), lat = N(r.lat_g), t = N(r.tons), y = N(r.year);
      if (lon < LON0 || lon > LON1 || lat < LAT0 || lat > LAT1) continue;
      const haz = Boolean(r.haz);
      const cell: Cell = { x: lon, y: lat, tons: t, haz };
      if (!byYear.has(y)) byYear.set(y, []);
      byYear.get(y)!.push(cell);
      const k = lon + "," + lat + "," + (haz ? 1 : 0);
      const prev = allMap.get(k);
      if (prev) prev.tons += t; else allMap.set(k, { ...cell });
    }
    const allYears = [...allMap.values()];
    for (const c of allYears) if (c.tons > maxTons) maxTons = c.tons;
    return { byYear, allYears, maxTons };
  }, [grid.data]);

  // Animation loop
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      setYear((prev) => {
        const y = N(prev);
        if (y === 0 || y >= YEARS_MAX) return YEARS_MIN;
        return y + 1;
      });
    }, 700);
    return () => clearInterval(id);
  }, [playing, setYear]);

  // Canvas paint
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    const cells = N(year) === 0 ? allYears : (byYear.get(N(year)) ?? []);
    const px = (lon: number) => ((lon - LON0) / (LON1 - LON0)) * W;
    const py = (lat: number) => H - ((mercY(lat) - MY0) / (MY1 - MY0)) * H;
    let frameMax = 1;
    for (const c of cells) if (c.tons > frameMax) frameMax = c.tons;
    const logMax = Math.log10(frameMax + 1);

    ctx.globalCompositeOperation = "lighter";
    // Non-hazardous beneath, hazardous on top
    const ordered = cells.slice().sort((a, b) => Number(a.haz) - Number(b.haz));
    const pts: ScreenPt[] = [];
    for (const c of ordered) {
      const x = px(c.x), y = py(c.y);
      const m = Math.log10(c.tons + 1) / logMax; // 0..1
      const r = 0.8 + m * 5;
      const color = c.haz ? HAZ_COLOR : NHW_COLOR;
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.10 + m * 0.18;
      ctx.beginPath();
      ctx.arc(x, y, r * 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 0.35 + m * 0.45;
      ctx.beginPath();
      ctx.arc(x, y, Math.max(0.6, r * 0.7), 0, Math.PI * 2);
      ctx.fill();
      pts.push({ sx: x, sy: y, tons: c.tons, haz: c.haz });
    }
    ptsRef.current = pts;
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    // Faint country codes for orientation
    ctx.font = "10px ui-monospace, monospace";
    ctx.fillStyle = "#41557a";
    for (const [code, lat, lon] of LABELS) {
      ctx.fillText(code, px(lon), py(lat));
    }
  }, [byYear, allYears, maxTons, year]);

  const onMapMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * canvas.width;
    const my = ((e.clientY - rect.top) / rect.height) * canvas.height;
    let best: ScreenPt | null = null;
    let bestD = 100; // 10px radius squared
    for (const pt of ptsRef.current) {
      const d = (pt.sx - mx) * (pt.sx - mx) + (pt.sy - my) * (pt.sy - my);
      if (d < bestD) { bestD = d; best = pt; }
    }
    setHover(best ? {
      x: (best.sx / canvas.width) * rect.width,
      y: (best.sy / canvas.height) * rect.height,
      tons: best.tons, haz: best.haz,
    } : null);
  };

  const kpiRows = Array.isArray(kpi.data) ? kpi.data : [];
  const k = kpiRows[0] ?? {};
  const trendData = (Array.isArray(trend.data) ? trend.data : []).map((r) => ({
    year: String(N(r.year)),
    Hazardous: Math.round(N(r.haz_tons) / 1e6 * 10) / 10,
    "Non-hazardous": Math.round(N(r.nhw_tons) / 1e6 * 10) / 10,
  }));
  const matchRows = Array.isArray(matches.data) ? matches.data : [];
  const aggRows = Array.isArray(flowAgg.data) ? flowAgg.data : [];
  const agg = aggRows[0] ?? {};

  const kpis = [
    { label: "tons of waste tracked", value: kpi.isLoading ? null : fmtTons(N(k.total_tons)) },
    { label: "industrial facilities", value: kpi.isLoading ? null : N(k.facilities).toLocaleString() },
    { label: "countries, 2007-2024", value: kpi.isLoading ? null : String(N(k.countries)) },
    { label: "tons/yr matchable within 100 km", value: kpi.isLoading ? null : fmtTons(N(k.match_tons)) },
  ];

  const btn = (active: boolean) => ({
    background: active ? AMBER : "transparent",
    color: active ? "#1a1408" : MUTED,
    border: `1px solid ${active ? AMBER : FAINT}`,
    borderRadius: 999,
    padding: "3px 10px",
    fontSize: 11,
    cursor: "pointer",
    fontWeight: 600,
  });

  return (
    <div style={{ background: BG, color: TEXT, fontFamily: "ui-sans-serif, system-ui, sans-serif" }} className="p-6">
      {/* Header */}
      <p style={{ color: AMBER, letterSpacing: "0.35em", fontSize: 12, fontWeight: 700 }}>WASTE ATLAS</p>
      <h1 className="text-2xl font-bold mt-1" style={{ color: TEXT }}>
        Europe, drawn by its own industrial waste
      </h1>
      <p className="text-sm mt-2" style={{ color: MUTED, maxWidth: 640 }}>
        There is no basemap below. Every point of light is a real facility reporting waste
        transfers to the European Pollutant Release and Transfer Register — the continent
        emerges from 18 years of its own garbage.
      </p>

      {/* KPIs */}
      <div className="grid grid-cols-4 gap-8 mt-6 mb-6">
        {kpis.map((x) => (
          <div key={x.label}>
            {x.value == null ? (
              <div className="h-9 w-20 animate-pulse rounded" style={{ background: PANEL }} />
            ) : (
              <p className="text-3xl font-bold" style={{ color: TEXT }}>{x.value}</p>
            )}
            <p className="text-xs mt-1" style={{ color: MUTED }}>{x.label}</p>
          </div>
        ))}
      </div>

      {/* Map controls */}
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <button onClick={() => setPlaying(!playing)} title={playing ? "Pause" : "Play years"}
          style={{ ...btn(playing), display: "flex", alignItems: "center", gap: 4 }}>
          {playing ? <Pause size={11} /> : <Play size={11} />}
          {playing ? "pause" : "play"}
        </button>
        <input
          type="range" min={YEARS_MIN - 1} max={YEARS_MAX}
          value={N(year) === 0 ? YEARS_MIN - 1 : N(year)}
          onChange={(e) => { setPlaying(false); const v = Number(e.target.value); setYear(v < YEARS_MIN ? 0 : v); }}
          style={{ width: 170, accentColor: AMBER }}
        />
        <span style={{ color: AMBER, fontSize: 12, fontWeight: 700, width: 64 }}>
          {N(year) === 0 ? "2007-24" : String(N(year))}
        </span>
        <span style={{ color: FAINT }}>|</span>
        <button style={btn(hazFilter === "all")} onClick={() => setHazFilter("all")}>all waste</button>
        <button style={btn(hazFilter === "nhw")} onClick={() => setHazFilter("nhw")}>
          <span style={{ color: hazFilter === "nhw" ? "#1a1408" : NHW_COLOR }}>non-hazardous</span>
        </button>
        <button style={btn(hazFilter === "haz")} onClick={() => setHazFilter("haz")}>
          <span style={{ color: hazFilter === "haz" ? "#1a1408" : HAZ_COLOR }}>hazardous</span>
        </button>
        <select
          value={industry}
          onChange={(e) => setIndustry(e.target.value)}
          style={{ background: PANEL, color: TEXT, border: `1px solid ${FAINT}`, borderRadius: 6, fontSize: 11, padding: "3px 6px" }}
        >
          <option value="All">All industries</option>
          {INDUSTRIES.map((i) => <option key={i} value={i}>{i}</option>)}
        </select>
      </div>

      {/* Map */}
      <div style={{ position: "relative", border: `1px solid ${FAINT}`, borderRadius: 8, overflow: "hidden" }}>
        <canvas
          ref={canvasRef} width={756} height={430}
          style={{ width: "100%", display: "block", cursor: "crosshair" }}
          onMouseMove={onMapMove}
          onMouseLeave={() => setHover(null)}
        />
        {hover && (
          <div style={{
            position: "absolute", left: hover.x + 10, top: hover.y - 10,
            background: "rgba(11,20,38,0.95)", border: `1px solid ${FAINT}`,
            borderRadius: 6, padding: "4px 8px", fontSize: 11, color: TEXT,
            pointerEvents: "none", whiteSpace: "nowrap",
          }}>
            <span style={{ color: hover.haz ? HAZ_COLOR : NHW_COLOR, fontWeight: 700 }}>
              {hover.haz ? "hazardous" : "non-hazardous"}
            </span>{" "}
            ~{fmtTons(hover.tons)} tons {N(year) === 0 ? "(2007-24)" : `(${N(year)})`}
          </div>
        )}
        {grid.isLoading && (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: MUTED, fontSize: 13, background: "rgba(7,13,26,0.7)" }}>
            Lighting up {industry === "All" ? "Europe" : industry}...
          </div>
        )}
        <div style={{ position: "absolute", right: 10, bottom: 8, fontSize: 10, color: MUTED, display: "flex", gap: 12 }}>
          <span><span style={{ color: NHW_COLOR }}>●</span> non-hazardous</span>
          <span><span style={{ color: HAZ_COLOR }}>●</span> hazardous</span>
          <span>dot size = log tons</span>
        </div>
      </div>

      {/* Trend */}
      <h2 className="text-sm font-semibold mt-6 mb-1" style={{ color: TEXT }}>
        Reported off-site waste transfers, million tons per year
        {industry !== "All" ? ` — ${industry}` : ""}
      </h2>
      {trend.isLoading ? (
        <div className="animate-pulse rounded" style={{ background: PANEL, height: 140 }} />
      ) : (
        <ResponsiveContainer width="100%" height={140}>
          <AreaChart data={trendData} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#1b2942" />
            <XAxis dataKey="year" fontSize={10} stroke={MUTED} tickLine={false} />
            <YAxis fontSize={10} stroke={MUTED} tickLine={false} />
            <Tooltip
              contentStyle={{ background: PANEL, border: `1px solid ${FAINT}`, borderRadius: 6, fontSize: 11, color: TEXT }}
              formatter={(v: number, name: string) => [`${v}M tons`, name]}
            />
            <Area type="linear" dataKey="Non-hazardous" stackId="1" stroke={NHW_COLOR} fill={NHW_COLOR} fillOpacity={0.25} />
            <Area type="linear" dataKey="Hazardous" stackId="1" stroke={HAZ_COLOR} fill={HAZ_COLOR} fillOpacity={0.35} />
          </AreaChart>
        </ResponsiveContainer>
      )}

      {/* Matchmaker */}
      <div className="mt-6">
        <div className="flex items-center gap-2">
          <Recycle size={16} style={{ color: AMBER }} />
          <h2 className="text-sm font-semibold" style={{ color: TEXT }}>
            The Matchmaker — one plant's waste, the neighbor's feedstock
          </h2>
        </div>
        <p className="text-xs mt-1 mb-2" style={{ color: MUTED }}>
          Pairing each large non-hazardous waste producer (2018-2024) with its nearest plausible
          industrial off-taker. Pick a symbiosis route:
        </p>
        <div className="flex gap-1 flex-wrap mb-3">
          {FLOWS.map((f, i) => (
            <button key={f.flow} style={btn(N(flowIdx) === i)} onClick={() => setFlowIdx(i)}>
              {f.from} <ArrowRight size={9} style={{ display: "inline" }} /> {f.to}
            </button>
          ))}
        </div>
        <p className="text-xs mb-2" style={{ color: AMBER }}>
          {flowAgg.isLoading ? "..." : (
            <>
              {N(agg.n).toLocaleString()} producer-offtaker pairs found · {fmtTons(N(agg.tons))} tons/yr ·
              median distance {N(agg.med_km).toFixed(0)} km — {selectedFlow.flow.toLowerCase()}
            </>
          )}
        </p>
        <div className="grid grid-cols-2 gap-3">
          {matches.isLoading
            ? [0, 1, 2, 3].map((i) => <div key={i} className="animate-pulse rounded" style={{ background: PANEL, height: 84 }} />)
            : matchRows.map((m, i) => (
              <div key={i} className="rounded p-3" style={{ background: PANEL, border: `1px solid ${FAINT}` }}>
                <div className="flex items-center gap-1 text-xs" style={{ color: TEXT }}>
                  <Factory size={11} style={{ color: NHW_COLOR, flexShrink: 0 }} />
                  <span className="font-semibold truncate" title={String(m.p_company)}>{String(m.p_company)}</span>
                </div>
                <p className="text-xs mt-1" style={{ color: MUTED }}>
                  ships ~{fmtTons(N(m.tons_yr))} tons/yr of {selectedFlow.flow.toLowerCase()}
                </p>
                <div className="flex items-center gap-1 text-xs mt-1" style={{ color: TEXT }}>
                  <ArrowRight size={11} style={{ color: AMBER, flexShrink: 0 }} />
                  <span className="truncate" title={String(m.c_company)}>{String(m.c_company)}</span>
                </div>
                <p className="text-xs mt-1" style={{ color: MUTED }}>
                  <MapPin size={9} style={{ display: "inline" }} /> {N(m.dist_km).toFixed(1)} km away · {String(m.country)}
                </p>
              </div>
            ))}
        </div>
      </div>

      {/* Footer */}
      <p className="text-xs mt-6" style={{ color: FAINT }}>
        Data: European Pollutant Release and Transfer Register (E-PRTR), 2007-2024, via the{" "}
        <a href="https://symbioflows.com" target="_blank" rel="noopener noreferrer" style={{ color: MUTED, textDecoration: "underline" }}>
          SymbioFlows
        </a>{" "}
        industrial-symbiosis dataset on MotherDuck. Matches are proximity-based estimates, not commercial agreements.
      </p>
    </div>
  );
}
