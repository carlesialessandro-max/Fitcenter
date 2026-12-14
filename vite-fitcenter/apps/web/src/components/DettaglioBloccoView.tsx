import type { DettaglioBlocco, DettaglioConsulente } from "@/types/gestionale"
import type { BudgetIncentiviProgressResponse } from "@/api/data"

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
        <p className="font-medium text-zinc-200">{fmtEuroBudget(b.budget)}</p>
      </div>
      <div>
        <p className="text-xs text-zinc-500">Budget progressivo</p>
        <p className="font-medium text-zinc-200">{fmtEuroBudget(b.budgetProgressivo)}</p>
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
              <td className="px-4 py-2 text-right">{fmtEuroBudget(r.budget)}</td>
              <td className="px-4 py-2 text-right">{fmtEuroBudget(r.budgetProgressivo)}</td>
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

function fmtIncentivoCount(n: number, soglia: number, raggiunto: boolean): string {
  if (!soglia) return "—"
  return `${n} / ${soglia}${raggiunto ? " ✓" : ""}`
}

function fmtIncentivoEuro(euro: number, soglia: number, raggiunto: boolean): string {
  if (!soglia) return "—"
  return `€${Math.round(euro).toLocaleString("it-IT")} / €${Math.round(soglia).toLocaleString("it-IT")}${raggiunto ? " ✓" : ""}`
}

export function TabellaIncentivi({
  data,
  titolo,
}: {
  data: BudgetIncentiviProgressResponse
  titolo?: string
}) {
  const hasAny =
    data.targets.referral.soglia > 0 || data.targets.spa.soglia > 0 || data.targets.reformer.soglia > 0
  if (!hasAny && data.perConsulente.every((r) => r.premiTotale === 0 && !r.referral.n && !r.spa.n && !r.reformer.n)) {
    return (
      <p className="mt-2 text-xs text-zinc-500">
        Nessun incentivo impostato per questo mese.
      </p>
    )
  }
  return (
    <div className="mt-3">
      {titolo ? <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">{titolo}</p> : null}
      <div className="overflow-x-auto rounded-lg border border-zinc-700">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-violet-950/70 text-zinc-100">
              <th className="px-4 py-2.5 text-left font-medium">Consulente</th>
              <th className="px-4 py-2.5 text-right font-medium">Referral</th>
              <th className="px-4 py-2.5 text-right font-medium">Vendita SPA</th>
              <th className="px-4 py-2.5 text-right font-medium">Vendita Reformer</th>
              <th className="px-4 py-2.5 text-right font-medium">Premi</th>
            </tr>
          </thead>
          <tbody className="text-zinc-300">
            {data.perConsulente.map((r) => (
              <tr key={r.consulente} className="border-t border-zinc-700/50 hover:bg-zinc-800/30">
                <td className="px-4 py-2 font-medium text-zinc-200">{r.consulente}</td>
                <td className={`px-4 py-2 text-right ${r.referral.raggiunto ? "text-emerald-400" : ""}`}>
                  {fmtIncentivoCount(r.referral.n ?? r.referral.valore, r.referral.soglia, r.referral.raggiunto)}
                </td>
                <td className={`px-4 py-2 text-right ${r.spa.raggiunto ? "text-emerald-400" : ""}`}>
                  {fmtIncentivoEuro(r.spa.euro ?? r.spa.valore, r.spa.soglia, r.spa.raggiunto)}
                  {(r.spa.n ?? 0) > 0 ? <span className="ml-1 text-[11px] text-zinc-500">({r.spa.n})</span> : null}
                </td>
                <td className={`px-4 py-2 text-right ${r.reformer.raggiunto ? "text-emerald-400" : ""}`}>
                  {fmtIncentivoEuro(r.reformer.euro ?? r.reformer.valore, r.reformer.soglia, r.reformer.raggiunto)}
                  {(r.reformer.n ?? 0) > 0 ? (
                    <span className="ml-1 text-[11px] text-zinc-500">({r.reformer.n})</span>
                  ) : null}
                </td>
                <td className="px-4 py-2 text-right font-medium text-amber-400">
                  {r.premiTotale ? `€${r.premiTotale.toLocaleString("it-IT")}` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-[11px] text-zinc-500">
        Referral: numero nel mese. SPA e Reformer: vendita in euro (il numero tra parentesi è quante vendite). Il premio
        scatta al raggiungimento della soglia impostata in budget.
      </p>
    </div>
  )
}
