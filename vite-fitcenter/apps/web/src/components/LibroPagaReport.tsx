import { Fragment, useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import type { LibroPagaSnapshot, LpagaTurnoRow } from "@/api/libroPaga"
import { CercaFiltroInput } from "@/components/CercaFiltroInput"

const COLORS = ["#46A6D9", "#F59E0B", "#34D399", "#A78BFA", "#F87171", "#FBBF24", "#60A5FA", "#C084FC"]
const btnGhost = "rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800"

function eur(n: number): string {
  return new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" }).format(Number(n || 0))
}

function fmtDateIt(iso: string | null | undefined): string {
  const s = String(iso ?? "").slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "—"
  const [y, m, d] = s.split("-")
  return `${d}/${m}/${y}`
}

function meseLabelIt(ym: string): string {
  if (!/^\d{4}-\d{2}$/.test(ym)) return ym
  const mesi = [
    "gennaio",
    "febbraio",
    "marzo",
    "aprile",
    "maggio",
    "giugno",
    "luglio",
    "agosto",
    "settembre",
    "ottobre",
    "novembre",
    "dicembre",
  ]
  const y = ym.slice(0, 4)
  const m = Number(ym.slice(5, 7))
  return `${mesi[m - 1] ?? ym} ${y}`
}

function prevYearMese(ym: string): string | null {
  if (!/^\d{4}-\d{2}$/.test(ym)) return null
  return `${Number(ym.slice(0, 4)) - 1}-${ym.slice(5, 7)}`
}

function periodoLabel(from: string, to: string): string {
  if (!from) return ""
  if (!to || from === to) return meseLabelIt(from)
  const sameYear = from.slice(0, 4) === to.slice(0, 4)
  if (sameYear) {
    const da = meseLabelIt(from).replace(/\s+\d{4}$/, "")
    return `${da} – ${meseLabelIt(to)}`
  }
  return `${meseLabelIt(from)} – ${meseLabelIt(to)}`
}

function foldNome(s: string): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100
}

type MansioneAgg = { id: string; nome: string; n: number; ore: number; importo: number }
type PersonaAgg = { id: string; nome: string; n: number; ore: number; importo: number }

function aggMansioni(turni: LpagaTurnoRow[]): MansioneAgg[] {
  const map = new Map<string, MansioneAgg>()
  for (const t of turni) {
    const cur = map.get(t.livelloId) ?? { id: t.livelloId, nome: t.livelloNome, n: 0, ore: 0, importo: 0 }
    cur.n += 1
    cur.ore += t.quantita
    cur.importo += t.importo
    map.set(t.livelloId, cur)
  }
  return [...map.values()].sort((a, b) => b.importo - a.importo)
}

function personeDiMansione(turni: LpagaTurnoRow[], livelloId: string): PersonaAgg[] {
  const map = new Map<string, PersonaAgg>()
  for (const t of turni) {
    if (t.livelloId !== livelloId) continue
    const cur = map.get(t.personaleId) ?? { id: t.personaleId, nome: t.personaleNome, n: 0, ore: 0, importo: 0 }
    cur.n += 1
    cur.ore += t.quantita
    cur.importo += t.importo
    map.set(t.personaleId, cur)
  }
  return [...map.values()].sort((a, b) => b.importo - a.importo || a.nome.localeCompare(b.nome, "it"))
}

function matchPrevMansione(row: MansioneAgg, prev: MansioneAgg[]): MansioneAgg | undefined {
  return prev.find((p) => p.id === row.id) ?? prev.find((p) => foldNome(p.nome) === foldNome(row.nome))
}

function deltaClass(n: number): string {
  if (n > 0.004) return "text-emerald-300"
  if (n < -0.004) return "text-rose-300"
  return "text-zinc-400"
}

function fmtDelta(n: number): string {
  const v = round2(n)
  if (Math.abs(v) < 0.005) return "0 €"
  return `${v > 0 ? "+" : "−"}${eur(Math.abs(v))}`
}

function fmtPct(now: number, prev: number): string {
  if (!prev) return now ? "nuovo" : "—"
  const p = ((now - prev) / prev) * 100
  const sign = p > 0.05 ? "+" : p < -0.05 ? "−" : ""
  return `${sign}${Math.abs(p).toFixed(0)}%`
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-4">
      <h2 className="mb-3 text-sm font-medium text-zinc-300">{title}</h2>
      {children}
    </div>
  )
}

function downloadCsv(filename: string, rows: string[][]) {
  const bom = "\uFEFF"
  const csv = rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(";")).join("\n")
  const blob = new Blob([bom + csv], { type: "text/csv;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

type Vista = "riepilogo" | "dipendenti" | "mansioni" | "giorni" | "grafici"

export function LibroPagaReport({
  data,
  loadMese,
  scope,
}: {
  data: LibroPagaSnapshot
  loadMese?: (mese: string, meseA?: string) => Promise<LibroPagaSnapshot>
  /** Stesso filtro reparto della pagina, per il confronto anno scorso. */
  scope?: string
}) {
  const [vista, setVista] = useState<Vista>("riepilogo")
  const [confronta, setConfronta] = useState(true)
  const [openMansione, setOpenMansione] = useState<string | null>(null)
  const [qMansione, setQMansione] = useState("")
  const [rangeOn, setRangeOn] = useState(false)
  const [da, setDa] = useState(data.mese)
  const [a, setA] = useState(data.mese)

  useEffect(() => {
    if (rangeOn) return
    setDa(data.mese)
    setA(data.mese)
  }, [data.mese, rangeOn])

  const daNorm = da <= a ? da : a
  const aNorm = da <= a ? a : da
  const isRange = rangeOn && daNorm !== aNorm
  const needFetch = Boolean(isRange && loadMese)

  const nowQ = useQuery({
    queryKey: ["libro-paga-report-range", daNorm, aNorm, scope ?? ""],
    queryFn: () => loadMese!(daNorm, aNorm),
    enabled: needFetch,
    staleTime: 60_000,
  })
  const view = !needFetch ? data : nowQ.data ?? { ...data, turni: [], mensilita: [] }
  const loadingRange = needFetch && !nowQ.data
  const totImporto = view.mensilita.reduce((s, r) => s + r.importo, 0)
  const totOre = view.mensilita.reduce((s, r) => s + r.ore, 0)
  const mesePrevDa = prevYearMese(daNorm)
  const mesePrevA = prevYearMese(aNorm)
  const anno = daNorm.slice(0, 4)
  const annoPrev = mesePrevDa?.slice(0, 4) ?? String(Number(anno) - 1)
  const labelNow = periodoLabel(daNorm, aNorm)
  const labelPrev = mesePrevDa && mesePrevA ? periodoLabel(mesePrevDa, mesePrevA) : annoPrev

  const prevQ = useQuery({
    queryKey: ["libro-paga-report-prev", daNorm, aNorm, mesePrevDa, mesePrevA, scope ?? ""],
    queryFn: () => loadMese!(mesePrevDa!, mesePrevA && mesePrevA !== mesePrevDa ? mesePrevA : undefined),
    enabled: Boolean(confronta && loadMese && mesePrevDa && mesePrevA),
    staleTime: 60_000,
  })
  const prev = prevQ.data

  const perMansione = useMemo(() => aggMansioni(view.turni), [view.turni])
  const perMansionePrev = useMemo(() => (prev ? aggMansioni(prev.turni) : []), [prev])
  const totPrev = prev?.mensilita.reduce((s, r) => s + r.importo, 0) ?? 0
  const totOrePrev = prev?.mensilita.reduce((s, r) => s + r.ore, 0) ?? 0
  const nPersonePrev = prev?.mensilita.length ?? 0
  const nTurniPrev = prev?.turni.length ?? 0

  const perGiorno = useMemo(() => {
    const map = new Map<string, { giorno: string; n: number; ore: number; importo: number }>()
    for (const t of view.turni) {
      const cur = map.get(t.giorno) ?? { giorno: t.giorno, n: 0, ore: 0, importo: 0 }
      cur.n += 1
      cur.ore += t.quantita
      cur.importo += t.importo
      map.set(t.giorno, cur)
    }
    return [...map.values()].sort((a, b) => a.giorno.localeCompare(b.giorno))
  }, [view.turni])

  const dipendenti = useMemo(
    () => [...view.mensilita].sort((a, b) => b.importo - a.importo),
    [view.mensilita],
  )

  const mesi = data.home.costiMesi.map((c) => ({
    ...c,
    label: c.mese.slice(5) + "/" + c.mese.slice(2, 4),
  }))

  const mansioniUnite = useMemo(() => {
    const rows: { now?: MansioneAgg; prev?: MansioneAgg; key: string; nome: string }[] = []
    const usedPrev = new Set<string>()
    for (const r of perMansione) {
      const p = matchPrevMansione(r, perMansionePrev)
      if (p) usedPrev.add(p.id)
      rows.push({ now: r, prev: p, key: r.id, nome: r.nome })
    }
    for (const p of perMansionePrev) {
      if (usedPrev.has(p.id)) continue
      rows.push({ now: undefined, prev: p, key: `prev-${p.id}`, nome: p.nome })
    }
    return rows.sort((a, b) => (b.now?.importo ?? 0) - (a.now?.importo ?? 0) || (b.prev?.importo ?? 0) - (a.prev?.importo ?? 0))
  }, [perMansione, perMansionePrev])

  const mansioniFiltrate = useMemo(() => {
    const q = foldNome(qMansione)
    if (!q) return mansioniUnite
    return mansioniUnite.filter((r) => {
      if (foldNome(r.nome).includes(q)) return true
      const nowId = r.now?.id
      const prevId = r.prev?.id
      const personeNow = nowId ? personeDiMansione(view.turni, nowId) : []
      const personePrev = prevId && prev ? personeDiMansione(prev.turni, prevId) : []
      return [...personeNow, ...personePrev].some((p) => foldNome(p.nome).includes(q))
    })
  }, [mansioniUnite, qMansione, view.turni, prev])

  const barMansioni = useMemo(() => {
    if (!confronta) return []
    const seen = new Set<string>()
    const rows: { nome: string; [k: string]: string | number }[] = []
    for (const r of perMansione.slice(0, 8)) {
      const p = matchPrevMansione(r, perMansionePrev)
      seen.add(foldNome(r.nome))
      rows.push({ nome: r.nome, [anno]: round2(r.importo), [annoPrev]: round2(p?.importo ?? 0) })
    }
    for (const p of perMansionePrev) {
      if (seen.has(foldNome(p.nome))) continue
      if (rows.length >= 10) break
      rows.push({ nome: p.nome, [anno]: 0, [annoPrev]: round2(p.importo) })
    }
    return rows
  }, [confronta, perMansione, perMansionePrev, anno, annoPrev])

  const viste: { id: Vista; label: string }[] = [
    { id: "riepilogo", label: "Riepilogo" },
    { id: "dipendenti", label: "Per lavoratore" },
    { id: "mansioni", label: "Per mansione" },
    { id: "giorni", label: "Per data" },
    { id: "grafici", label: "Grafici" },
  ]

  function toggleMansione(id: string) {
    setOpenMansione((cur) => (cur === id ? null : id))
  }

  function tabellaPersone(titolo: string, rows: PersonaAgg[]) {
    return (
      <div className="min-w-0">
        <p className="mb-2 text-[11px] uppercase tracking-wide text-zinc-500">{titolo}</p>
        <table className="min-w-full text-left text-sm">
          <thead className="text-[11px] uppercase text-zinc-600">
            <tr>
              <th className="px-2 py-1">Nominativo</th>
              <th className="px-2 py-1 text-right">Turni</th>
              <th className="px-2 py-1 text-right">Valore</th>
              <th className="px-2 py-1 text-right">Importo</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((pe) => (
              <tr key={pe.id} className="border-t border-zinc-800/80 text-zinc-300">
                <td className="px-2 py-1">{pe.nome}</td>
                <td className="px-2 py-1 text-right">{pe.n}</td>
                <td className="px-2 py-1 text-right">{round2(pe.ore)}</td>
                <td className="px-2 py-1 text-right">{eur(pe.importo)}</td>
              </tr>
            ))}
            {!rows.length ? (
              <tr>
                <td className="px-2 py-2 text-zinc-500" colSpan={4}>
                  Nessun nominativo.
                </td>
              </tr>
            ) : (
              <tr className="border-t border-zinc-700 text-zinc-200">
                <td className="px-2 py-1">Totale</td>
                <td className="px-2 py-1 text-right">{rows.reduce((s, r) => s + r.n, 0)}</td>
                <td className="px-2 py-1 text-right">{round2(rows.reduce((s, r) => s + r.ore, 0))}</td>
                <td className="px-2 py-1 text-right">{eur(rows.reduce((s, r) => s + r.importo, 0))}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    )
  }

  function tabellaMansioni(opts: { titolo: string }) {
    const showYoY = confronta && Boolean(prev)
    return (
      <Card title={opts.titolo}>
        <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
          <p className="text-xs text-zinc-500">
            Clicca una mansione per i nominativi
            {showYoY ? ` di ${labelNow} e di ${labelPrev}.` : "."}{" "}
            {qMansione.trim() ? `${mansioniFiltrate.length} risultati.` : null}
          </p>
          <CercaFiltroInput
            value={qMansione}
            onChange={setQMansione}
            placeholder="Cerca mansione o nominativo…"
            className="w-full max-w-xs rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-600"
          />
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full text-left text-sm">
            <thead className="text-xs uppercase text-zinc-500">
              <tr>
                <th className="px-3 py-2">Mansione</th>
                <th className="px-3 py-2 text-right">Turni</th>
                <th className="px-3 py-2 text-right">Valore</th>
                <th className="px-3 py-2 text-right">Importo</th>
                {showYoY ? (
                  <>
                    <th className="px-3 py-2 text-right">{annoPrev}</th>
                    <th className="px-3 py-2 text-right">Diff.</th>
                  </>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {mansioniFiltrate.map((row) => {
                const r = row.now
                const p = showYoY ? row.prev : undefined
                const open = openMansione === row.key
                const persone = open && r ? personeDiMansione(view.turni, r.id) : []
                const personePrev = open && p && prev ? personeDiMansione(prev.turni, p.id) : []
                const importoNow = r?.importo ?? 0
                const importoPrev = p?.importo ?? 0
                const delta = showYoY ? importoNow - importoPrev : 0
                return (
                  <Fragment key={row.key}>
                    <tr
                      className="cursor-pointer border-t border-zinc-800 text-zinc-200 hover:bg-zinc-800/40"
                      onClick={() => toggleMansione(row.key)}
                    >
                      <td className="px-3 py-2">
                        <span className="mr-2 text-zinc-500">{open ? "▾" : "▸"}</span>
                        {row.nome}
                        {!r && showYoY ? (
                          <span className="ml-2 text-[11px] text-zinc-500">solo {annoPrev}</span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 text-right">{r?.n ?? 0}</td>
                      <td className="px-3 py-2 text-right">{r ? round2(r.ore) : 0}</td>
                      <td className="px-3 py-2 text-right">{r ? eur(r.importo) : "—"}</td>
                      {showYoY ? (
                        <>
                          <td className="px-3 py-2 text-right text-zinc-400">{p ? eur(p.importo) : "—"}</td>
                          <td className={`px-3 py-2 text-right ${deltaClass(delta)}`}>
                            {fmtDelta(delta)}
                            <span className="ml-1 text-[11px] text-zinc-500">{fmtPct(importoNow, importoPrev)}</span>
                          </td>
                        </>
                      ) : null}
                    </tr>
                    {open ? (
                      <tr className="border-t border-zinc-800/60 bg-zinc-950/40">
                        <td colSpan={showYoY ? 6 : 4} className="px-3 py-3">
                          <div className={showYoY ? "grid gap-4 lg:grid-cols-2" : ""}>
                            {tabellaPersone(labelNow, persone)}
                            {showYoY ? tabellaPersone(labelPrev, personePrev) : null}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                )
              })}
              {!mansioniFiltrate.length && (
                <tr>
                  <td className="px-3 py-6 text-zinc-500" colSpan={showYoY ? 6 : 4}>
                    {qMansione.trim() ? "Nessuna mansione corrisponde alla ricerca." : "Nessun turno in questo mese."}
                  </td>
                </tr>
              )}
              {!qMansione.trim() && perMansione.length ? (
                <tr className="border-t border-zinc-700 font-medium text-zinc-100">
                  <td className="px-3 py-2">Totale</td>
                  <td className="px-3 py-2 text-right">{view.turni.length}</td>
                  <td className="px-3 py-2 text-right">{round2(totOre)}</td>
                  <td className="px-3 py-2 text-right">{eur(totImporto)}</td>
                  {showYoY ? (
                    <>
                      <td className="px-3 py-2 text-right text-zinc-400">{eur(totPrev)}</td>
                      <td className={`px-3 py-2 text-right ${deltaClass(totImporto - totPrev)}`}>
                        {fmtDelta(totImporto - totPrev)}
                      </td>
                    </>
                  ) : null}
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </Card>
    )
  }

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {viste.map((v) => (
            <button
              key={v.id}
              type="button"
              onClick={() => setVista(v.id)}
              className={`rounded-md px-3 py-1.5 text-sm ${
                vista === v.id ? "bg-amber-500/20 text-amber-200" : "border border-zinc-700 text-zinc-400"
              }`}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {loadMese && mesePrevDa ? (
            <button
              type="button"
              className={
                confronta
                  ? "rounded-md border border-amber-500/60 bg-amber-500/15 px-3 py-1.5 text-sm text-amber-200"
                  : btnGhost
              }
              onClick={() => setConfronta((v) => !v)}
            >
              {confronta ? `Anno scorso (${annoPrev})` : "Confronta anno scorso"}
            </button>
          ) : null}
          <button
            type="button"
            className={btnGhost}
            onClick={() =>
              downloadCsv(`mensilita-${daNorm}${isRange ? `_${aNorm}` : ""}.csv`, [
                ["Nominativo", "Ore", "Importo", "Turni", "Note"],
                ...dipendenti.map((r) => [
                  r.personaleNome,
                  String(r.ore),
                  String(r.importo).replace(".", ","),
                  String(r.nTurni),
                  r.nota,
                ]),
              ])
            }
          >
            CSV mensilità
          </button>
          <button
            type="button"
            className={btnGhost}
            onClick={() =>
              downloadCsv(`turni-${daNorm}${isRange ? `_${aNorm}` : ""}.csv`, [
                ["Data", "Mansione", "Dipendente", "Valore", "Importo", "Note"],
                ...view.turni.map((t) => [
                  fmtDateIt(t.giorno),
                  t.livelloNome,
                  t.personaleNome,
                  String(t.quantita).replace(".", ","),
                  String(t.importo).replace(".", ","),
                  t.note ?? "",
                ]),
              ])
            }
          >
            CSV turni
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-zinc-800 bg-zinc-900/30 px-3 py-2">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`rounded-md px-3 py-1.5 text-sm ${
              !rangeOn ? "bg-amber-500/20 text-amber-200" : "border border-zinc-700 text-zinc-400"
            }`}
            onClick={() => {
              setRangeOn(false)
              setDa(data.mese)
              setA(data.mese)
            }}
          >
            Mese selezionato
          </button>
          <button
            type="button"
            className={`rounded-md px-3 py-1.5 text-sm ${
              rangeOn ? "bg-amber-500/20 text-amber-200" : "border border-zinc-700 text-zinc-400"
            }`}
            onClick={() => {
              setRangeOn(true)
              setDa(`${data.mese.slice(0, 4)}-01`)
              setA(data.mese)
            }}
          >
            Intervallo mesi
          </button>
        </div>
        {rangeOn ? (
          <>
            <label className="grid gap-0.5 text-xs text-zinc-400">
              Da
              <input
                type="month"
                value={da}
                onChange={(e) => setDa(e.target.value)}
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100"
              />
            </label>
            <label className="grid gap-0.5 text-xs text-zinc-400">
              A
              <input
                type="month"
                value={a}
                onChange={(e) => setA(e.target.value)}
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100"
              />
            </label>
          </>
        ) : null}
        <p className="pb-1 text-xs text-zinc-500">
          {loadingRange ? "Carico il periodo…" : labelNow}
          {confronta ? ` vs ${labelPrev}` : ""}
        </p>
      </div>

      {vista === "riepilogo" && (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Card title="Persone">
              <p className="text-2xl font-semibold">{view.mensilita.length}</p>
              <p className="mt-1 text-xs text-zinc-500">{view.personale.length} in anagrafica visibile</p>
              {confronta && prev ? (
                <p className="mt-2 text-xs text-zinc-500">
                  {annoPrev}: {nPersonePrev} ({view.mensilita.length - nPersonePrev >= 0 ? "+" : ""}
                  {view.mensilita.length - nPersonePrev})
                </p>
              ) : null}
            </Card>
            <Card title="Turni">
              <p className="text-2xl font-semibold">{view.turni.length}</p>
              <p className="mt-1 text-xs text-zinc-500">{totOre.toFixed(2)} ore/valore</p>
              {confronta && prev ? (
                <p className="mt-2 text-xs text-zinc-500">
                  {annoPrev}: {nTurniPrev} turni · {round2(totOrePrev)} valore
                </p>
              ) : null}
            </Card>
            <Card title={isRange ? "Importo periodo" : "Importo mese"}>
              <p className="text-2xl font-semibold">{eur(totImporto)}</p>
              {confronta && prevQ.isFetching && !prev ? (
                <p className="mt-2 text-xs text-zinc-500">Carico {labelPrev}…</p>
              ) : null}
              {confronta && prevQ.isError ? (
                <p className="mt-2 text-xs text-rose-300">Anno scorso non disponibile.</p>
              ) : null}
              {confronta && prev ? (
                <p className={`mt-2 text-sm ${deltaClass(totImporto - totPrev)}`}>
                  vs {labelPrev}: {fmtDelta(totImporto - totPrev)} ({fmtPct(totImporto, totPrev)})
                </p>
              ) : null}
            </Card>
          </div>

          {confronta ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
                <p className="text-xs uppercase tracking-wider text-amber-300">{labelNow}</p>
                <p className="mt-1 text-2xl font-semibold text-amber-200">{eur(totImporto)}</p>
                <p className="text-sm text-zinc-400">
                  {view.turni.length} turni · {view.mensilita.length} persone
                </p>
              </div>
              <div className="rounded-xl border border-zinc-700 bg-zinc-900/50 p-4">
                <p className="text-xs uppercase tracking-wider text-zinc-500">
                  {labelPrev}
                  {prevQ.isFetching ? "…" : ""}
                </p>
                <p className="mt-1 text-2xl font-semibold text-zinc-100">
                  {prevQ.isLoading ? "…" : prev ? eur(totPrev) : "Nessun dato"}
                </p>
                <p className="text-sm text-zinc-400">
                  {prev ? `${nTurniPrev} turni · ${nPersonePrev} persone` : "Stesso periodo dell’anno precedente"}
                </p>
              </div>
            </div>
          ) : null}

          {confronta && barMansioni.length > 0 ? (
            <Card title={`Mansioni ${anno} vs ${annoPrev}`}>
              <div className="h-56">
                <ResponsiveContainer>
                  <BarChart data={barMansioni} margin={{ left: 8, right: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="nome" stroke="#71717a" fontSize={10} interval={0} angle={-18} textAnchor="end" height={56} />
                    <YAxis stroke="#71717a" fontSize={11} />
                    <Tooltip
                      contentStyle={{ background: "#18181b", border: "1px solid #27272a" }}
                      formatter={(v: number) => eur(v)}
                    />
                    <Legend />
                    <Bar dataKey={anno} fill="#f59e0b" />
                    <Bar dataKey={annoPrev} fill="#64748b" />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </Card>
          ) : null}

          {tabellaMansioni({ titolo: "Dettaglio per mansione" })}
        </div>
      )}

      {vista === "dipendenti" && (
        <Card title="Costo per lavoratore">
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="text-xs uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">Nominativo</th>
                  <th className="px-3 py-2 text-right">Turni</th>
                  <th className="px-3 py-2 text-right">Valore</th>
                  <th className="px-3 py-2 text-right">Importo</th>
                </tr>
              </thead>
              <tbody>
                {dipendenti.map((r) => (
                  <tr key={r.personaleId} className="border-t border-zinc-800 text-zinc-200">
                    <td className="px-3 py-2">{r.personaleNome}</td>
                    <td className="px-3 py-2 text-right">{r.nTurni}</td>
                    <td className="px-3 py-2 text-right">{r.ore}</td>
                    <td className="px-3 py-2 text-right">{eur(r.importo)}</td>
                  </tr>
                ))}
                <tr className="border-t border-zinc-700 font-medium text-zinc-100">
                  <td className="px-3 py-2">Totale</td>
                  <td className="px-3 py-2 text-right">{view.turni.length}</td>
                  <td className="px-3 py-2 text-right">{totOre.toFixed(2)}</td>
                  <td className="px-3 py-2 text-right">{eur(totImporto)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {vista === "mansioni" && tabellaMansioni({ titolo: "Costo per mansione" })}

      {vista === "giorni" && (
        <Card title="Costo per data">
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="text-xs uppercase text-zinc-500">
                <tr>
                  <th className="px-3 py-2">Data</th>
                  <th className="px-3 py-2 text-right">Turni</th>
                  <th className="px-3 py-2 text-right">Valore</th>
                  <th className="px-3 py-2 text-right">Importo</th>
                </tr>
              </thead>
              <tbody>
                {perGiorno.map((r) => (
                  <tr key={r.giorno} className="border-t border-zinc-800 text-zinc-200">
                    <td className="px-3 py-2">{fmtDateIt(r.giorno)}</td>
                    <td className="px-3 py-2 text-right">{r.n}</td>
                    <td className="px-3 py-2 text-right">{Math.round(r.ore * 100) / 100}</td>
                    <td className="px-3 py-2 text-right">{eur(r.importo)}</td>
                  </tr>
                ))}
                {!perGiorno.length && (
                  <tr>
                    <td className="px-3 py-6 text-zinc-500" colSpan={4}>
                      Nessun turno in questo mese.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {vista === "grafici" && (
        <div className="grid gap-4 lg:grid-cols-2">
          {mesi.length > 0 && (
            <Card title="Andamento costo dipendenti">
              <div className="h-56">
                <ResponsiveContainer>
                  <LineChart data={mesi}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="label" stroke="#71717a" fontSize={11} />
                    <YAxis stroke="#71717a" fontSize={11} />
                    <Tooltip formatter={(v: number) => eur(v)} />
                    <Line type="monotone" dataKey="totale" stroke="#46A6D9" dot={false} name="Costo" />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </Card>
          )}
          {mesi.length > 0 && (
            <Card title="Costo per reparto">
              <div className="h-56">
                <ResponsiveContainer>
                  <LineChart data={mesi}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="label" stroke="#71717a" fontSize={11} />
                    <YAxis stroke="#71717a" fontSize={11} />
                    <Tooltip formatter={(v: number) => eur(v)} />
                    <Legend />
                    <Line type="monotone" dataKey="piscina" stroke="#46A6D9" dot={false} name="piscina" />
                    <Line type="monotone" dataKey="palestra" stroke="#F87171" dot={false} name="fitness" />
                    <Line type="monotone" dataKey="ristorante" stroke="#34D399" dot={false} name="aqua" />
                    <Line type="monotone" dataKey="miscellanea" stroke="#FBBF24" dot={false} name="miscellanea" />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </Card>
          )}
          {view.home.donut.some((d) => d.value) && (
            <Card title={isRange ? "Costo periodo" : "Costo mese corrente"}>
              <div className="h-56">
                <ResponsiveContainer>
                  <PieChart>
                    <Pie data={view.home.donut} dataKey="value" nameKey="label" innerRadius={50} outerRadius={80}>
                      {view.home.donut.map((d, i) => (
                        <Cell key={d.label} fill={COLORS[i % COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip formatter={(v: number) => eur(v)} />
                    <Legend />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            </Card>
          )}
          {perMansione.length > 0 && (
            <Card title="Riparto mansioni (mese)">
              <div className="h-56">
                <ResponsiveContainer>
                  <PieChart>
                    <Pie
                      data={perMansione.slice(0, 8).map((r) => ({ label: r.nome, value: Math.round(r.importo * 100) / 100 }))}
                      dataKey="value"
                      nameKey="label"
                      innerRadius={50}
                      outerRadius={80}
                    >
                      {perMansione.slice(0, 8).map((d, i) => (
                        <Cell key={d.nome} fill={COLORS[i % COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip formatter={(v: number) => eur(v)} />
                    <Legend />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            </Card>
          )}
          {view.home.miscDonut.length > 0 && (
            <Card title="Miscellanea">
              <div className="h-56">
                <ResponsiveContainer>
                  <PieChart>
                    <Pie data={view.home.miscDonut} dataKey="value" nameKey="label" innerRadius={50} outerRadius={80}>
                      {view.home.miscDonut.map((d, i) => (
                        <Cell key={d.label} fill={COLORS[i % COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip formatter={(v: number) => eur(v)} />
                    <Legend />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            </Card>
          )}
          {!mesi.length && !perMansione.length && (
            <p className="text-sm text-zinc-500">Nessun dato grafico per il periodo selezionato.</p>
          )}
        </div>
      )}
      <p className="text-xs text-zinc-500">
        I report usano il mese (o l’intervallo) e il reparto selezionati. Responsabile: solo il proprio reparto. Il
        confronto prende lo stesso periodo dell’anno precedente.
      </p>
    </div>
  )
}
