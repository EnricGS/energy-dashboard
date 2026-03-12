import { useState, useEffect, useCallback, useMemo } from 'react'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Cell,
  ResponsiveContainer, ComposedChart, Area, Line, ReferenceLine,
} from 'recharts'

// ─── Constants ───────────────────────────────────────────────────────────────

// Open-Meteo: gratuït, sense token, sense rate-limit
// shortwave_radiation = GHI (irradiació horitzontal global) en W/m² → ideal per placa plana 0°
const SOLAR_URL =
  '/api/solar/v1/forecast' +
  '?latitude=41.703&longitude=2.451' +
  '&hourly=shortwave_radiation' +
  '&timezone=Europe%2FMadrid' +
  '&forecast_days=1'
const REFRESH_MS = 30 * 60 * 1000  // 30 minuts

// URL dinàmica: REE apidatos — API oficial, sense token, preus en €/MWh
// geo_limit=peninsular → zona PCB (Península + Canàries + Balears)
function getPvpcUrl() {
  const today = new Date().toISOString().split('T')[0]  // YYYY-MM-DD
  return (
    `/api/pvpc/es/datos/mercados/precios-mercados-tiempo-real` +
    `?time_trunc=hour&start_date=${today}T00:00&end_date=${today}T23:59&geo_limit=peninsular`
  )
}

// ─── Data hook ───────────────────────────────────────────────────────────────

function useEnergyData() {
  const [pvpcRaw,    setPvpcRaw]    = useState(null)
  const [solarRaw,   setSolarRaw]   = useState(null)
  const [loading,    setLoading]    = useState(true)
  const [pvpcError,  setPvpcError]  = useState(null)
  const [solarError, setSolarError] = useState(null)
  const [lastUpdated, setLastUpdated] = useState(null)

  const fetchAll = useCallback(async () => {
    setLoading(true)
    setPvpcError(null)
    setSolarError(null)

    const [pvpcResult, solarResult] = await Promise.allSettled([
      fetch(getPvpcUrl(), { headers: { Accept: 'application/json' } }).then(r => {
        if (!r.ok) throw new Error(`PVPC HTTP ${r.status}`)
        return r.json()
      }),
      fetch(SOLAR_URL).then(r => {
        if (!r.ok) throw new Error(`Solar HTTP ${r.status}`)
        return r.json()
      }),
    ])

    if (pvpcResult.status === 'fulfilled') {
      setPvpcRaw(pvpcResult.value)
    } else {
      setPvpcError(pvpcResult.reason?.message ?? 'Error desconegut')
    }

    if (solarResult.status === 'fulfilled') {
      setSolarRaw(solarResult.value)
    } else {
      setSolarError(solarResult.reason?.message ?? 'Error desconegut')
    }

    setLastUpdated(new Date())
    setLoading(false)
  }, [])

  useEffect(() => {
    fetchAll()
    const timer = setInterval(fetchAll, REFRESH_MS)
    return () => clearInterval(timer)
  }, [fetchAll])

  return { pvpcRaw, solarRaw, loading, pvpcError, solarError, lastUpdated, refresh: fetchAll }
}

// ─── Data processors ─────────────────────────────────────────────────────────

/**
 * REE apidatos.ree.es — precios-mercados-tiempo-real
 * Resposta: { data: {…}, included: [ { id, type, attributes: { values: [{value, datetime}] } } ] }
 * Els valors venen en €/MWh → dividim per 1000 per obtenir €/kWh.
 * Busquem l'indicador PVPC (id "1013" o type que contingui "PVPC").
 */
function processPvpc(raw, currentHour) {
  if (!raw) return []

  // L'API pot posar les sèries a `included` o a `data.attributes.disaggregated`
  const candidates = raw.included ?? raw.data?.attributes?.disaggregated ?? []

  // Cerquem la sèrie PVPC; fallback a la primera sèrie disponible
  const pvpcItem =
    candidates.find(d => d.id === '1013' || d.id === 1013) ??
    candidates.find(d => (d.type ?? '').toUpperCase().includes('PVPC')) ??
    candidates.find(d => (d.attributes?.values?.length ?? 0) > 0)

  const values = pvpcItem?.attributes?.values ?? []
  if (!values.length) return []

  // €/MWh → €/kWh
  const items = values
    .map(v => {
      const hourNum = new Date(v.datetime).getHours()
      return {
        hourNum,
        label:     String(hourNum).padStart(2, '0') + 'h',
        price:     +(v.value / 1000).toFixed(6),
        isCurrent: hourNum === currentHour,
        isPast:    hourNum < currentHour,
        tier:      'normal',
      }
    })
    .sort((a, b) => a.hourNum - b.hourNum)

  if (!items.length) return []

  // Color tiers: 25% més barat → verd, 25% més car → vermell
  const sorted   = [...items].sort((a, b) => a.price - b.price)
  const cheapCut = sorted[Math.floor(sorted.length * 0.25)]?.price ?? -Infinity
  const expCut   = sorted[Math.floor(sorted.length * 0.75)]?.price ??  Infinity

  return items.map(h => ({
    ...h,
    tier: h.price <= cheapCut ? 'cheap'
        : h.price >= expCut   ? 'expensive'
        : 'normal',
  }))
}

// Potència instal·lada de la planta solar (kWp)
const INSTALLED_KWP = 380

/**
 * Open-Meteo retorna:
 * { hourly: { time: ["2026-03-12T00:00", …], shortwave_radiation: [0, 0, …, 650, …] } }
 * time és hora local (Europe/Madrid). shortwave_radiation en W/m² (GHI).
 *
 * Producció estimada (kW) = (GHI / 1000) × kWp instal·lats
 *   → a 1000 W/m² (STC, cel net) la planta produeix exactament 380 kW
 *   → a 500 W/m² produeix 190 kW, etc.
 */
function processSolar(raw, currentHour) {
  const times     = raw?.hourly?.time
  const radiation = raw?.hourly?.shortwave_radiation
  if (!times?.length || !radiation?.length) return []

  return times.map((t, i) => {
    const hourNum = parseInt(t.split('T')[1].split(':')[0], 10)
    const rad     = radiation[i] ?? 0
    const kw      = Math.round((rad / 1000) * INSTALLED_KWP * 10) / 10  // 1 decimal
    return {
      hourNum,
      label:     String(hourNum).padStart(2, '0') + 'h',
      radWm2:    Math.round(rad),   // W/m² per al tooltip
      kw,                           // kW produïts
      isCurrent: hourNum === currentHour,
    }
  }).sort((a, b) => a.hourNum - b.hourNum)
}

// ─── Consum simulat + dades combinades ───────────────────────────────────────

// Generador pseudo-aleatori amb llavor (LCG) → valors estables per a la mateixa data
function seededRand(seed) {
  let s = Math.abs(seed | 0) || 1
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0
    return (s >>> 0) / 0x100000000
  }
}

/**
 * Genera 96 valors de consum (un cada 15 min) per al dia indicat.
 * extraSeed permet regenerar una nova simulació sense canviar de data.
 * Franges:
 *   00:00 – 06:00  → 20–100 kW  (nit)
 *   06:01 – 22:00  → 40–200 kW  (dia)
 *   22:01 – 23:59  → 20–100 kW  (nit)
 */
function generateConsumption(dateStr, extraSeed = 0) {
  const dateSeed = [...dateStr].reduce((acc, c) => (acc * 31 + c.charCodeAt(0)) | 0, 17)
  const seed = (dateSeed ^ (extraSeed * 2654435761)) | 0
  const rng  = seededRand(seed)
  return Array.from({ length: 96 }, (_, slot) => {
    const h   = Math.floor(slot / 4)
    const m   = (slot % 4) * 15
    const min = h * 60 + m
    // 06:01→22:00 = minuts 361→1320; primer slot de dia: 375 (06:15)
    const isDay    = min > 360 && min <= 1320
    const [lo, hi] = isDay ? [40, 200] : [20, 100]
    return {
      slot,
      label:         `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
      hourNum:       h,
      consumptionKW: Math.round(lo + rng() * (hi - lo)),
    }
  })
}

/**
 * Combina consum (15 min) + solar (horari interpolat linealment a 15 min).
 * gridKW = max(0, consumptionKW − solarKW)  →  energia que ha d'aportar la xarxa.
 */
function buildChartData(solarHourly, consumptionSlots) {
  return consumptionSlots.map(({ slot, label, hourNum, consumptionKW }) => {
    const h    = Math.floor(slot / 4)
    const frac = (slot % 4) / 4
    const curr = solarHourly.find(s => s.hourNum === h)?.kw     ?? 0
    const next = solarHourly.find(s => s.hourNum === h + 1)?.kw ?? 0
    const solarKW = Math.max(0, Math.round((curr + (next - curr) * frac) * 10) / 10)
    const gridKW  = Math.max(0, Math.round((consumptionKW - solarKW) * 10) / 10)
    return { label, hourNum, solarKW, consumptionKW, gridKW }
  })
}

// ─── Battery simulation ───────────────────────────────────────────────────────

const BATT_CAP_KWH    = 1000   // kWh — capacitat total
const BATT_MAX_KW     = 400    // kW  — potència màx càrrega/descàrrega
const GRID_MAX_KW     = 230    // kW  — màxim importació de xarxa
const BATT_INIT_PCT   = 50     // %   — SoC a les 00:00
const BATT_TARGET_PCT = 50     // %   — SoC objectiu a les 23:59

/**
 * Simula la gestió d'una bateria de 1 MWh / 400 kW al llarg del dia.
 *
 * Estratègia (per tercils de preu):
 *   · Hores cares   → descarregar per minimitzar importació de xarxa
 *   · Hores barates → carregar de surplus solar i, si cap, de xarxa (≤ 230 kW)
 *   · Hores normals → carregar només del surplus solar
 *
 * Restriccions dures:
 *   SoC ∈ [0, 1000 kWh] · Potència ∈ [0, 400 kW] · Grid ∈ [0, 230 kW]
 *
 * Ajust iteratiu (≤ 30 iter, tolerància ±5 kWh) per arribar a SoC final ≈ 50 %.
 */
function simulateBattery(chartData, pvpcHours, initPctParam = BATT_INIT_PCT, targetPctParam = BATT_TARGET_PCT) {
  if (!chartData.length || !pvpcHours.length) return []

  const initSoC   = BATT_CAP_KWH * initPctParam   / 100
  const targetSoC = BATT_CAP_KWH * targetPctParam / 100

  // Classificació de preus per tercils
  const sortedP  = pvpcHours.map(h => h.price).sort((a, b) => a - b)
  const cheapCut = sortedP[Math.floor(sortedP.length / 3)]     ?? 0
  const expCut   = sortedP[Math.floor(sortedP.length * 2 / 3)] ?? Infinity

  const slots = chartData.map(s => {
    const price = pvpcHours.find(h => h.hourNum === s.hourNum)?.price ?? 0
    return { ...s, price, isCheap: price <= cheapCut, isExp: price >= expCut }
  })

  // Una passada de simulació amb factors d'escala ajustables
  function run(gcs /* gridChargeScale */, ds /* dischargeScale */) {
    let soc = initSoC
    return slots.map(({ label, hourNum, price, solarKW, consumptionKW, isCheap, isExp }) => {
      const surplus = Math.max(0, solarKW - consumptionKW)
      const deficit = Math.max(0, consumptionKW - solarKW)

      // La bateria només pot fer UNA cosa per slot: descarregar, carregar o res.
      let chargeKW    = 0
      let dischargeKW = 0

      if (isExp && deficit > 0) {
        // ── Descàrrega: hora cara i hi ha dèficit → descarreguem, no carregem
        const maxD  = Math.min(BATT_MAX_KW, soc / 0.25)
        dischargeKW = Math.min(maxD, deficit) * ds
      } else {
        // ── Càrrega: surplus solar (sempre) + xarxa (hores barates)
        //    (mai simultàniament amb descàrrega)
        if (surplus > 0) {
          chargeKW = Math.min(BATT_MAX_KW, (BATT_CAP_KWH - soc) / 0.25, surplus)
        }
        if (isCheap) {
          const gridLeft = GRID_MAX_KW - deficit   // espai disponible de xarxa
          const roomKW   = Math.min(
            BATT_MAX_KW - chargeKW,
            (BATT_CAP_KWH - soc) / 0.25 - chargeKW,
          )
          chargeKW += Math.max(0, Math.min(roomKW, gridLeft) * gcs)
        }
      }

      // ── Garantim grid ≤ 230 kW
      // gridKW = consum + càrrega bateria − solar − descàrrega bateria
      let gridKW = Math.max(0, consumptionKW + chargeKW - solarKW - dischargeKW)
      if (gridKW > GRID_MAX_KW) {
        chargeKW = Math.max(0, chargeKW - (gridKW - GRID_MAX_KW))
        gridKW   = GRID_MAX_KW
      }

      soc = Math.max(0, Math.min(BATT_CAP_KWH, soc + (chargeKW - dischargeKW) * 0.25))

      const r = v => Math.round(v * 10) / 10
      return {
        label, hourNum, price,
        solarKW:       r(solarKW),         // necessari per al gràfic solar
        consumptionKW: r(consumptionKW),   // necessari per al gràfic solar
        chargeKW:      r(chargeKW),
        dischargeKW:   r(dischargeKW),
        dischKW:       r(-dischargeKW),    // valor negatiu per a l'àrea del gràfic
        gridKW:        r(gridKW),
        socKWh:        Math.round(soc),
        socPct:        Math.round(soc / BATT_CAP_KWH * 100),
      }
    })
  }

  // Ajust iteratiu fins que SoC final ≈ target (±5 kWh)
  let gcs = 1.0, ds = 1.0
  let results = run(gcs, ds)
  for (let i = 0; i < 30; i++) {
    const endSoC = results.at(-1)?.socKWh ?? initSoC
    const diff   = endSoC - targetSoC
    if (Math.abs(diff) < 5) break
    if (diff > 0) gcs = Math.max(0, gcs - 0.04)   // carregat de més → menys càrrega de xarxa
    else          ds  = Math.max(0, ds  - 0.04)   // descarregat de més → menys descàrrega
    results = run(gcs, ds)
  }
  return results
}

// ─── Bar colour helper ────────────────────────────────────────────────────────

function barColor(entry) {
  if (entry.isCurrent) return '#3b82f6'   // blue-500
  if (entry.tier === 'cheap')     return '#22c55e'   // green-500
  if (entry.tier === 'expensive') return '#ef4444'   // red-500
  return '#64748b'                         // slate-500
}

// ─── Custom tooltips ─────────────────────────────────────────────────────────

function PriceTooltip({ active, payload }) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  return (
    <div className="bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 shadow-xl text-sm">
      <p className="text-white font-semibold mb-1">{d.label}</p>
      <p className="text-yellow-300 font-mono">{d.price.toFixed(5)} €/kWh</p>
      {d.isCurrent && <p className="text-blue-400 text-xs mt-1">← Hora actual</p>}
      {d.isPast    && <p className="text-gray-500 text-xs mt-1">Hora passada</p>}
      <p className="text-gray-400 text-xs mt-1 capitalize">{
        d.tier === 'cheap'     ? '✅ Tarifa barata'   :
        d.tier === 'expensive' ? '🔴 Tarifa cara'     : '⚪ Tarifa normal'
      }</p>
    </div>
  )
}

function SolarTooltip({ active, payload }) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  return (
    <div className="bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 shadow-xl text-sm space-y-0.5">
      <p className="text-white font-semibold mb-1">{d.label}</p>
      <p className="text-orange-300 font-mono">☀️ Solar:  {d.solarKW} kW</p>
      <p className="text-white/70 font-mono">🏠 Consum: {d.consumptionKW} kW</p>
      <p className="text-red-300 font-mono">🔌 Xarxa:  {d.gridKW} kW</p>
    </div>
  )
}

function BatteryTooltip({ active, payload }) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  return (
    <div className="bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 shadow-xl text-sm space-y-0.5">
      <p className="text-white font-semibold mb-1">{d.label}</p>
      <p className="text-cyan-300 font-mono">🔋 {d.socPct}% — {d.socKWh} kWh</p>
      {d.chargeKW    > 0 && <p className="text-green-300 font-mono">⬆️ Càrrega:    +{d.chargeKW} kW</p>}
      {d.dischargeKW > 0 && <p className="text-red-300   font-mono">⬇️ Descàrrega: −{d.dischargeKW} kW</p>}
      <p className="text-gray-500 text-xs mt-0.5">Xarxa (amb bat.): {d.gridKW} kW · {d.price?.toFixed(5)} €/kWh</p>
    </div>
  )
}

// ─── Summary card ─────────────────────────────────────────────────────────────

function SummaryCard({ icon, title, value, sub, accent = 'text-white' }) {
  return (
    <div className="bg-gray-800 rounded-xl px-4 py-3 border border-gray-700 flex flex-col gap-0.5">
      <p className="text-gray-400 text-xs font-medium uppercase tracking-wide">{icon} {title}</p>
      <p className={`text-xl font-bold font-mono ${accent}`}>{value}</p>
      {sub && <p className="text-gray-500 text-xs">{sub}</p>}
    </div>
  )
}

// ─── Error banner ─────────────────────────────────────────────────────────────

function ErrorBanner({ source, message }) {
  return (
    <div className="bg-red-950 border border-red-700 rounded-lg px-4 py-3 text-sm text-red-300 flex items-start gap-2">
      <span className="mt-px">⚠️</span>
      <span><strong>{source}:</strong> {message}</span>
    </div>
  )
}

// ─── Spinner ──────────────────────────────────────────────────────────────────

function Spinner() {
  return (
    <div className="flex flex-col items-center justify-center h-64 gap-4">
      <div className="w-10 h-10 border-4 border-gray-600 border-t-blue-500 rounded-full animate-spin" />
      <p className="text-gray-400 text-sm">Carregant dades…</p>
    </div>
  )
}

// ─── Legend item ──────────────────────────────────────────────────────────────

function Legend({ color, label }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-gray-400">
      <span className="w-3 h-3 rounded-sm inline-block flex-shrink-0" style={{ background: color }} />
      {label}
    </span>
  )
}

// ─── Main App ─────────────────────────────────────────────────────────────────

export default function App() {
  const { pvpcRaw, solarRaw, loading, pvpcError, solarError, lastUpdated, refresh } = useEnergyData()
  const [now, setNow] = useState(new Date())

  // ── Paràmetres bateria / simulació ──
  const [initPct,   setInitPct]   = useState(BATT_INIT_PCT)
  const [targetPct, setTargetPct] = useState(BATT_TARGET_PCT)
  const [simSeed,   setSimSeed]   = useState(0)

  // Tick every minute so "current hour" indicator stays accurate
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000)
    return () => clearInterval(t)
  }, [])

  const currentHour = now.getHours()
  const todayStr    = now.toISOString().split('T')[0]   // YYYY-MM-DD

  const pvpc  = useMemo(() => processPvpc(pvpcRaw, currentHour), [pvpcRaw, currentHour])
  // solar horari (per al resum de targetes)
  const solar = useMemo(() => processSolar(solarRaw, currentHour), [solarRaw, currentHour])
  // consum simulat: llavor = data + simSeed (canvi de seed → nova simulació)
  const consumption = useMemo(() => generateConsumption(todayStr, simSeed), [todayStr, simSeed])
  // dades combinades a 15 min per al gràfic solar
  const chartData = useMemo(() => buildChartData(solar, consumption), [solar, consumption])
  // simulació de la bateria (1 MWh / 400 kW)
  const batteryData = useMemo(
    () => simulateBattery(chartData, pvpc, initPct, targetPct),
    [chartData, pvpc, initPct, targetPct],
  )

  // ── Cost total diari de la xarxa (amb bateria) ──
  // batteryData ja té gridKW corregit (consum + càrrega bat − solar − descàrrega bat)
  // i el camp price embedit, per tant podem sumar directament.
  const totalGridCost = useMemo(() => {
    if (batteryData.length) {
      return batteryData.reduce((sum, slot) => sum + slot.gridKW * 0.25 * slot.price, 0)
    }
    // Fallback sense bateria (si pvpc no disponible)
    if (!chartData.length || !pvpc.length) return null
    return chartData.reduce((sum, slot) => {
      const price = pvpc.find(h => h.hourNum === slot.hourNum)?.price ?? 0
      return sum + slot.gridKW * 0.25 * price
    }, 0)
  }, [batteryData, chartData, pvpc])

  // ── Summary values ──
  const currentPvpc   = pvpc.find(h => h.hourNum === currentHour)
  const cheapestHour  = pvpc.reduce((best, h) => !best || h.price < best.price ? h : best, null)
  const peakSolarHour = solar.reduce((best, h) => !best || h.kw > best.kw ? h : best, null)

  // Etiquetes de referència (han de coincidir amb el format del dataKey "label")
  const currentLabel    = String(currentHour).padStart(2, '0') + 'h'     // per al gràfic PVPC
  const currentLabel15  = String(currentHour).padStart(2, '0') + ':00'   // per al gràfic solar (15 min)

  // Dades pel gràfic solar: usem batteryData quan disponible perquè el seu
  // gridKW ja inclou l'efecte de la bateria (+ càrrega, − descàrrega).
  // Fallback a chartData si pvpc no s'ha carregat encara.
  const solarChartData = batteryData.length > 0 ? batteryData : chartData

  // Ticks horaris pels eixos X dels gràfics de 15 min (96 slots → 24 etiquetes)
  const hourlyTicks = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`)

  return (
    <div className="min-h-screen bg-gray-900 text-white">
      <div className="max-w-screen-2xl mx-auto px-4 py-3 flex flex-col gap-3">

        {/* ── Header compact ── */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-bold tracking-tight leading-tight">
              ⚡ Dashboard Energètic
            </h1>
            <p className="text-gray-500 text-xs">
              PVPC zona PCB · Solar Santa Maria de Palautordera (41.703°N, 2.451°E)
            </p>
          </div>
          <div className="flex items-center gap-3">
            {lastUpdated && (
              <p className="text-gray-600 text-xs hidden sm:block">
                Act: {lastUpdated.toLocaleTimeString('ca-ES')} · auto 30 min
              </p>
            )}
            <button
              onClick={refresh}
              disabled={loading}
              className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed
                         text-white text-xs font-medium px-3 py-1.5 rounded-lg transition-colors"
            >
              {loading ? '⏳' : '↻ Actualitzar'}
            </button>
          </div>
        </div>

        {/* ── Error banners ── */}
        {pvpcError  && <ErrorBanner source="PVPC"  message={pvpcError}  />}
        {solarError && <ErrorBanner source="Solar" message={solarError} />}

        {/* ── Loading ── */}
        {loading && <Spinner />}

        {/* ── Content ── */}
        {!loading && (
          <>
            {/* Summary cards — 4 columnes compactes */}
            <div className="grid grid-cols-4 gap-3">
              <SummaryCard
                icon="💶"
                title="Preu actual PVPC"
                value={currentPvpc ? `${currentPvpc.price.toFixed(5)} €/kWh` : '—'}
                sub={`Hora ${String(currentHour).padStart(2,'0')}:00 – ${String(currentHour+1).padStart(2,'0')}:00`}
                accent={
                  currentPvpc?.tier === 'cheap'     ? 'text-green-400' :
                  currentPvpc?.tier === 'expensive' ? 'text-red-400'   : 'text-yellow-300'
                }
              />
              <SummaryCard
                icon="🟢"
                title="Hora més barata avui"
                value={cheapestHour ? cheapestHour.label : '—'}
                sub={cheapestHour ? `${cheapestHour.price.toFixed(5)} €/kWh` : undefined}
                accent="text-green-400"
              />
              <SummaryCard
                icon="☀️"
                title="Hora amb més sol"
                value={peakSolarHour ? peakSolarHour.label : '—'}
                sub={peakSolarHour ? `${peakSolarHour.kw} kW · ${peakSolarHour.radWm2} W/m² GHI` : 'Sense dades'}
                accent="text-orange-400"
              />
              <SummaryCard
                icon="💸"
                title="Cost xarxa avui"
                value={totalGridCost !== null ? `${totalGridCost.toFixed(2)} €` : '—'}
                sub={totalGridCost !== null ? 'consum simulat × preu PVPC' : undefined}
                accent="text-yellow-300"
              />
            </div>

            {/* ── Controls bateria / simulació ── */}
            <div className="bg-gray-800 rounded-xl px-4 py-3 border border-gray-700 flex flex-wrap items-center gap-4">
              {/* SoC inicial */}
              <label className="flex items-center gap-2 text-xs text-gray-300">
                <span className="text-gray-400 whitespace-nowrap">🔋 SoC inici:</span>
                <input
                  type="range" min={0} max={100} step={5} value={initPct}
                  onChange={e => setInitPct(+e.target.value)}
                  className="w-24 accent-cyan-400"
                />
                <span className="font-mono text-cyan-300 w-8 text-right">{initPct}%</span>
              </label>

              {/* SoC objectiu */}
              <label className="flex items-center gap-2 text-xs text-gray-300">
                <span className="text-gray-400 whitespace-nowrap">🎯 SoC fi:</span>
                <input
                  type="range" min={0} max={100} step={5} value={targetPct}
                  onChange={e => setTargetPct(+e.target.value)}
                  className="w-24 accent-cyan-400"
                />
                <span className="font-mono text-cyan-300 w-8 text-right">{targetPct}%</span>
              </label>

              {/* Separador */}
              <div className="flex-1" />

              {/* Botó nova simulació */}
              <button
                onClick={() => setSimSeed(s => s + 1)}
                className="bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium
                           px-3 py-1.5 rounded-lg transition-colors whitespace-nowrap"
              >
                🎲 Nova simulació de consum
              </button>
            </div>

            {/* ── Gràfiques en paral·lel ── */}
            <div className="grid grid-cols-2 gap-3">

              {/* PVPC Price Chart */}
              <div className="bg-gray-800 rounded-xl p-3 border border-gray-700">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div>
                    <h2 className="text-sm font-semibold">Preu PVPC per hora — avui</h2>
                    <p className="text-gray-400 text-xs">€/kWh · Zona PCB</p>
                  </div>
                  <div className="flex flex-wrap justify-end gap-x-3 gap-y-1">
                    <Legend color="#22c55e" label="Barat" />
                    <Legend color="#ef4444" label="Car"   />
                    <Legend color="#3b82f6" label="Ara"   />
                  </div>
                </div>

                {pvpc.length > 0 ? (
                  <ResponsiveContainer width="100%" height={190}>
                    <BarChart data={pvpc} margin={{ top: 2, right: 2, left: 2, bottom: 2 }} barCategoryGap="15%">
                      <CartesianGrid strokeDasharray="3 3" stroke="#374151" vertical={false} />
                      <XAxis
                        dataKey="label"
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        axisLine={{ stroke: '#374151' }}
                        tickLine={false}
                        ticks={hourlyTicks}
                      />
                      <YAxis
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        tickFormatter={v => v.toFixed(2)}
                        axisLine={false}
                        tickLine={false}
                        width={36}
                      />
                      <Tooltip content={<PriceTooltip />} cursor={{ fill: 'rgba(255,255,255,0.04)' }} />
                      <Bar dataKey="price" radius={[2, 2, 0, 0]} maxBarSize={28}>
                        {pvpc.map((entry, i) => (
                          <Cell
                            key={`cell-${i}`}
                            fill={barColor(entry)}
                            fillOpacity={entry.isPast && !entry.isCurrent ? 0.35 : 1}
                          />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <p className="text-gray-500 text-sm text-center py-12">
                    {pvpcError ? 'Error carregant dades.' : 'Sense dades.'}
                  </p>
                )}
              </div>

              {/* Solar Chart */}
              <div className="bg-gray-800 rounded-xl p-3 border border-gray-700">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div>
                    <h2 className="text-sm font-semibold">Energia solar vs consum — avui (15 min)</h2>
                    <p className="text-gray-400 text-xs">{INSTALLED_KWP} kWp · consum simulat · xarxa = dèficit solar</p>
                  </div>
                  <div className="flex flex-wrap justify-end gap-x-3 gap-y-1">
                    <Legend color="#f59e0b" label="Solar"  />
                    <Legend color="rgba(255,255,255,0.55)" label="Consum" />
                    <Legend color="#ef4444" label="Xarxa"  />
                  </div>
                </div>

                {solarChartData.length > 0 ? (
                  <ResponsiveContainer width="100%" height={190}>
                    <ComposedChart data={solarChartData} margin={{ top: 12, right: 2, left: 2, bottom: 2 }}>
                      <defs>
                        <linearGradient id="solarGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%"  stopColor="#f59e0b" stopOpacity={0.5} />
                          <stop offset="95%" stopColor="#f59e0b" stopOpacity={0.04} />
                        </linearGradient>
                        <linearGradient id="gridGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%"  stopColor="#ef4444" stopOpacity={0.45} />
                          <stop offset="95%" stopColor="#ef4444" stopOpacity={0.04} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="#374151" vertical={false} />
                      <XAxis
                        dataKey="label"
                        ticks={hourlyTicks}
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        axisLine={{ stroke: '#374151' }}
                        tickLine={false}
                      />
                      <YAxis
                        domain={[0, INSTALLED_KWP]}
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        tickFormatter={v => v + ' kW'}
                        axisLine={false}
                        tickLine={false}
                        width={46}
                      />
                      <Tooltip
                        content={<SolarTooltip />}
                        cursor={{ stroke: 'rgba(255,255,255,0.08)', strokeWidth: 1 }}
                      />

                      {/* Línia de referència hora actual */}
                      <ReferenceLine
                        x={currentLabel15}
                        stroke="#3b82f6"
                        strokeDasharray="5 3"
                        strokeWidth={1.5}
                        label={{ value: 'Ara', position: 'top', fill: '#3b82f6', fontSize: 10 }}
                      />

                      {/* Àrea solar (fons) */}
                      <Area
                        type="monotone"
                        dataKey="solarKW"
                        stroke="#f59e0b"
                        strokeWidth={2}
                        fill="url(#solarGrad)"
                        dot={false}
                        activeDot={{ r: 3, fill: '#f59e0b', stroke: '#fff', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />

                      {/* Àrea xarxa (quan solar no cobreix el consum) */}
                      <Area
                        type="monotone"
                        dataKey="gridKW"
                        stroke="#ef4444"
                        strokeWidth={1.5}
                        fill="url(#gridGrad)"
                        dot={false}
                        activeDot={{ r: 3, fill: '#ef4444', stroke: '#fff', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />

                      {/* Línia de consum (al damunt de tot) */}
                      <Line
                        type="monotone"
                        dataKey="consumptionKW"
                        stroke="rgba(255,255,255,0.55)"
                        strokeWidth={1.5}
                        strokeDasharray="4 2"
                        dot={false}
                        activeDot={{ r: 3, fill: '#fff', stroke: '#94a3b8', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                ) : (
                  <p className="text-gray-500 text-sm text-center py-12">
                    {solarError ? 'Error carregant dades.' : 'Sense producció solar (nit o núvol).'}
                  </p>
                )}
              </div>

            </div>{/* fi grid gràfiques principals */}

            {/* ── Gràfiques bateria ── */}
            <div className="grid grid-cols-2 gap-3">

              {/* SoC (%) */}
              <div className="bg-gray-800 rounded-xl p-3 border border-gray-700">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div>
                    <h2 className="text-sm font-semibold">Estat de càrrega — bateria</h2>
                    <p className="text-gray-400 text-xs">
                      {BATT_CAP_KWH} kWh total · inici {initPct}% · objectiu {targetPct}% a 23:59
                    </p>
                  </div>
                  <Legend color="#22d3ee" label="SoC (%)" />
                </div>

                {batteryData.length > 0 ? (
                  <ResponsiveContainer width="100%" height={160}>
                    <ComposedChart data={batteryData} margin={{ top: 12, right: 2, left: 2, bottom: 2 }}>
                      <defs>
                        <linearGradient id="socGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%"  stopColor="#22d3ee" stopOpacity={0.45} />
                          <stop offset="95%" stopColor="#22d3ee" stopOpacity={0.04} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="#374151" vertical={false} />
                      <XAxis
                        dataKey="label"
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        axisLine={{ stroke: '#374151' }}
                        tickLine={false}
                        ticks={hourlyTicks}
                      />
                      <YAxis
                        domain={[0, 100]}
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        tickFormatter={v => v + '%'}
                        axisLine={false}
                        tickLine={false}
                        width={38}
                      />
                      <Tooltip content={<BatteryTooltip />} cursor={{ stroke: 'rgba(255,255,255,0.08)', strokeWidth: 1 }} />
                      <ReferenceLine
                        y={targetPct}
                        stroke="#94a3b8"
                        strokeDasharray="4 2"
                        strokeWidth={1}
                        label={{ value: `${targetPct}%`, position: 'insideRight', fill: '#94a3b8', fontSize: 9 }}
                      />
                      <ReferenceLine
                        x={currentLabel15}
                        stroke="#3b82f6"
                        strokeDasharray="5 3"
                        strokeWidth={1.5}
                        label={{ value: 'Ara', position: 'top', fill: '#3b82f6', fontSize: 10 }}
                      />
                      <Area
                        type="monotone"
                        dataKey="socPct"
                        stroke="#22d3ee"
                        strokeWidth={2}
                        fill="url(#socGrad)"
                        dot={false}
                        activeDot={{ r: 3, fill: '#22d3ee', stroke: '#fff', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                ) : (
                  <p className="text-gray-500 text-sm text-center py-10">Sense dades.</p>
                )}
              </div>

              {/* Potència càrrega / descàrrega */}
              <div className="bg-gray-800 rounded-xl p-3 border border-gray-700">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div>
                    <h2 className="text-sm font-semibold">Potència bateria — càrrega / descàrrega</h2>
                    <p className="text-gray-400 text-xs">Màx ±{BATT_MAX_KW} kW · + càrrega · − descàrrega</p>
                  </div>
                  <div className="flex gap-3">
                    <Legend color="#22c55e" label="Càrrega"    />
                    <Legend color="#ef4444" label="Descàrrega" />
                  </div>
                </div>

                {batteryData.length > 0 ? (
                  <ResponsiveContainer width="100%" height={160}>
                    <ComposedChart data={batteryData} margin={{ top: 12, right: 2, left: 2, bottom: 2 }}>
                      <defs>
                        <linearGradient id="chargeGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%"  stopColor="#22c55e" stopOpacity={0.5} />
                          <stop offset="95%" stopColor="#22c55e" stopOpacity={0.04} />
                        </linearGradient>
                        {/* Gradient invertit: opac a baix (valors negatius) */}
                        <linearGradient id="dischGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%"  stopColor="#ef4444" stopOpacity={0.04} />
                          <stop offset="95%" stopColor="#ef4444" stopOpacity={0.5} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="#374151" vertical={false} />
                      <XAxis
                        dataKey="label"
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        axisLine={{ stroke: '#374151' }}
                        tickLine={false}
                        ticks={hourlyTicks}
                      />
                      <YAxis
                        domain={[-BATT_MAX_KW, BATT_MAX_KW]}
                        tick={{ fill: '#9ca3af', fontSize: 10 }}
                        tickFormatter={v => v + ' kW'}
                        axisLine={false}
                        tickLine={false}
                        width={50}
                      />
                      <Tooltip content={<BatteryTooltip />} cursor={{ stroke: 'rgba(255,255,255,0.08)', strokeWidth: 1 }} />
                      {/* Línia zero */}
                      <ReferenceLine y={0} stroke="#4b5563" strokeWidth={1} />
                      <ReferenceLine
                        x={currentLabel15}
                        stroke="#3b82f6"
                        strokeDasharray="5 3"
                        strokeWidth={1.5}
                        label={{ value: 'Ara', position: 'top', fill: '#3b82f6', fontSize: 10 }}
                      />
                      {/* Àrea càrrega (positiva, verda) */}
                      <Area
                        type="monotone"
                        dataKey="chargeKW"
                        stroke="#22c55e"
                        strokeWidth={1.5}
                        fill="url(#chargeGrad)"
                        dot={false}
                        activeDot={{ r: 3, fill: '#22c55e', stroke: '#fff', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />
                      {/* Àrea descàrrega (negativa = dischKW = −dischargeKW, vermella) */}
                      <Area
                        type="monotone"
                        dataKey="dischKW"
                        stroke="#ef4444"
                        strokeWidth={1.5}
                        fill="url(#dischGrad)"
                        dot={false}
                        activeDot={{ r: 3, fill: '#ef4444', stroke: '#fff', strokeWidth: 1.5 }}
                        isAnimationActive={false}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                ) : (
                  <p className="text-gray-500 text-sm text-center py-10">Sense dades.</p>
                )}
              </div>

            </div>{/* fi grid bateria */}

            {/* Footer */}
            <p className="text-center text-gray-600 text-xs">
              PVPC: apidatos.ree.es · Solar: open-meteo.com (GHI) · Auto-refresc 30 min
            </p>
          </>
        )}
      </div>
    </div>
  )
}
