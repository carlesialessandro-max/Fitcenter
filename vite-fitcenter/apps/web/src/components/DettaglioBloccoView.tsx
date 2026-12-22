import type { DettaglioBlocco, DettaglioConsulente } from "@/types/gestionale"
import type { BudgetIncentiviConsulente, BudgetIncentiviProgressResponse } from "@/api/data"

export function fmtEuro(n: number) {
  return `${n.toLocaleString("it-IT", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`
}
/** Budget: senza decimali. */
export function fmtEuroBudget(n: number) {
  return `${Math.round(n).toLocaleString("it-IT")} €`
}
export function fmtPct(n: number) {
  return `${n.toLocaleString("it-IT", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`
}

export function TrendCell({ trend }: { trend: number }) {
  // Evita casi limite come "-0,00%" dovuti a floating point.
  const t = Number.isFinite(trend) ? trend : 0
  const isZero = Math.abs(t) < 0.005
  const isPos = t >= 0
  return (
    <span className={`inline-flex items-center gap-1 font-medium ${isZero ? "text-zinc-400" : isPos ? "text-emerald-400" : "text-red-400"}`}>
      {!isZero && (isPos ? "↑" : "↓")}
      {fmtPct(isZero ? 0 : t)}
    </span>
  )
}

export function KpiRow({ b }: { b: DettaglioBlocco }) {
  return (
    <div className="mb-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4 md:grid-cols-7">
      <div>
        <p className="text-xs text-zinc-500">Budget</p>
        <p className="font-medium text-zinc-200">{b.budget > 0.005 ? fmtEuroBudget(b.budget) : "—"}</p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Budget progressivo</p>
        <p className="font-medium text-zinc-200">{b.budgetProgressivo > 0.005 ? fmtEuroBudget(b.budgetProgressivo) : "—"}</p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Consuntivo</p>
        <p className="font-medium text-amber-400">{fmtEuro(b.consuntivo)}</p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Scostamento</p>
        <p className={`font-medium ${b.scostamento >= 0 ? "text-emerald-400" : "text-red-400"}`}>
          {b.scostamento >= 0 ? "+" : ""}{fmtEuro(b.scostamento)}
        </p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Assenze</p>
        <p className="font-medium text-zinc-300">{fmtPct(b.assenze)}</p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Improduttivi</p>
        <p className="font-medium text-zinc-300">{fmtPct(b.improduttivi)}</p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Trend</p>
        <TrendCell trend={b.trend} />
      </div>
    </div>
  )
}

export function TabellaConsulenti({ rows }: { rows: DettaglioConsulente[] }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-700">
      <table className="w-full text-sm">
        <thead>
          <tr className="bg-sky-900/80 text-zinc-100">
            <th className="px-4 py-2.5 text-left font-medium">Consulente</th>
            <th className="px-4 py-2.5 text-right font-medium">Budget</th>
            <th className="px-4 py-2.5 text-right font-medium">Budget progressivo</th>
            <th className="px-4 py-2.5 text-right font-medium">Consuntivo</th>
            <th className="px-4 py-2.5 text-right font-medium">Scostamento</th>
            <th className="px-4 py-2.5 text-right font-medium">Assenze</th>
            <th className="px-4 py-2.5 text-right font-medium">Improduttivi</th>
            <th className="px-4 py-2.5 text-right font-medium">Trend</th>
          </tr>
        </thead>
        <tbody className="text-zinc-300">
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-zinc-700/50 hover:bg-zinc-800/30">
              <td className="px-4 py-2 font-medium text-zinc-200">{r.consulente}</td>
              <td className="px-4 py-2 text-right">{r.budget > 0.005 ? fmtEuroBudget(r.budget) : "—"}</td>
              <td className="px-4 py-2 text-right">{r.budgetProgressivo > 0.005 ? fmtEuroBudget(r.budgetProgressivo) : "—"}</td>
              <td className="px-4 py-2 text-right text-amber-400">{fmtEuro(r.consuntivo)}</td>
              <td className={`px-4 py-2 text-right ${r.scostamento >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                {r.scostamento >= 0 ? "+" : ""}{fmtEuro(r.scostamento)}
              </td>
              <td className="px-4 py-2 text-right">{fmtPct(r.assenze)}</td>
              <td className="px-4 py-2 text-right">{fmtPct(r.improduttivi)}</td>
              <td className="px-4 py-2 text-right">
                <TrendCell trend={r.trend} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function fmtEuroInt(n: number): string {
  return `€${Math.round(n).toLocaleString("it-IT")}`
}

function LineaPezziCell({
  n,
  soglia,
  maturato,
}: {
  n: number
  soglia: number
  maturato: number
}) {
  const hit = soglia > 0 && n >= soglia
  return (
    <td className={`px-3 py-2 text-right ${hit || maturato > 0 ? "text-emerald-400" : ""}`}>
      <div className="tabular-nums">
        {n} / {soglia || "—"} pz
        {hit ? " ✓" : ""}
      </div>
      <div className={`text-[11px] tabular-nums ${maturato > 0 ? "text-amber-400/90" : "text-zinc-500"}`}>
        {fmtEuroInt(maturato)}
      </div>
    </td>
  )
}

export function SchedaIncentiviConsulente({ row }: { row: BudgetIncentiviConsulente }) {
  const pct =
    row.budget.percentuale ??
    (row.budget.budget > 0 ? Math.round((row.budget.consuntivo / row.budget.budget) * 1000) / 10 : 0)
  const budgetLabel = row.budget.raggiunto ? "100%" : row.budget.soglia90 ? "90%" : `${pct}%`
  return (
    <div className="rounded-xl border border-violet-900/50 bg-violet-950/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-zinc-100">{row.consulente}</p>
          <p className="text-xs text-zinc-500">
            Budget {pct}% · {fmtEuroInt(row.budget.consuntivo)} su {fmtEuroInt(row.budget.budget)}
          </p>
        </div>
        <span
          className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
            row.budget.raggiunto
              ? "bg-emerald-950/80 text-emerald-300 ring-1 ring-emerald-800/70"
              : row.budget.soglia90
                ? "bg-amber-950/80 text-amber-300 ring-1 ring-amber-800/70"
                : "bg-zinc-800 text-zinc-400"
          }`}
        >
          Budget {budgetLabel}
          {row.budget.premioMaturato ? ` · ${fmtEuroInt(row.budget.premioMaturato)}` : ""}
        </span>
      </div>
      <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
        <p className="text-[11px] uppercase tracking-wider text-zinc-500">Totale maturato</p>
        <p className="mt-1 text-2xl font-semibold tabular-nums text-amber-300">{fmtEuroInt(row.premiTotale)}</p>
        <p className="mt-1 text-[11px] text-zinc-500">
          Ore extra + premio budget + referral + SPA + Reformer + ESTIVO (ogni soglia indipendente)
        </p>
      </div>
    </div>
  )
}

export function TabellaIncentivi({
  data,
  titolo,
}: {
  data: BudgetIncentiviProgressResponse
  titolo?: string
}) {
  return (
    <div className="mt-3">
      {titolo ? <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">{titolo}</p> : null}
      <div className="overflow-x-auto rounded-lg border border-zinc-700">
        <table className="w-full min-w-[44rem] text-sm">
          <thead>
            <tr className="bg-violet-950/70 text-zinc-100">
              <th className="px-3 py-2.5 text-left font-medium">Consulente</th>
              <th className="px-3 py-2.5 text-right font-medium">Referral</th>
              <th className="px-3 py-2.5 text-right font-medium">Budget</th>
              <th className="px-3 py-2.5 text-right font-medium">Ore extra</th>
              <th className="px-3 py-2.5 text-right font-medium">SPA</th>
              <th className="px-3 py-2.5 text-right font-medium">Reformer</th>
              <th className="px-3 py-2.5 text-right font-medium">ESTIVO</th>
              <th className="px-3 py-2.5 text-right font-medium">Premi</th>
            </tr>
          </thead>
          <tbody className="text-zinc-300">
            {data.perConsulente.map((r) => {
              const pct =
                r.budget.percentuale ??
                (r.budget.budget > 0 ? Math.round((r.budget.consuntivo / r.budget.budget) * 1000) / 10 : 0)
              return (
                <tr key={r.consulente} className="border-t border-zinc-700/50 hover:bg-zinc-800/30">
                  <td className="px-3 py-2 font-medium text-zinc-200">{r.consulente}</td>
                  <td className={`px-3 py-2 text-right ${r.referral.raggiunto ? "text-emerald-400" : ""}`}>
                    <div>
                      {r.referral.n} / {r.referral.soglia || "—"}
                      {r.referral.raggiunto ? " ✓" : ""}
                    </div>
                    <div className={`text-[11px] tabular-nums ${r.referral.premioMaturato ? "text-amber-400/90" : "text-zinc-500"}`}>
                      {fmtEuroInt(r.referral.premioMaturato)}
                    </div>
                  </td>
                  <td className={`px-3 py-2 text-right ${r.budget.raggiunto ? "text-emerald-400" : r.budget.soglia90 ? "text-amber-300" : ""}`}>
                    <div>
                      {pct}%
                      {r.budget.raggiunto ? " ✓" : r.budget.soglia90 ? " · 90%" : ""}
                    </div>
                    <div className={`text-[11px] tabular-nums ${r.budget.premioMaturato ? "text-amber-400/90" : "text-zinc-500"}`}>
                      {fmtEuroInt(r.budget.premioMaturato)}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {r.oreExtra.oreExtra ? `${r.oreExtra.oreExtra.toLocaleString("it-IT")} h` : "—"}
                    {r.oreExtra.oreSettimanali ? (
                      <div className="text-[11px] text-zinc-500">{r.oreExtra.oreSettimanali} h/sett.</div>
                    ) : null}
                    <div className={`text-[11px] tabular-nums ${r.oreExtra.premioMaturato ? "text-amber-400/90" : "text-zinc-500"}`}>
                      {r.oreExtra.meseChiuso === false ? "a fine mese" : fmtEuroInt(r.oreExtra.premioMaturato)}
                    </div>
                  </td>
                  <LineaPezziCell n={r.spa.n} soglia={r.spa.soglia} maturato={r.spa.premioMaturato} />
                  <LineaPezziCell n={r.reformer.n} soglia={r.reformer.soglia} maturato={r.reformer.premioMaturato} />
                  <LineaPezziCell n={r.estivo.n} soglia={r.estivo.soglia} maturato={r.estivo.premioMaturato} />
                  <td className="px-3 py-2 text-right font-medium tabular-nums text-amber-400">
                    {fmtEuroInt(r.premiTotale)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-[11px] text-zinc-500">
        Ogni obiettivo è indipendente. Budget: 50 € al 90%, 100 € al 100% (sotto 90% = 0). SPA / Reformer / ESTIVO: pezzi
        / soglia; sotto soglia 0 € se non c’è gettone per vendita.         Referral a scaglioni. Ore extra: totale del mese meno orario 40h (Carmen) o 30h (Serena e Ombretta);
        10 €/ora solo a mese chiuso.
      </p>
    </div>
  )
}
