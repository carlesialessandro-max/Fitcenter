import { useState, useEffect } from "react"
import { Link, Navigate } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
} from "recharts"
import { dataApi, type OraLavorata, type BudgetIncentiviMese } from "@/api/data"
import { chiamateApi } from "@/api/chiamate"
import { useAuth } from "@/contexts/AuthContext"
import { DettaglioVenditePrimoPiano } from "@/components/DettaglioVenditePrimoPiano"
import { KpiRow, TabellaConsulenti, TabellaIncentivi } from "@/components/DettaglioBloccoView"

const COLORS_FONTE = ["#3b82f6", "#22c55e", "#f97316"]

function emptyIncentivi(): BudgetIncentiviMese {
  return {
    referral: { soglia: 10, premio: 100, extraFinoA: 15, extra1Euro: 5, extra2Euro: 10 },
    spa: { premioOgni: 0, soglia: 0, premioSoglia: 0, extraOltre: 0 },
    reformer: { premioOgni: 0, soglia: 0, premioSoglia: 0, extraOltre: 0 },
    estivo: { premioOgni: 0, soglia: 0, premioSoglia: 0, extraOltre: 0 },
    premioBudget90Euro: 50,
    premioBudget100Euro: 100,
    raggiungimentoBudgetEuro: 100,
    oreExtraEuroOra: 10,
  }
}

function localIsoDate(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function fmtDateIt(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return iso
  return `${m[3]}/${m[2]}/${m[1]}`
}

/** Allineato alla cache API «oggi»: ricalcolo ogni 2 minuti. */
const TODAY_REFRESH_MS = 2 * 60 * 1000

function currentTodayBucket(): number {
  return Math.floor(Date.now() / TODAY_REFRESH_MS)
}


export function Dashboard() {
  const queryClient = useQueryClient()
  const { role, consulenteFilter, consulenteNome } = useAuth()
  if (role === "istruttore") return <Navigate to="/corsi" replace />
  if (role === "calendari") return <Navigate to="/calendario" replace />
  const [budgetModal, setBudgetModal] = useState(false)
  const annoInCorso = new Date().getFullYear()
  const [asOf, setAsOf] = useState(() => localIsoDate())
  const todayIso = localIsoDate()
  const isAdminToday = role === "admin" ? asOf === todayIso : true
  const todayHourBucket = isAdminToday ? currentTodayBucket() : null
  const todayStaleMs = isAdminToday ? TODAY_REFRESH_MS : 30_000
  const [budgetAnno, setBudgetAnno] = useState(annoInCorso)
  const [budgetMese, setBudgetMese] = useState(new Date().getMonth() + 1)
  const [budgetPerConsulente, setBudgetPerConsulente] = useState<Record<string, number>>({})
  const [budgetIncentivi, setBudgetIncentivi] = useState<BudgetIncentiviMese>(emptyIncentivi)
  const now = new Date()
  const [annoConsulente, setAnnoConsulente] = useState(now.getFullYear())
  const [meseConsulente, setMeseConsulente] = useState(now.getMonth() + 1)
  const [giornoConsulente, setGiornoConsulente] = useState(now.getDate())
  const todayStr = localIsoDate(now)
  const [oraLavorataGiorno, setOraLavorataGiorno] = useState(todayStr)
  const [oraLavorataInizio, setOraLavorataInizio] = useState("09:00")
  const [oraLavorataFine, setOraLavorataFine] = useState("18:00")

  const { data, isLoading, isFetching, error, refetch: refetchDashboard } = useQuery({
    queryKey: ["dashboard", consulenteFilter, role === "admin" ? asOf : null, todayHourBucket],
    queryFn: () => dataApi.getDashboard(consulenteFilter, role === "admin" ? asOf : undefined),
    retry: 0,
    refetchOnWindowFocus: isAdminToday,
    refetchOnReconnect: isAdminToday,
    refetchInterval: isAdminToday ? TODAY_REFRESH_MS : false,
    staleTime: role === "admin" && !isAdminToday ? 6 * 60 * 60 * 1000 : todayStaleMs,
    gcTime: role === "admin" && !isAdminToday ? 24 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000,
    placeholderData: (prev, prevQuery) => {
      if (!prevQuery) return undefined
      if (prevQuery.queryKey[2] !== (role === "admin" ? asOf : null)) return undefined
      return prev
    },
  })

  const { data: budgetData } = useQuery({
    queryKey: ["budget", budgetAnno],
    queryFn: () => dataApi.getBudget(budgetAnno),
    enabled: budgetModal && role === "admin",
  })

  const setBudgetMutation = useMutation({
    mutationFn: async () => {
      const consulenti = budgetData?.consulenti ?? []
      for (const label of consulenti) {
        const val = budgetPerConsulente[label]
        if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
          await dataApi.setBudget(budgetAnno, budgetMese, val, label)
        }
      }
      await dataApi.setBudget(budgetAnno, budgetMese, undefined, undefined, budgetIncentivi)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["dashboard"] })
      queryClient.invalidateQueries({ queryKey: ["budget"] })
      queryClient.invalidateQueries({ queryKey: ["budget-incentivi"] })
      setBudgetModal(false)
    },
  })
  const { data: chiamateStats } = useQuery({
    queryKey: ["chiamate-stats"],
    queryFn: () => chiamateApi.getStats(),
  })

  useEffect(() => {
    if (!budgetModal || !budgetData?.perConsulente) return
    const byLabel: Record<string, number> = {}
    budgetData.perConsulente
      .filter((p) => p.anno === budgetAnno && p.mese === budgetMese)
      .forEach((p) => { byLabel[p.consulenteLabel] = p.budget })
    setBudgetPerConsulente(byLabel)
    const inc = budgetData.incentivi?.find((row) => row.anno === budgetAnno && row.mese === budgetMese)?.incentivi
    setBudgetIncentivi(
      inc
        ? {
            ...emptyIncentivi(),
            ...inc,
            referral: { ...emptyIncentivi().referral, ...inc.referral },
            spa: { ...emptyIncentivi().spa, ...inc.spa },
            reformer: { ...emptyIncentivi().reformer, ...inc.reformer },
            estivo: { ...emptyIncentivi().estivo, ...inc.estivo },
            premioBudget100Euro: inc.premioBudget100Euro || inc.raggiungimentoBudgetEuro || 100,
            premioBudget90Euro:
              inc.premioBudget90Euro || Math.round((inc.premioBudget100Euro || inc.raggiungimentoBudgetEuro || 100) / 2),
            raggiungimentoBudgetEuro: inc.premioBudget100Euro || inc.raggiungimentoBudgetEuro || 100,
          }
        : emptyIncentivi()
    )
  }, [budgetModal, budgetData?.perConsulente, budgetData?.incentivi, budgetAnno, budgetMese])

  const totaleBudgetForm = (budgetData?.consulenti ?? []).reduce((s, label) => {
    const v = budgetPerConsulente[label]
    return s + (typeof v === "number" && Number.isFinite(v) ? v : 0)
  }, 0)

  const shortConsulente = (label: string) => label.split(" ")[0] ?? label
  const mesiBudget = ["Gen", "Feb", "Mar", "Apr", "Mag", "Giu", "Lug", "Ago", "Set", "Ott", "Nov", "Dic"]

  const oggiDate = role === "admin" ? new Date(`${asOf}T12:00:00Z`) : new Date(annoConsulente, meseConsulente - 1, 15)
  const annoOggi = role === "admin" ? oggiDate.getFullYear() : annoConsulente
  const meseOggi = role === "admin" ? (oggiDate.getMonth() + 1) : meseConsulente
  const giorniNelMeseSel = new Date(annoOggi, meseOggi, 0).getDate()
  const giornoOggi = role === "admin" ? oggiDate.getDate() : Math.min(giornoConsulente, giorniNelMeseSel)

  const { data: incentiviProgress } = useQuery({
    queryKey: ["budget-incentivi", annoOggi, meseOggi, role, consulenteNome],
    queryFn: () => dataApi.getBudgetIncentivi(annoOggi, meseOggi),
    enabled: role === "admin" || role === "operatore",
    staleTime: 60_000,
  })

  const {
    data: dettaglioGiornoMese,
    isLoading: dettaglioLoading,
    isFetching: dettaglioFetching,
    isError: dettaglioError,
    refetch: refetchDettaglio,
  } = useQuery({
    queryKey: ["dettaglio-oggi-mese", annoOggi, meseOggi, giornoOggi, consulenteFilter, role === "admin" ? asOf : null, todayHourBucket],
    queryFn: () => dataApi.getDettaglioMese(annoOggi, meseOggi, giornoOggi, consulenteFilter, role === "admin" ? asOf : undefined),
    retry: 0,
    refetchOnWindowFocus: isAdminToday,
    refetchOnReconnect: isAdminToday,
    refetchInterval: isAdminToday ? TODAY_REFRESH_MS : false,
    staleTime: role === "admin" && !isAdminToday ? 7 * 24 * 60 * 60 * 1000 : todayStaleMs,
    gcTime: role === "admin" && !isAdminToday ? 30 * 24 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000,
    placeholderData: (prev, prevQuery) => {
      if (!prevQuery) return undefined
      if (prevQuery.queryKey[3] !== giornoOggi) return undefined
      if (prevQuery.queryKey[5] !== (role === "admin" ? asOf : null)) return undefined
      return prev
    },
  })

  const { data: dettaglioAnnoData } = useQuery({
    queryKey: ["dettaglio-anno", annoOggi, role === "admin" ? asOf : null, todayHourBucket],
    queryFn: () => dataApi.getDettaglioAnno(annoOggi, role === "admin" ? asOf : undefined),
    enabled: role === "admin" && !dettaglioLoading,
    retry: false,
    refetchOnWindowFocus: isAdminToday,
    refetchOnReconnect: isAdminToday,
    refetchInterval: isAdminToday ? TODAY_REFRESH_MS : false,
    staleTime: role === "admin" && !isAdminToday ? 7 * 24 * 60 * 60 * 1000 : todayStaleMs,
    gcTime: role === "admin" && !isAdminToday ? 30 * 24 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000,
  })

  const annoOre = now.getFullYear()
  const meseOre = now.getMonth() + 1
  const { data: oreLavorate = [] } = useQuery({
    queryKey: ["ore-lavorate", consulenteNome, annoOre, meseOre],
    queryFn: () => dataApi.getOreLavorate({ consulente: consulenteNome || undefined, anno: annoOre, mese: meseOre }),
    enabled: role === "operatore" && !!consulenteNome,
  })
  const postOraLavorataMutation = useMutation({
    mutationFn: () =>
      dataApi.postOraLavorata({
        consulenteNome: consulenteNome ?? "",
        giorno: oraLavorataGiorno,
        oraInizio: oraLavorataInizio,
        oraFine: oraLavorataFine,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["ore-lavorate"] })
      setOraLavorataGiorno(todayStr)
      setOraLavorataInizio("09:00")
      setOraLavorataFine("18:00")
    },
  })
  const deleteOraLavorataMutation = useMutation({
    mutationFn: (id: string) => dataApi.deleteOraLavorata(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ore-lavorate"] }),
  })

  const dettaglioPending = dettaglioLoading || dettaglioFetching
  const fatalApiError =
    !dettaglioPending &&
    !(isLoading || isFetching) &&
    error &&
    !data &&
    dettaglioError &&
    !dettaglioGiornoMese

  if (fatalApiError) {
    const errMsg = (error as Error)?.message?.trim()
    return (
      <div className="p-6">
        <p className="text-red-400">
          Errore: {errMsg || "connessione all’API non disponibile (timeout o server spento)"}. Verifica che l’API backend sia avviata.
        </p>
        <button
          type="button"
          onClick={() => {
            void refetchDashboard()
            void refetchDettaglio()
          }}
          className="mt-4 rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-400"
        >
          Riprova
        </button>
      </div>
    )
  }

  const safeNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
  const kpiLoading = !data && !error && (isLoading || isFetching)

  const oggi = role === "admin"
    ? fmtDateIt(asOf)
    : (() => {
        const d = new Date(annoOggi, meseOggi - 1, giornoOggi)
        return d.toLocaleDateString("it-IT", { day: "2-digit", month: "long", year: "numeric" })
      })()


  return (
    <div className="p-6">
      {(isFetching || kpiLoading) && isAdminToday && (
        <p className="mb-3 text-sm text-amber-400/90">Aggiornamento totali in corso…</p>
      )}
      {(isFetching || kpiLoading) && !isAdminToday && (
        <p className="mb-3 text-sm text-amber-400/90">Caricamento totali per {fmtDateIt(asOf)}…</p>
      )}
      {error && (
        <p className="mb-3 text-sm text-red-400">
          Aggiornamento non riuscito: {(error as Error)?.message?.trim() || "errore di rete"}. I dati mostrati sono quelli dell’ultima richiesta riuscita.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-100">
            {role === "admin" ? "Panoramica del centro fitness" : "Le tue vendite"}
          </h1>
          <p className="mt-1 text-sm text-zinc-400">— {oggi}</p>
        </div>
        {role === "admin" && (
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-zinc-400">
              Data
              <input
                type="date"
                value={asOf}
                max={todayIso}
                onChange={(e) => {
                  const v = e.target.value
                  setAsOf(v > todayIso ? todayIso : v)
                }}
                lang="it-IT"
                title="Formato data: gg/mm/aaaa"
                className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
              />
            </label>
            <button
              type="button"
              onClick={() => setBudgetModal(true)}
              className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-400"
            >
              Imposta budget
            </button>
          </div>
        )}
      </div>

      {/* Consulente: in primo piano due card (Giorno / Mese) con vendite e % obiettivo */}
      {role === "operatore" && (
        <div className="mt-6">
          <DettaglioVenditePrimoPiano
            annoSelezionato={annoConsulente}
            meseSelezionato={meseConsulente}
            onAnnoChange={(y) => setAnnoConsulente(Number.isFinite(y) ? y : new Date().getFullYear())}
            onMeseChange={(m) => setMeseConsulente(Math.max(1, Math.min(12, Math.floor(m))))}
            giornoSelezionato={giornoConsulente}
            onGiornoChange={setGiornoConsulente}
            dettaglio={dettaglioGiornoMese}
            dettaglioLoading={dettaglioPending}
            dettaglioError={dettaglioError ? (dettaglioGiornoMese ? undefined : "Errore caricamento vendite") : undefined}
          />
        </div>
      )}

      {/* Convalide ore lavorate (solo consulenti): data, ora inizio, ora fine */}
      {role === "operatore" && consulenteNome && (
        <div className="mt-6 rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
          <h2 className="mb-3 text-lg font-semibold text-zinc-100">Convalide ore lavorate</h2>
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-sm text-zinc-400">
              Data
              <input
                type="date"
                value={oraLavorataGiorno}
                onChange={(e) => setOraLavorataGiorno(e.target.value)}
                className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-sm text-zinc-400">
              Ora inizio
              <input
                type="time"
                value={oraLavorataInizio}
                onChange={(e) => setOraLavorataInizio(e.target.value)}
                className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-sm text-zinc-400">
              Ora fine
              <input
                type="time"
                value={oraLavorataFine}
                onChange={(e) => setOraLavorataFine(e.target.value)}
                className="rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100"
              />
            </label>
            <button
              type="button"
              onClick={() => postOraLavorataMutation.mutate()}
              disabled={postOraLavorataMutation.isPending}
              className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
            >
              {postOraLavorataMutation.isPending ? "Salvataggio..." : "Aggiungi"}
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-700 text-zinc-500">
                  <th className="pb-2 pr-4 font-medium">Data</th>
                  <th className="pb-2 pr-4 font-medium">Ora inizio</th>
                  <th className="pb-2 pr-4 font-medium">Ora fine</th>
                  <th className="pb-2 font-medium">Azioni</th>
                </tr>
              </thead>
              <tbody className="text-zinc-300">
                {oreLavorate.length === 0 && (
                  <tr>
                    <td colSpan={4} className="py-4 text-center text-zinc-500">
                      Nessuna ora registrata per questo mese. Aggiungi con data, ora inizio e ora fine.
                    </td>
                  </tr>
                )}
                {oreLavorate.map((r: OraLavorata) => (
                  <tr key={r.id} className="border-b border-zinc-800/50 hover:bg-zinc-800/30">
                    <td className="py-2 pr-4">{new Date(r.giorno + "T12:00:00").toLocaleDateString("it-IT")}</td>
                    <td className="py-2 pr-4">{r.oraInizio}</td>
                    <td className="py-2 pr-4">{r.oraFine}</td>
                    <td className="py-2">
                      <button
                        type="button"
                        onClick={() => deleteOraLavorataMutation.mutate(r.id)}
                        disabled={deleteOraLavorataMutation.isPending}
                        className="text-red-400 hover:underline disabled:opacity-50"
                      >
                        Elimina
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* KPI: per operatore titolo "Riepilogo" per dare contesto */}
      <div className="mt-8">
        {role === "operatore" && (
          <h2 className="mb-3 text-sm font-medium text-zinc-500">Riepilogo</h2>
        )}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <p className="text-sm text-zinc-400">Lead totali</p>
          <p className="mt-1 text-2xl font-semibold text-zinc-100">{kpiLoading ? "…" : (data?.leadTotali ?? "—")}</p>
          <p className="mt-0.5 text-xs text-zinc-500">
            {kpiLoading ? "…" : `${data?.leadVinti ?? 0} vinti — ${data?.leadPersi ?? 0} persi`}
          </p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <p className="text-sm text-zinc-400">Abbonamenti attivi</p>
          <p className="mt-1 text-2xl font-semibold text-emerald-400">{kpiLoading ? "…" : (data?.abbonamentiAttivi ?? "—")}</p>
          <p className="mt-0.5 text-xs text-zinc-500">
            {kpiLoading
              ? "…"
              : `esclusi tesseramenti — ${data?.abbonamentiInScadenza ?? 0} (30 gg) / ${data?.abbonamentiInScadenza60 ?? 0} (60 gg) in scadenza`}
          </p>
          {role === "admin" && (
            <Link
              to={`/attivi-analisi?asOf=${encodeURIComponent(asOf)}`}
              className="mt-3 inline-flex w-full items-center justify-center rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 transition hover:border-emerald-400/60 hover:bg-emerald-500/20"
            >
              Grafici attivi (durata · adulti / bambini)
            </Link>
          )}
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <p className="text-sm text-zinc-400">Entrate mese (consuntivo a oggi)</p>
          <p
            className={`mt-1 text-2xl font-semibold ${
              kpiLoading ? "text-zinc-500" : safeNum(data?.entrateMese) < 0 ? "text-red-400" : "text-amber-400"
            }`}
          >
            {kpiLoading ? "…" : `€${safeNum(data?.entrateMese).toLocaleString("it-IT", { minimumFractionDigits: 2 })}`}
          </p>
          <p className="mt-0.5 text-xs text-zinc-500">{kpiLoading ? "…" : `${data?.percentualeBudget ?? 0}% del budget mese`}</p>
          {!kpiLoading && (data?.crossElencoEuro ?? 0) > 0 ? (
            <p className="mt-1 text-xs text-violet-300">
              Cross €{(data?.crossElencoEuro ?? 0).toLocaleString("it-IT", { minimumFractionDigits: 2 })}
              {(data?.crossEuro ?? 0) > 0.005
                ? ` · extra nel totale €${(data?.crossEuro ?? 0).toLocaleString("it-IT", { minimumFractionDigits: 2 })}`
                : ` · già nel venduto €${(data?.crossGiaNelVendutoEuro ?? 0).toLocaleString("it-IT", { minimumFractionDigits: 2 })}`}
              {" · "}
              <Link to="/vendite-cross" className="underline decoration-violet-500/40 hover:text-violet-200">
                dettaglio
              </Link>
            </p>
          ) : !kpiLoading && (data?.crossEuro ?? 0) > 0.005 ? (
            <p className="mt-1 text-xs text-violet-300">
              incl. extra Cross €{(data?.crossEuro ?? 0).toLocaleString("it-IT", { minimumFractionDigits: 2 })}
            </p>
          ) : null}
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <p className="text-sm text-zinc-400">Budget mese / anno</p>
          <p className="mt-1 text-2xl font-semibold text-zinc-100">
            {kpiLoading ? "…" : `€${Math.round(data?.budgetMese ?? 0).toLocaleString("it-IT")}`}
          </p>
          <p className="mt-0.5 text-xs text-zinc-500">
            {kpiLoading
              ? "…"
              : role === "admin"
                ? `anno: €${Math.round(data?.budgetAnno ?? 0).toLocaleString("it-IT")} (somma Carmen + Serena + Ombretta)`
                : `anno: €${Math.round(data?.budgetAnno ?? 0).toLocaleString("it-IT")}${
                    consulenteNome ? ` · ${consulenteNome.split(" ")[0]}` : ""
                  }`}
          </p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <p className="text-sm text-zinc-400">Tasso conversione</p>
          <p className="mt-1 text-2xl font-semibold text-violet-400">{kpiLoading ? "…" : `${data?.tassoConversione ?? 0}%`}</p>
          <p className="mt-0.5 text-xs text-zinc-500">{kpiLoading ? "…" : `${data?.clientiAttivi ?? 0} clienti attivi`}</p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
          <p className="text-sm text-zinc-400">Chiamate</p>
          <p className="mt-1 text-2xl font-semibold text-cyan-400">{chiamateStats?.oggi ?? 0}</p>
          <p className="mt-0.5 text-xs text-zinc-500">oggi — {chiamateStats?.settimana ?? 0} questa settimana</p>
        </div>
        </div>
      </div>

      {/* Totale del giorno / Totale per mese / Totale per anno (stessi parametri per consulenti) */}
      {role === "admin" && !dettaglioGiornoMese && dettaglioPending ? (
        <p className="mt-6 text-sm text-amber-400/90">Caricamento vendite giorno/mese…</p>
      ) : null}
      {role === "admin" && dettaglioGiornoMese && !dettaglioAnnoData ? (
        <p className="mt-4 text-sm text-zinc-500">Caricamento totali anno in sottofondo…</p>
      ) : null}
      {(dettaglioGiornoMese || dettaglioAnnoData) && (
        <div className="mt-8 space-y-8">
          {dettaglioGiornoMese && (
            <>
              <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
                <h2 className="mb-3 text-lg font-semibold text-zinc-100">
                  {dettaglioGiornoMese.giornoLabel ?? `Giorno ${giornoOggi}/${meseOggi}/${annoOggi}`}
                </h2>
                <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">Riepilogo</p>
                <KpiRow b={dettaglioGiornoMese.dettaglioGiorno} />
                {role === "admin" && (
                  <>
                    <p className="mb-2 mt-4 text-xs font-medium uppercase tracking-wider text-zinc-500">Dettaglio per consulente</p>
                    <TabellaConsulenti rows={dettaglioGiornoMese.dettaglioGiorno.perConsulente} />
                  </>
                )}
              </section>
              <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
                <h2 className="mb-3 text-lg font-semibold text-zinc-100">
                  {dettaglioGiornoMese.meseLabel ?? `Mese ${meseOggi} ${annoOggi}`}
                </h2>
                <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">Riepilogo</p>
                <KpiRow b={dettaglioGiornoMese.dettaglioMese} />
                {role === "admin" && (
                  <>
                    <p className="mb-2 mt-4 text-xs font-medium uppercase tracking-wider text-zinc-500">Dettaglio per consulente</p>
                    <TabellaConsulenti rows={dettaglioGiornoMese.dettaglioMese.perConsulente} />
                    {incentiviProgress ? (
                      <TabellaIncentivi data={incentiviProgress} titolo="Incentivi (referral, budget, ore extra, SPA, Reformer, ESTIVO)" />
                    ) : null}
                  </>
                )}
              </section>
            </>
          )}
          {dettaglioAnnoData && (
            <section className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
              <h2 className="mb-3 text-lg font-semibold text-zinc-100">
                {dettaglioAnnoData.annoLabel}
              </h2>
              <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">Riepilogo</p>
              <KpiRow b={dettaglioAnnoData.dettaglio} />
              {role === "admin" && (
                <>
                  <p className="mb-2 mt-4 text-xs font-medium uppercase tracking-wider text-zinc-500">Dettaglio per consulente</p>
                  <TabellaConsulenti rows={dettaglioAnnoData.dettaglio.perConsulente} />
                </>
              )}
            </section>
          )}
        </div>
      )}

      {/* Analisi: venduto, telefonate, ore lavorate */}
      {role === "admin" && chiamateStats && chiamateStats.perConsulente.length > 0 && (
        <div className="mt-6 rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
          <h2 className="text-sm font-medium text-zinc-400">Telefonate fatte (analisi per consulente)</h2>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[200px] text-sm">
              <thead>
                <tr className="border-b border-zinc-700 text-left text-zinc-500">
                  <th className="pb-2 pr-4 font-medium">Consulente</th>
                  <th className="pb-2 font-medium text-right">N° chiamate</th>
                </tr>
              </thead>
              <tbody className="text-zinc-300">
                {chiamateStats.perConsulente.map((row) => (
                  <tr key={row.consulenteNome} className="border-b border-zinc-800/50">
                    <td className="py-2 pr-4">{row.consulenteNome}</td>
                    <td className="py-2 text-right font-medium text-cyan-400">{row.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data && (
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
          <h2 className="text-sm font-medium text-zinc-400">Vendite vs budget mensile</h2>
          <div className="mt-2 h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.venditePerMese}>
                <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" />
                <XAxis dataKey="mese" stroke="#71717a" fontSize={12} />
                <YAxis stroke="#71717a" fontSize={12} tickFormatter={(v) => `€${v}`} />
                <Tooltip
                  contentStyle={{ backgroundColor: "#27272a", border: "1px solid #3f3f46" }}
                  formatter={(value: number) => [`€${value.toLocaleString("it-IT")}`, ""]}
                  labelFormatter={(l) => l}
                />
                <Legend />
                <Bar dataKey="vendite" name="Vendite" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                <Bar dataKey="budget" name="Budget" fill="#52525b" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
          <h2 className="text-sm font-medium text-zinc-400">Lead per fonte</h2>
          <div className="mt-2 h-64">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={data.leadPerFonte}
                  dataKey="count"
                  nameKey="fonte"
                  cx="50%"
                  cy="50%"
                  innerRadius={50}
                  outerRadius={80}
                  paddingAngle={2}
                  label={({ fonte, count }) => `${fonte}: ${count}`}
                >
                  {data.leadPerFonte.map((_, i) => (
                    <Cell key={i} fill={COLORS_FONTE[i % COLORS_FONTE.length]} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{ backgroundColor: "#27272a", border: "1px solid #3f3f46" }}
                />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
      )}

      {data && (
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
          <h2 className="text-sm font-medium text-zinc-400">In scadenza (30 giorni)</h2>
          <p className="mt-3 text-2xl font-semibold text-amber-400">{data.abbonamentiInScadenza ?? 0}</p>
          <p className="mt-0.5 text-xs text-zinc-500">totale</p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
          <h2 className="text-sm font-medium text-zinc-400">In scadenza (60 giorni)</h2>
          <p className="mt-3 text-2xl font-semibold text-amber-400">{data.abbonamentiInScadenza60 ?? 0}</p>
          <p className="mt-0.5 text-xs text-zinc-500">totale</p>
        </div>
      </div>
      )}

      {budgetModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900 p-4">
            <h3 className="text-lg font-semibold text-zinc-100">Budget per consulente (totale mese = somma)</h3>
            <p className="mt-1 text-xs text-zinc-500">
              Budget vendite abbonamenti per consulente, più regole incentivo (referral a scaglioni, 100% budget, ore
              extra, SPA e Reformer a pezzi).
            </p>
            <div className="mt-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-zinc-500">Anno</label>
                  <input
                    type="number"
                    value={budgetAnno}
                    onChange={(e) => {
                      setBudgetPerConsulente({})
                      setBudgetAnno(Number(e.target.value))
                    }}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 text-zinc-100"
                  />
                </div>
                <div>
                  <label className="block text-xs text-zinc-500">Mese</label>
                  <select
                    value={budgetMese}
                    onChange={(e) => {
                      setBudgetPerConsulente({})
                      setBudgetMese(Number(e.target.value))
                    }}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 text-zinc-100"
                  >
                    {["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"].map((nome, i) => (
                      <option key={i} value={i + 1}>{nome}</option>
                    ))}
                  </select>
                </div>
              </div>
              {(budgetData?.consulenti ?? []).map((label) => (
                <div key={label}>
                  <label className="block text-xs text-zinc-500">Budget {label} (€)</label>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    placeholder="es. 28000"
                    value={budgetPerConsulente[label] ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value
                      setBudgetPerConsulente((prev) => {
                        const next = { ...prev }
                        if (raw === "") delete next[label]
                        else next[label] = Number(raw)
                        return next
                      })
                    }}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 text-zinc-100"
                  />
                </div>
              ))}
              <p className="text-xs text-zinc-500">
                Totale mese abbonamenti: €{Math.round(totaleBudgetForm).toLocaleString("it-IT")}
                {totaleBudgetForm === 0 && (
                  <span className="ml-1 text-amber-500/90">— inserisci i tre importi e salva</span>
                )}
              </p>
              <div className="rounded-lg border border-violet-900/50 bg-violet-950/20 p-3 space-y-4">
                <div>
                  <h4 className="text-sm font-medium text-zinc-200">Regole incentivo (stesse per tutte)</h4>
                  <p className="mt-0.5 text-[11px] text-zinc-500">
                    Ogni obiettivo è indipendente e si paga alla propria soglia. Budget: 50 € al 90%, 100 € al 100%.
                    Referral a scaglioni. SPA / Reformer / ESTIVO: sotto soglia 0 € se «€ per vendita» è 0; alla soglia
                    bonus + extra sui pezzi oltre. Ore extra: totale del mese (non settimana), 10 €/ora a mese
                    chiuso oltre Carmen 40h / Serena e Ombretta 30h.
                  </p>
                </div>
                <div className="grid gap-2 text-xs text-zinc-300 sm:grid-cols-2">
                  <label className="grid gap-1">
                    Obiettivo referral (n)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.referral.soglia || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          referral: { ...p.referral, soglia: Number(e.target.value) || 0 },
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1">
                    Premio al raggiungimento (€)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.referral.premio || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          referral: { ...p.referral, premio: Number(e.target.value) || 0 },
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1">
                    Extra 1 fino a (n)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.referral.extraFinoA || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          referral: { ...p.referral, extraFinoA: Number(e.target.value) || 0 },
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1">
                    Extra 1 € ciascuno (10→15)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.referral.extra1Euro || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          referral: { ...p.referral, extra1Euro: Number(e.target.value) || 0 },
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1 sm:col-span-2">
                    Extra 2 € ciascuno (oltre 15)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.referral.extra2Euro || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          referral: { ...p.referral, extra2Euro: Number(e.target.value) || 0 },
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1">
                    Premio al 90% del budget (€)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.premioBudget90Euro || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          premioBudget90Euro: Number(e.target.value) || 0,
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1">
                    Premio al 100% del budget (€)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.premioBudget100Euro || budgetIncentivi.raggiungimentoBudgetEuro || ""}
                      onChange={(e) => {
                        const n = Number(e.target.value) || 0
                        setBudgetIncentivi((p) => ({
                          ...p,
                          premioBudget100Euro: n,
                          raggiungimentoBudgetEuro: n,
                        }))
                      }}
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                  <label className="grid gap-1">
                    Ore extra (€ / ora a fine mese, Carmen 40h · Serena/Ombretta 30h)
                    <input
                      type="number"
                      min={0}
                      value={budgetIncentivi.oreExtraEuroOra || ""}
                      onChange={(e) =>
                        setBudgetIncentivi((p) => ({
                          ...p,
                          oreExtraEuroOra: Number(e.target.value) || 0,
                        }))
                      }
                      className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                    />
                  </label>
                </div>
                {(["spa", "reformer", "estivo"] as const).map((key) => (
                  <div key={key} className="border-t border-zinc-800/80 pt-3">
                    <p className="text-xs font-medium text-zinc-200">
                      {key === "spa"
                        ? "SPA (percorso SPA + Premium nuovi/rinnovi)"
                        : key === "reformer"
                          ? "Reformer (solo pacchetti Reformer)"
                          : "ESTIVO (piscina esterna / parco + Gold)"}{" "}
                      — n. abbonamenti venduti
                    </p>
                    <p className="text-[11px] text-zinc-500">
                      Stesso conteggio della pagina Attivi. Se «€ per ogni vendita» è 0, sotto soglia il premio è 0 €.
                      Alla soglia: bonus al raggiungimento + extra per ogni pezzo oltre.
                    </p>
                    <div className="mt-2 grid gap-2 text-xs text-zinc-300 sm:grid-cols-2">
                      <label className="grid gap-1">
                        € per ogni vendita
                        <input
                          type="number"
                          min={0}
                          placeholder="es. 20"
                          value={budgetIncentivi[key].premioOgni || ""}
                          onChange={(e) =>
                            setBudgetIncentivi((p) => ({
                              ...p,
                              [key]: { ...p[key], premioOgni: Number(e.target.value) || 0 },
                            }))
                          }
                          className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                        />
                      </label>
                      <label className="grid gap-1">
                        Soglia (n. pezzi)
                        <input
                          type="number"
                          min={0}
                          value={budgetIncentivi[key].soglia || ""}
                          onChange={(e) =>
                            setBudgetIncentivi((p) => ({
                              ...p,
                              [key]: { ...p[key], soglia: Number(e.target.value) || 0 },
                            }))
                          }
                          className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                        />
                      </label>
                      <label className="grid gap-1">
                        Bonus al raggiungimento (€)
                        <input
                          type="number"
                          min={0}
                          value={budgetIncentivi[key].premioSoglia || ""}
                          onChange={(e) =>
                            setBudgetIncentivi((p) => ({
                              ...p,
                              [key]: { ...p[key], premioSoglia: Number(e.target.value) || 0 },
                            }))
                          }
                          className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                        />
                      </label>
                      <label className="grid gap-1">
                        Extra € per pezzo oltre la soglia
                        <input
                          type="number"
                          min={0}
                          value={budgetIncentivi[key].extraOltre || ""}
                          onChange={(e) =>
                            setBudgetIncentivi((p) => ({
                              ...p,
                              [key]: { ...p[key], extraOltre: Number(e.target.value) || 0 },
                            }))
                          }
                          className="rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-100"
                        />
                      </label>
                    </div>
                  </div>
                ))}
              </div>
              {budgetData?.storico && (
                <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/50 p-2">
                  <h4 className="text-xs font-medium text-zinc-400">Storico salvato — {budgetAnno}</h4>
                  <div className="mt-2 overflow-x-auto">
                    <table className="w-full min-w-[28rem] text-left text-xs text-zinc-300">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-500">
                          <th className="py-1 pr-2">Mese</th>
                          {(budgetData.consulenti ?? []).map((l) => (
                            <th key={l} className="py-1 pr-2 text-right">{shortConsulente(l)}</th>
                          ))}
                          <th className="py-1 text-right">Totale</th>
                        </tr>
                      </thead>
                      <tbody>
                        {budgetData.storico.map((row) => (
                          <tr
                            key={row.mese}
                            className={`border-b border-zinc-800/60 ${row.mese === budgetMese ? "bg-amber-500/10" : ""}`}
                          >
                            <td className="py-1 pr-2">{mesiBudget[row.mese - 1]}</td>
                            {(budgetData.consulenti ?? []).map((l) => (
                              <td key={l} className="py-1 pr-2 text-right tabular-nums">
                                {row.perConsulente[l] != null
                                  ? `€${row.perConsulente[l].toLocaleString("it-IT")}`
                                  : "—"}
                              </td>
                            ))}
                            <td className="py-1 text-right font-medium tabular-nums text-zinc-100">
                              {row.salvato ? `€${row.totale.toLocaleString("it-IT")}` : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
            <div className="mt-4 flex gap-2">
              <button type="button" onClick={() => setBudgetModal(false)} className="rounded-md border border-zinc-600 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800">
                Annulla
              </button>
              <button type="button" onClick={() => setBudgetMutation.mutate()} disabled={setBudgetMutation.isPending} className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-400">
                {setBudgetMutation.isPending ? "Salvataggio..." : "Salva"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
