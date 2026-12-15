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

function fmtEuroInt(n: number): string {
  return `€${Math.round(n).toLocaleString("it-IT")}`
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
              <th className="px-3 py-2.5 text-right font-medium">Budget 100%</th>
              <th className="px-3 py-2.5 text-right font-medium">Ore extra</th>
              <th className="px-3 py-2.5 text-right font-medium">SPA</th>
              <th className="px-3 py-2.5 text-right font-medium">Reformer</th>
              <th className="px-3 py-2.5 text-right font-medium">ESTIVO</th>
              <th className="px-3 py-2.5 text-right font-medium">Premi</th>
            </tr>
          </thead>
          <tbody className="text-zinc-300">
            {data.perConsulente.map((r) => (
              <tr key={r.consulente} className="border-t border-zinc-700/50 hover:bg-zinc-800/30">
                <td className="px-3 py-2 font-medium text-zinc-200">{r.consulente}</td>
                <td className={`px-3 py-2 text-right ${r.referral.raggiunto ? "text-emerald-400" : ""}`}>
                  <div>
                    {r.referral.n} / {r.referral.soglia || "—"}
                    {r.referral.raggiunto ? " ✓" : ""}
                  </div>
                  {r.referral.premioMaturato ? (
                    <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.referral.premioMaturato)}</div>
                  ) : null}
                </td>
                <td className={`px-3 py-2 text-right ${r.budget.raggiunto ? "text-emerald-400" : ""}`}>
                  {r.budget.raggiunto ? "sì ✓" : "no"}
                  {r.budget.premioMaturato ? (
                    <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.budget.premioMaturato)}</div>
                  ) : null}
                </td>
                <td className="px-3 py-2 text-right">
                  {r.oreExtra.oreExtra ? `${r.oreExtra.oreExtra.toLocaleString("it-IT")} h` : "—"}
                  {r.oreExtra.oreSettimanali ? (
                    <div className="text-[11px] text-zinc-500">{r.oreExtra.oreSettimanali} h/sett.</div>
                  ) : null}
                  {r.oreExtra.premioMaturato ? (
                    <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.oreExtra.premioMaturato)}</div>
                  ) : null}
                </td>
                <td className={`px-3 py-2 text-right ${r.spa.premioMaturato ? "text-emerald-400" : ""}`}>
                  {r.spa.n} pz
                  {r.spa.premioMaturato ? (
                    <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.spa.premioMaturato)}</div>
                  ) : null}
                </td>
                <td className={`px-3 py-2 text-right ${r.reformer.premioMaturato ? "text-emerald-400" : ""}`}>
                  {r.reformer.n} pz
                  {r.reformer.premioMaturato ? (
                    <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.reformer.premioMaturato)}</div>
                  ) : null}
                </td>
                <td className={`px-3 py-2 text-right ${r.estivo.premioMaturato ? "text-emerald-400" : ""}`}>
                  {r.estivo.n} pz
                  {r.estivo.premioMaturato ? (
                    <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.estivo.premioMaturato)}</div>
                  ) : null}
                </td>
                <td className="px-3 py-2 text-right font-medium text-amber-400">
                  {r.premiTotale ? fmtEuroInt(r.premiTotale) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-[11px] text-zinc-500">
        Referral: 10 → 100 €, poi +5 € ciascuno fino a 15, +10 € oltre. Budget: 100 € se raggiungono il 100%. Ore extra:
        10 €/ora solo se in una settimana superano 40h (Carmen) o 30h (Serena e Ombretta). SPA = percorso SPA + Premium
        nuovi/rinnovi; Reformer = solo pacchetti Reformer; ESTIVO = piscina esterna/parco + Gold. Stesso criterio della pagina
        Attivi. Premio per pezzo venduto.
      </p>
    </div>
  )
}
