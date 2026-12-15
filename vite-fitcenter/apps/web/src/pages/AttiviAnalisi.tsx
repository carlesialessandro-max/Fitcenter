import { Fragment, useMemo, useState } from "react"
import { useSearchParams, Link } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Legend,
} from "recharts"
import { dataApi } from "@/api/data"
import { AttiviInviaMessaggio } from "@/components/AttiviInviaMessaggio"
import { AttiviInviiLog } from "@/components/AttiviInviiLog"
import { CercaFiltroInput } from "@/components/CercaFiltroInput"
import { useAuth } from "@/contexts/AuthContext"
import type {
  AbbAttiviCategoriaDettaglioBucket,
  AbbAttiviFasciaRossiVerdiAgg,
  AbbAttiviFasciaSummary,
  AbbAttiviLineaIncentivoKind,
  AbbAttiviSegmentoAnalisi,
} from "@/types/gestionale"

function localIsoDate(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

const COL_BAR = "#34d399"
const COL_BAR_BAMBINI = "#a78bfa"
const COL_BAR_PREV = "#71717a"
const COL_PIE = ["#34d399", "#a78bfa", "#64748b"]
const COL_CAT = ["#3b82f6", "#22c55e", "#f97316", "#a855f7", "#eab308", "#06b6d4", "#ef4444"]

function fmtAsOfIt(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return iso
  return `${m[3]}/${m[2]}/${m[1]}`
}

function fmtDelta(curr: number, prev: number): { abs: string; pct: string; cls: string } {
  const d = curr - prev
  const sign = d > 0 ? "+" : ""
  const abs = `${sign}${d}`
  const pct =
    prev === 0 ? (curr === 0 ? "—" : d > 0 ? "n.d." : "—") : `${sign}${((d / prev) * 100).toFixed(1)}%`
  const cls = d > 0 ? "text-emerald-400" : d < 0 ? "text-red-400" : "text-zinc-500"
  return { abs, pct, cls }
}

function fasciaBadgeClass(fascia: AbbAttiviFasciaRossiVerdiAgg): string {
  if (fascia === "rossi") return "bg-red-950/50 text-red-300 ring-1 ring-red-900/60"
  if (fascia === "verdi") return "bg-emerald-950/50 text-emerald-300 ring-1 ring-emerald-900/60"
  if (fascia === "misto") return "bg-amber-950/50 text-amber-300 ring-1 ring-amber-900/60"
  return "bg-zinc-800 text-zinc-400 ring-1 ring-zinc-700"
}

function fasciaLabel(fascia: AbbAttiviFasciaRossiVerdiAgg): string {
  if (fascia === "rossi") return "Rossi"
  if (fascia === "verdi") return "Verdi"
  if (fascia === "misto") return "Misto"
  return "Altro"
}

function FasciaBadge({ fascia }: { fascia: AbbAttiviFasciaRossiVerdiAgg }) {
  return (
    <span className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${fasciaBadgeClass(fascia)}`}>
      {fasciaLabel(fascia)}
    </span>
  )
}

function FasciaSummaryChips({ summary }: { summary: AbbAttiviFasciaSummary }) {
  return (
    <div className="mt-2 flex flex-wrap gap-2 text-xs">
      <span className="rounded bg-red-950/40 px-2 py-1 tabular-nums text-red-300">Rossi: {summary.rossi}</span>
      <span className="rounded bg-emerald-950/40 px-2 py-1 tabular-nums text-emerald-300">Verdi: {summary.verdi}</span>
      <span className="rounded bg-zinc-800 px-2 py-1 tabular-nums text-zinc-400">Altro: {summary.altro}</span>
    </div>
  )
}

function emptyFascia(): AbbAttiviFasciaSummary {
  return { rossi: 0, verdi: 0, altro: 0 }
}

function mergeCategoriaDettaglio(
  curr: AbbAttiviCategoriaDettaglioBucket[],
  prev: AbbAttiviCategoriaDettaglioBucket[],
): Array<AbbAttiviCategoriaDettaglioBucket & { precedente: number }> {
  const prevMap = new Map(prev.map((r) => [r.categoria, r]))
  const seen = new Set<string>()
  const out: Array<AbbAttiviCategoriaDettaglioBucket & { precedente: number }> = []
  for (const r of curr) {
    seen.add(r.categoria)
    out.push({ ...r, precedente: prevMap.get(r.categoria)?.totale ?? 0 })
  }
  for (const r of prev) {
    if (seen.has(r.categoria)) continue
    out.push({
      ...r,
      totale: 0,
      byFascia: emptyFascia(),
      fascia: "altro",
      precedente: r.totale,
      sottocategorie: r.sottocategorie.map((s) => ({ ...s, totale: 0, byFascia: emptyFascia() })),
    })
  }
  return out.sort((a, b) => b.totale - a.totale || a.categoria.localeCompare(b.categoria, "it"))
}

function CategoriaDettaglioTable({
  rows,
  prevRows,
  yearCurr,
  yearPrev,
  totaleFooter,
  totaleFooterLabel,
  totaleFooterClass,
}: {
  rows: AbbAttiviCategoriaDettaglioBucket[]
  prevRows?: AbbAttiviCategoriaDettaglioBucket[]
  yearCurr?: number
  yearPrev?: number
  totaleFooter: number
  totaleFooterLabel: string
  totaleFooterClass: string
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const merged = mergeCategoriaDettaglio(rows, prevRows ?? [])
  const prevTotale = (prevRows ?? []).reduce((s, r) => s + r.totale, 0)
  const dFoot = fmtDelta(totaleFooter, prevTotale)

  const toggle = (categoria: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(categoria)) next.delete(categoria)
      else next.add(categoria)
      return next
    })
  }

  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-zinc-800">
      <table className="w-full min-w-[560px] text-sm">
        <thead>
          <tr className="border-b border-zinc-800 text-zinc-500">
            <th className="px-3 py-2 text-left font-medium">Categoria</th>
            <th className="px-3 py-2 text-left font-medium">Fascia</th>
            <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">R</th>
            <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">V</th>
            <th className="hidden px-3 py-2 text-right font-medium sm:table-cell">A</th>
            <th className="px-3 py-2 text-right font-medium">{yearCurr ?? "Totale"}</th>
            <th className="px-3 py-2 text-right font-medium">{yearPrev ?? "Anno prec."}</th>
            <th className="px-3 py-2 text-right font-medium">Δ</th>
            <th className="px-3 py-2 text-right font-medium">%</th>
          </tr>
        </thead>
        <tbody className="text-zinc-200">
          {merged.map((r) => {
            const open = expanded.has(r.categoria)
            const prevCat = (prevRows ?? []).find((p) => p.categoria === r.categoria)
            const canExpand = r.sottocategorie.length > 0 || (prevCat?.sottocategorie.length ?? 0) > 0
            const d = fmtDelta(r.totale, r.precedente)
            const subNames = [
              ...r.sottocategorie.map((s) => s.sottocategoria),
              ...(prevCat?.sottocategorie ?? []).map((s) => s.sottocategoria),
            ]
            const uniqueSubs = [...new Set(subNames)]
            return (
              <Fragment key={r.categoria}>
                <tr
                  className={`border-b border-zinc-800/70 ${canExpand ? "cursor-pointer hover:bg-zinc-800/40" : ""}`}
                  onClick={canExpand ? () => toggle(r.categoria) : undefined}
                >
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      {canExpand ? (
                        <span className="inline-block w-4 shrink-0 text-zinc-500" aria-hidden>
                          {open ? "▾" : "▸"}
                        </span>
                      ) : (
                        <span className="inline-block w-4 shrink-0" />
                      )}
                      <span>{r.categoria}</span>
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <FasciaBadge fascia={r.fascia} />
                  </td>
                  <td className="hidden px-3 py-2 text-right tabular-nums text-red-300/90 sm:table-cell">{r.byFascia.rossi || "—"}</td>
                  <td className="hidden px-3 py-2 text-right tabular-nums text-emerald-300/90 sm:table-cell">{r.byFascia.verdi || "—"}</td>
                  <td className="hidden px-3 py-2 text-right tabular-nums text-zinc-500 sm:table-cell">{r.byFascia.altro || "—"}</td>
                  <td className="px-3 py-2 text-right tabular-nums font-medium">{r.totale}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-zinc-400">{r.precedente}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${d.cls}`}>{d.abs}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${d.cls}`}>{d.pct}</td>
                </tr>
                {open &&
                  uniqueSubs.map((name) => {
                    const sub = r.sottocategorie.find((s) => s.sottocategoria === name)
                    const prevSub = prevCat?.sottocategorie.find((s) => s.sottocategoria === name)
                    const currN = sub?.totale ?? 0
                    const prevN = prevSub?.totale ?? 0
                    const ds = fmtDelta(currN, prevN)
                    return (
                      <tr key={`${r.categoria}-${name}`} className="border-b border-zinc-800/50 bg-zinc-900/50">
                        <td className="px-3 py-1.5 pl-9 text-xs text-zinc-400">{name}</td>
                        <td className="px-3 py-1.5">
                          {sub ? <FasciaBadge fascia={sub.fascia} /> : <span className="text-xs text-zinc-600">—</span>}
                        </td>
                        <td className="hidden px-3 py-1.5 text-right tabular-nums text-xs text-red-300/80 sm:table-cell">{sub?.byFascia.rossi || "—"}</td>
                        <td className="hidden px-3 py-1.5 text-right tabular-nums text-xs text-emerald-300/80 sm:table-cell">{sub?.byFascia.verdi || "—"}</td>
                        <td className="hidden px-3 py-1.5 text-right tabular-nums text-xs text-zinc-500 sm:table-cell">{sub?.byFascia.altro || "—"}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-xs text-zinc-300">{currN}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-xs text-zinc-500">{prevN}</td>
                        <td className={`px-3 py-1.5 text-right tabular-nums text-xs ${ds.cls}`}>{ds.abs}</td>
                        <td className={`px-3 py-1.5 text-right tabular-nums text-xs ${ds.cls}`}>{ds.pct}</td>
                      </tr>
                    )
                  })}
              </Fragment>
            )
          })}
          <tr className="bg-zinc-900/60">
            <td className="px-3 py-2 font-medium text-zinc-300">{totaleFooterLabel}</td>
            <td colSpan={4} />
            <td className={`px-3 py-2 text-right font-semibold tabular-nums ${totaleFooterClass}`}>{totaleFooter}</td>
            <td className="px-3 py-2 text-right tabular-nums text-zinc-400">{prevTotale}</td>
            <td className={`px-3 py-2 text-right font-semibold tabular-nums ${dFoot.cls}`}>{dFoot.abs}</td>
            <td className={`px-3 py-2 text-right tabular-nums ${dFoot.cls}`}>{dFoot.pct}</td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function filterDettaglioList(rows: AbbAttiviCategoriaDettaglioBucket[] | undefined): AbbAttiviCategoriaDettaglioBucket[] {
  return (rows ?? []).filter((r) => {
    const cat = String(r.categoria ?? "").toUpperCase()
    return !cat.includes("DANZA") && !cat.includes("STAFF")
  })
}

function filterCategoriaDettaglio(segment: AbbAttiviSegmentoAnalisi): AbbAttiviCategoriaDettaglioBucket[] {
  return filterDettaglioList(segment.byCategoriaDettaglio)
}

function foldCerca(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

function filterDettaglioByQuery(
  rows: AbbAttiviCategoriaDettaglioBucket[] | undefined,
  q: string,
): AbbAttiviCategoriaDettaglioBucket[] {
  const list = filterDettaglioList(rows)
  const n = foldCerca(q)
  if (!n) return list
  const out: AbbAttiviCategoriaDettaglioBucket[] = []
  for (const r of list) {
    if (foldCerca(r.categoria).includes(n)) {
      out.push(r)
      continue
    }
    const subs = r.sottocategorie.filter((s) => foldCerca(s.sottocategoria).includes(n))
    if (!subs.length) continue
    const byFascia = emptyFascia()
    for (const s of subs) {
      byFascia.rossi += s.byFascia.rossi
      byFascia.verdi += s.byFascia.verdi
      byFascia.altro += s.byFascia.altro
    }
    out.push({
      ...r,
      totale: subs.reduce((sum, s) => sum + s.totale, 0),
      sottocategorie: subs,
      byFascia,
    })
  }
  return out
}

function totaleDettaglio(rows: AbbAttiviCategoriaDettaglioBucket[]): number {
  return rows.reduce((s, r) => s + r.totale, 0)
}

const LINEE_INCENTIVO: Array<{
  kind: AbbAttiviLineaIncentivoKind
  label: string
  hint: string
  valueClass: string
  ringClass: string
}> = [
  {
    kind: "spa",
    label: "SPA",
    hint: "Percorso SPA + Premium nuovi e rinnovi",
    valueClass: "text-rose-300",
    ringClass: "ring-1 ring-rose-800/70 border-rose-900/50",
  },
  {
    kind: "reformer",
    label: "Reformer",
    hint: "Solo pacchetti Reformer",
    valueClass: "text-cyan-300",
    ringClass: "ring-1 ring-cyan-800/70 border-cyan-900/50",
  },
  {
    kind: "estivo",
    label: "ESTIVO",
    hint: "Piscina esterna / parco + Gold",
    valueClass: "text-amber-300",
    ringClass: "ring-1 ring-amber-800/70 border-amber-900/50",
  },
]

export function AttiviAnalisi() {
  const { role } = useAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  const [logOpen, setLogOpen] = useState(false)
  const asOfParam = searchParams.get("asOf")?.trim()
  const asOf = asOfParam && /^\d{4}-\d{2}-\d{2}$/.test(asOfParam) ? asOfParam : localIsoDate()
  const asOfYear = Number(asOf.slice(0, 4)) || new Date().getFullYear()
  const anniConfrontoOpts = Array.from({ length: 5 }, (_, i) => asOfYear - 1 - i).filter((y) => y >= 2018)
  const [consulente, setConsulente] = useState("")
  const [confrontaAnno, setConfrontaAnno] = useState(asOfYear - 1)
  const [lineaSel, setLineaSel] = useState<AbbAttiviLineaIncentivoKind | null>(null)
  const [cercaAbb, setCercaAbb] = useState("")
  const confrontoEff = anniConfrontoOpts.includes(confrontaAnno) ? confrontaAnno : asOfYear - 1

  const { data: budgetData } = useQuery({
    queryKey: ["budget"],
    queryFn: () => dataApi.getBudget(),
    enabled: role === "admin",
  })
  const consulentiAdulti =
    budgetData?.consulenti?.length ? budgetData.consulenti : ["Carmen Severino", "Ombretta Zenoni", "Serena Del Prete"]

  const { data, isLoading, error } = useQuery({
    queryKey: ["abbonamenti-attivi-analisi", asOf, consulente, confrontoEff],
    queryFn: () => dataApi.getAbbonamentiAttiviAnalisi(asOf, consulente || undefined, confrontoEff),
    enabled: role === "admin",
    retry: false,
  })

  const categoriaRows = useMemo(() => {
    if (!data) return []
    const map = new Map<string, number>()
    const add = (categoria: string, totale: number) => {
      const key = (categoria ?? "").trim()
      if (!key) return
      if (key.toUpperCase().includes("DANZA")) return
      if (key.toUpperCase().includes("STAFF")) return
      map.set(key, (map.get(key) ?? 0) + (totale ?? 0))
    }
    data.adulti.byCategoria.forEach((r) => add(r.categoria, r.totale))
    data.bambini.byCategoria.forEach((r) => add(r.categoria, r.totale))
    return Array.from(map.entries())
      .map(([categoria, count]) => ({ categoria, count }))
      .sort((a, b) => b.count - a.count)
  }, [data])

  if (role !== "admin") {
    return (
      <div className="flex min-h-[40vh] items-center justify-center p-6">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center">
          <h2 className="text-lg font-semibold text-zinc-200">Attivi — analisi</h2>
          <p className="mt-2 text-sm text-zinc-500">Disponibile solo per admin.</p>
          <Link to="/" className="mt-4 inline-block text-sm text-amber-400 hover:underline">
            Torna alla dashboard
          </Link>
        </div>
      </div>
    )
  }

  const setAsOf = (v: string) => {
    const next = new URLSearchParams(searchParams)
    next.set("asOf", v)
    setSearchParams(next, { replace: true })
  }

  const pieData =
    data != null
      ? [
          { name: "Adulti", value: data.adulti.totale },
          { name: "Bambini", value: data.bambini.totale },
        ].filter((x) => x.value > 0)
      : []

  const pctSuTotale = (n: number, tot: number) => {
    if (tot <= 0) return "0"
    const p = (n / tot) * 100
    return Math.abs(p - Math.round(p)) < 0.05 ? String(Math.round(p)) : p.toFixed(1)
  }
  const adultiRowsFiltrati = data ? filterDettaglioByQuery(filterCategoriaDettaglio(data.adulti), cercaAbb) : []
  const bambiniRowsFiltrati = data ? filterDettaglioByQuery(filterCategoriaDettaglio(data.bambini), cercaAbb) : []
  const adultiPrevFiltrati = filterDettaglioByQuery(filterDettaglioList(data?.confronto?.adultiDettaglio), cercaAbb)
  const bambiniPrevFiltrati = filterDettaglioByQuery(filterDettaglioList(data?.confronto?.bambiniDettaglio), cercaAbb)
  const adultiTotByCategoria = totaleDettaglio(adultiRowsFiltrati)
  const bambiniTotByCategoria = totaleDettaglio(bambiniRowsFiltrati)
  const cercaRows = data ? filterDettaglioByQuery(data.tuttiDettaglio, cercaAbb) : []
  const cercaPrevRows = filterDettaglioByQuery(data?.tuttiDettaglioPrev, cercaAbb)
  const cercaN = totaleDettaglio(cercaRows)
  const cercaNPrev = totaleDettaglio(cercaPrevRows)
  const lineaAttiva = lineaSel && data?.lineeIncentivo ? data.lineeIncentivo[lineaSel] : null
  const lineaRows = lineaAttiva ? filterDettaglioByQuery(lineaAttiva.dettaglio, cercaAbb) : []
  const lineaPrevRows = lineaAttiva ? filterDettaglioByQuery(lineaAttiva.dettaglioPrev, cercaAbb) : []
  const lineaMeta = LINEE_INCENTIVO.find((l) => l.kind === lineaSel)

  const prev = data?.confronto
  const dTot = data && prev ? fmtDelta(data.totaleAttivi, prev.totaleAttivi) : null
  const dAd = data && prev ? fmtDelta(data.adulti.totale, prev.adulti) : null
  const dBa = data && prev ? fmtDelta(data.bambini.totale, prev.bambini) : null
  const yearCurr = data ? Number(data.asOf.slice(0, 4)) : asOfYear
  const yearPrev = prev?.anno ?? confrontoEff
  const vsLabel = prev ? `vs ${fmtAsOfIt(prev.asOf)}` : `vs ${yearPrev}`

  return (
    <div className="p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <Link to="/" className="text-sm text-zinc-500 hover:text-amber-400">
              ← Dashboard
            </Link>
          </div>
          <h1 className="mt-2 text-2xl font-semibold text-zinc-100">Abbonamenti attivi — ripartizione</h1>
          <p className="mt-1 text-sm text-zinc-500">
            Adulti = categorie spuntate nel listino gestionale (NUOVI/RINNOVI/GOLD, gestanti, agonismo master, private adulti). Esclusi VARIE, danza, staff, PT, invito, scuola nuoto. Con consulente: un cliente conta una volta (come il gestionale).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <AttiviInviaMessaggio asOf={asOf} consulente={consulente || undefined} />
          <button
            type="button"
            onClick={() => setLogOpen((v) => !v)}
            className={`rounded-lg border px-3 py-2 text-sm ${
              logOpen
                ? "border-amber-500 bg-amber-500/20 text-amber-100"
                : "border-amber-700/60 text-amber-200 hover:bg-amber-950/40"
            }`}
          >
            {logOpen ? "Chiudi log invii" : "Log invii"}
          </button>
          <label className="flex items-center gap-2 text-sm text-zinc-400">
            Consulente adulti
            <select
              value={consulente}
              onChange={(e) => setConsulente(e.target.value)}
              className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
            >
              <option value="">Tutte</option>
              {consulentiAdulti.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm text-zinc-400">
            Data riferimento
            <input
              type="date"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value)}
              className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-zinc-400">
            Confronta con
            <select
              value={confrontoEff}
              onChange={(e) => setConfrontaAnno(Number(e.target.value))}
              className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
            >
              {anniConfrontoOpts.map((y) => (
                <option key={y} value={y}>
                  {y} (stesso giorno)
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {logOpen ? <AttiviInviiLog onClose={() => setLogOpen(false)} /> : null}

      {isLoading && <p className="mt-8 text-zinc-500">Caricamento…</p>}
      {error && (
        <p className="mt-8 text-red-400">
          {(error as Error)?.message ?? "Errore caricamento dati"}
        </p>
      )}

      {data && !isLoading && (
        <>
          <div className="mt-6 grid gap-4 sm:grid-cols-3">
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
              <p className="text-sm text-zinc-400">Totale attivi (KPI)</p>
              <p className="mt-1 text-3xl font-semibold text-emerald-400">{data.totaleAttivi}</p>
              <p className="mt-1 text-xs text-zinc-500">abbonamenti al {fmtAsOfIt(data.asOf)}</p>
              {dTot && prev ? (
                <p className={`mt-2 text-xs tabular-nums ${dTot.cls}`}>
                  {vsLabel}: {prev.totaleAttivi} · {dTot.abs} ({dTot.pct})
                </p>
              ) : null}
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
              <p className="text-sm text-zinc-400">Adulti</p>
              <p className="mt-1 text-3xl font-semibold text-emerald-400">{data.adulti.totale}</p>
              <p className="mt-1 text-xs text-zinc-500">
                abbonamenti
                {data.totaleAttivi > 0 && (
                  <span className="text-zinc-600"> · {pctSuTotale(data.adulti.totale, data.totaleAttivi)}% sul totale</span>
                )}
              </p>
              {dAd && prev ? (
                <p className={`mt-2 text-xs tabular-nums ${dAd.cls}`}>
                  {vsLabel}: {prev.adulti} · {dAd.abs} ({dAd.pct})
                </p>
              ) : null}
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
              <p className="text-sm text-zinc-400">Bambini</p>
              <p className="mt-1 text-3xl font-semibold text-violet-400">{data.bambini.totale}</p>
              <p className="mt-1 text-xs text-zinc-500">
                abbonamenti
                {data.totaleAttivi > 0 && (
                  <span className="text-zinc-600"> · {pctSuTotale(data.bambini.totale, data.totaleAttivi)}% sul totale</span>
                )}
              </p>
              {dBa && prev ? (
                <p className={`mt-2 text-xs tabular-nums ${dBa.cls}`}>
                  {vsLabel}: {prev.bambini} · {dBa.abs} ({dBa.pct})
                </p>
              ) : null}
            </div>
          </div>

          {data.lineeIncentivo ? (
            <section className="mt-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-zinc-100">SPA · Reformer · ESTIVO</h2>
                  <p className="mt-1 text-xs text-zinc-500">
                    Stock alla data di riferimento, stesso criterio dei premi. SPA include Premium nuovi e rinnovi;
                    ESTIVO include Gold; Reformer = solo i pacchetti Reformer. Clicca una card per il dettaglio. Cerca un
                    abbonamento qualsiasi (categoria o piano).
                  </p>
                </div>
                <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs text-zinc-400 sm:max-w-sm">
                  Cerca abbonamento
                  <CercaFiltroInput
                    value={cercaAbb}
                    onChange={setCercaAbb}
                    placeholder="es. OPEN, Premium, Gold, Reformer…"
                    className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-sm text-zinc-100"
                  />
                </label>
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-3">
                {LINEE_INCENTIVO.map((l) => {
                  const row = data.lineeIncentivo?.[l.kind]
                  const n = row?.n ?? 0
                  const nPrev = row?.nPrev ?? 0
                  const d = fmtDelta(n, nPrev)
                  const selected = lineaSel === l.kind
                  return (
                    <button
                      key={l.kind}
                      type="button"
                      onClick={() => setLineaSel((cur) => (cur === l.kind ? null : l.kind))}
                      className={`rounded-xl border bg-zinc-950/40 p-4 text-left transition ${
                        selected ? l.ringClass : "border-zinc-800 hover:border-zinc-600"
                      }`}
                    >
                      <p className="text-sm text-zinc-400">{l.label}</p>
                      <p className={`mt-1 text-3xl font-semibold tabular-nums ${l.valueClass}`}>{n}</p>
                      <p className="mt-1 text-xs text-zinc-500">{l.hint}</p>
                      {prev ? (
                        <p className={`mt-2 text-xs tabular-nums ${d.cls}`}>
                          {vsLabel}: {nPrev} · {d.abs} ({d.pct})
                        </p>
                      ) : null}
                    </button>
                  )
                })}
              </div>
              {cercaAbb.trim() ? (
                <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
                  <p className="text-sm text-zinc-200">
                    <span className="font-semibold tabular-nums text-amber-300">{cercaN}</span> abbonamenti
                    corrispondenti a «{cercaAbb.trim()}»
                    {prev ? (
                      <span className="ml-2 text-xs text-zinc-500">
                        {vsLabel}: {cercaNPrev} · {fmtDelta(cercaN, cercaNPrev).abs} ({fmtDelta(cercaN, cercaNPrev).pct})
                      </span>
                    ) : null}
                  </p>
                  {cercaRows.length > 0 ? (
                    <CategoriaDettaglioTable
                      rows={cercaRows}
                      prevRows={cercaPrevRows}
                      yearCurr={yearCurr}
                      yearPrev={yearPrev}
                      totaleFooter={cercaN}
                      totaleFooterLabel={`Cerca «${cercaAbb.trim()}»`}
                      totaleFooterClass="text-amber-300"
                    />
                  ) : (
                    <p className="mt-2 text-xs text-zinc-500">Nessuna categoria o piano coincide con la ricerca.</p>
                  )}
                </div>
              ) : null}
              {lineaAttiva && lineaMeta ? (
                <div className="mt-4">
                  <p className="text-sm font-medium text-zinc-200">
                    Dettaglio {lineaMeta.label}
                    <span className="ml-2 text-xs font-normal text-zinc-500">{lineaMeta.hint}</span>
                  </p>
                  <CategoriaDettaglioTable
                    rows={lineaRows}
                    prevRows={lineaPrevRows}
                    yearCurr={yearCurr}
                    yearPrev={yearPrev}
                    totaleFooter={totaleDettaglio(lineaRows)}
                    totaleFooterLabel={`Totale ${lineaMeta.label}`}
                    totaleFooterClass={lineaMeta.valueClass}
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          <div className="mt-4 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-900/40">
            <table className="w-full min-w-[520px] text-left text-sm">
              <caption className="border-b border-zinc-800 px-4 py-2 text-left text-xs font-medium uppercase tracking-wider text-zinc-500">
                Conteggio abbonamenti (valori assoluti) — confronto {fmtAsOfIt(data.asOf)} vs {prev ? fmtAsOfIt(prev.asOf) : yearPrev}
              </caption>
              <thead>
                <tr className="border-b border-zinc-800 text-zinc-500">
                  <th className="px-4 py-2 font-medium">Segmento</th>
                  <th className="px-4 py-2 font-medium text-right">N. {yearCurr}</th>
                  <th className="px-4 py-2 font-medium text-right">N. {yearPrev}</th>
                  <th className="px-4 py-2 font-medium text-right">Δ</th>
                  <th className="px-4 py-2 font-medium text-right">%</th>
                  <th className="px-4 py-2 font-medium text-right text-zinc-600">% sul totale KPI</th>
                </tr>
              </thead>
              <tbody className="text-zinc-200">
                <tr className="border-b border-zinc-800/80">
                  <td className="px-4 py-2">Adulti</td>
                  <td className="px-4 py-2 text-right font-semibold tabular-nums text-emerald-400">{data.adulti.totale}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-zinc-400">{prev?.adulti ?? "—"}</td>
                  <td className={`px-4 py-2 text-right tabular-nums ${dAd?.cls ?? "text-zinc-500"}`}>{dAd?.abs ?? "—"}</td>
                  <td className={`px-4 py-2 text-right tabular-nums ${dAd?.cls ?? "text-zinc-500"}`}>{dAd?.pct ?? "—"}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-zinc-500">
                    {data.totaleAttivi > 0 ? `${pctSuTotale(data.adulti.totale, data.totaleAttivi)}%` : "—"}
                  </td>
                </tr>
                <tr className="border-b border-zinc-800/80">
                  <td className="px-4 py-2">Bambini</td>
                  <td className="px-4 py-2 text-right font-semibold tabular-nums text-violet-400">{data.bambini.totale}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-zinc-400">{prev?.bambini ?? "—"}</td>
                  <td className={`px-4 py-2 text-right tabular-nums ${dBa?.cls ?? "text-zinc-500"}`}>{dBa?.abs ?? "—"}</td>
                  <td className={`px-4 py-2 text-right tabular-nums ${dBa?.cls ?? "text-zinc-500"}`}>{dBa?.pct ?? "—"}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-zinc-500">
                    {data.totaleAttivi > 0 ? `${pctSuTotale(data.bambini.totale, data.totaleAttivi)}%` : "—"}
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-medium text-zinc-400">Totale (adulti + bambini)</td>
                  <td className="px-4 py-2 text-right font-semibold tabular-nums text-zinc-100">
                    {data.adulti.totale + data.bambini.totale}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums text-zinc-400">{prev?.totaleAttivi ?? "—"}</td>
                  <td className={`px-4 py-2 text-right tabular-nums ${dTot?.cls ?? "text-zinc-500"}`}>{dTot?.abs ?? "—"}</td>
                  <td className={`px-4 py-2 text-right tabular-nums ${dTot?.cls ?? "text-zinc-500"}`}>{dTot?.pct ?? "—"}</td>
                  <td className="px-4 py-2 text-right text-xs text-zinc-600">
                    deve coincidere con {data.totaleAttivi}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <p className="mt-4 rounded-lg border border-zinc-800/80 bg-zinc-900/30 p-3 text-xs text-zinc-500">
            {data.notaClassificazione}
          </p>

          {pieData.length > 0 && (
            <section className="mt-8 rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
              <h2 className="text-lg font-semibold text-zinc-100">Adulti vs bambini</h2>
              <p className="mt-1 text-xs text-zinc-500">
                Confronto con lo stesso giorno del {data.confronto?.anno ?? confrontoEff}
                {data.confronto ? ` (${fmtAsOfIt(data.confronto.asOf)})` : ""}.
              </p>
              <div className="mt-4 grid gap-6 lg:grid-cols-2">
                <div className="h-[280px] w-full min-w-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={pieData}
                        dataKey="value"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        outerRadius={100}
                        label={({ name, value }) =>
                          `${name}: ${value} abb.`
                        }
                      >
                        {pieData.map((_, i) => (
                          <Cell key={i} fill={COL_PIE[i % COL_PIE.length]} />
                        ))}
                      </Pie>
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload?.length) return null
                          const item = payload[0]
                          const v = Number(item.value)
                          const nm = String(item.name ?? item.payload?.name ?? "")
                          const pct =
                            data.totaleAttivi > 0 ? pctSuTotale(v, data.totaleAttivi) : "0"
                          return (
                            <div className="rounded-md border border-zinc-600 bg-zinc-900 px-3 py-2 text-sm shadow-lg">
                              <p className="font-medium text-zinc-100">{nm}</p>
                              <p className="tabular-nums text-emerald-300">
                                <span className="text-lg font-semibold">{v}</span> abbonamenti
                              </p>
                              <p className="text-xs text-zinc-500">{pct}% sul totale attivi ({data.totaleAttivi})</p>
                            </div>
                          )
                        }}
                      />
                      <Legend formatter={(value, entry) => {
                        const v = (entry as { payload?: { value?: number } }).payload?.value
                        return typeof v === "number" ? `${value}: ${v} abb.` : String(value)
                      }} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
                <div className="h-[280px] w-full min-w-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={[
                        {
                          segmento: "Adulti",
                          attuale: data.adulti.totale,
                          precedente: data.confronto?.adulti ?? 0,
                        },
                        {
                          segmento: "Bambini",
                          attuale: data.bambini.totale,
                          precedente: data.confronto?.bambini ?? 0,
                        },
                        {
                          segmento: "Totale",
                          attuale: data.totaleAttivi,
                          precedente: data.confronto?.totaleAttivi ?? 0,
                        },
                      ]}
                      margin={{ top: 8, right: 8, left: 0, bottom: 8 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" />
                      <XAxis dataKey="segmento" tick={{ fill: "#a1a1aa", fontSize: 12 }} />
                      <YAxis tick={{ fill: "#a1a1aa", fontSize: 11 }} allowDecimals={false} />
                      <Tooltip
                        contentStyle={{ background: "#18181b", border: "1px solid #3f3f46" }}
                        labelStyle={{ color: "#e4e4e7" }}
                      />
                      <Legend />
                      <Bar dataKey="attuale" name={String(Number(data.asOf.slice(0, 4)))} fill={COL_BAR} radius={[4, 4, 0, 0]} />
                      <Bar dataKey="precedente" name={String(data.confronto?.anno ?? confrontoEff)} fill={COL_BAR_PREV} radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </section>
          )}

          <div className="mt-8 grid gap-8 lg:grid-cols-2">
            <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
              <h2 className="text-lg font-semibold text-zinc-100">Adulti — totale abbonamenti per durata</h2>
              <p className="mt-1 text-xs text-zinc-500">Fascia ricavata da mesi o da testo abbonamento</p>
              <div className="mt-4 h-[320px] w-full min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.adulti.byDurata} margin={{ top: 8, right: 8, left: 0, bottom: 40 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" />
                    <XAxis dataKey="durata" tick={{ fill: "#a1a1aa", fontSize: 11 }} angle={-25} textAnchor="end" height={70} />
                    <YAxis tick={{ fill: "#a1a1aa", fontSize: 11 }} allowDecimals={false} />
                    <Tooltip
                      contentStyle={{ background: "#18181b", border: "1px solid #3f3f46" }}
                      labelStyle={{ color: "#e4e4e7" }}
                      formatter={(value: number | string) => [`${value} abbonamenti`, "Totale"]}
                    />
                    <Bar dataKey="count" name="N. abbonamenti" fill={COL_BAR} radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>

            <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
              <h2 className="text-lg font-semibold text-zinc-100">Bambini — totale abbonamenti per durata</h2>
              <p className="mt-1 text-xs text-zinc-500">Stessa logica fascie; sottoinsieme classificato come attività minori</p>
              <div className="mt-4 h-[320px] w-full min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.bambini.byDurata} margin={{ top: 8, right: 8, left: 0, bottom: 40 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" />
                    <XAxis dataKey="durata" tick={{ fill: "#a1a1aa", fontSize: 11 }} angle={-25} textAnchor="end" height={70} />
                    <YAxis tick={{ fill: "#a1a1aa", fontSize: 11 }} allowDecimals={false} />
                    <Tooltip
                      contentStyle={{ background: "#18181b", border: "1px solid #3f3f46" }}
                      labelStyle={{ color: "#e4e4e7" }}
                      formatter={(value: number | string) => [`${value} abbonamenti`, "Totale"]}
                    />
                    <Bar dataKey="count" name="N. abbonamenti" fill={COL_BAR_BAMBINI} radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>
          </div>

          <section className="mt-8 rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
            <h2 className="text-lg font-semibold text-zinc-100">Attivi per categoria</h2>
            <p className="mt-1 text-xs text-zinc-500">Vista dedicata completa. Categorie DANZA escluse.</p>
            <div className="mt-4 grid gap-6 lg:grid-cols-[2fr,1fr]">
              <div className="h-[520px] min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={categoriaRows}
                      dataKey="count"
                      nameKey="categoria"
                      outerRadius={180}
                      label={({ categoria, count }) => `${categoria}: ${count}`}
                    >
                      {categoriaRows.map((_, i) => (
                        <Cell key={i} fill={COL_CAT[i % COL_CAT.length]} />
                      ))}
                    </Pie>
                    <Tooltip />
                  </PieChart>
                </ResponsiveContainer>
              </div>
              <div className="max-h-[520px] overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
                <p className="mb-2 text-xs uppercase tracking-wider text-zinc-500">Legenda</p>
                <div className="space-y-2">
                  {categoriaRows.map((r, i) => (
                    <div key={r.categoria} className="flex items-center gap-2 text-sm text-zinc-200">
                      <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: COL_CAT[i % COL_CAT.length] }} />
                      <span className="flex-1 truncate">{r.categoria}</span>
                      <span className="tabular-nums text-zinc-400">{r.count}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>

          <div className="mt-8 grid gap-8 lg:grid-cols-2">
            <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
              <h2 className="text-lg font-semibold text-zinc-100">Adulti — categorie</h2>
              <p className="mt-1 text-xs text-zinc-500">
                Clicca una riga per le sottocategorie (piano raggruppato: GYM, SMILE H2O, SMILE FIT). Rossi / Verdi = fascia oraria dell&apos;abbonamento, non l&apos;età. Bambini = scuola nuoto e corsi bambini. R / V / A = rossi, verdi, altro.
              </p>
              {data.adulti.byFasciaRossiVerdi && <FasciaSummaryChips summary={data.adulti.byFasciaRossiVerdi} />}
              <CategoriaDettaglioTable
                rows={adultiRowsFiltrati}
                prevRows={adultiPrevFiltrati}
                yearCurr={yearCurr}
                yearPrev={yearPrev}
                totaleFooter={adultiTotByCategoria}
                totaleFooterLabel="Totale adulti"
                totaleFooterClass="text-emerald-400"
              />
            </section>

            <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
              <h2 className="text-lg font-semibold text-zinc-100">Bambini — categorie</h2>
              <p className="mt-1 text-xs text-zinc-500">
                Stessa logica: espandi per sottocategoria. Rossi / Verdi = fascia oraria (orario libero / ridotto), non l&apos;età. Scuola nuoto, acquaticità, agonismo e private. La danza non entra. Confronto con lo stesso giorno dell&apos;anno scelto.
              </p>
              {data.bambini.byFasciaRossiVerdi && <FasciaSummaryChips summary={data.bambini.byFasciaRossiVerdi} />}
              <CategoriaDettaglioTable
                rows={bambiniRowsFiltrati}
                prevRows={bambiniPrevFiltrati}
                yearCurr={yearCurr}
                yearPrev={yearPrev}
                totaleFooter={bambiniTotByCategoria}
                totaleFooterLabel="Totale bambini"
                totaleFooterClass="text-violet-400"
              />
            </section>
          </div>
        </>
      )}
    </div>
  )
}
