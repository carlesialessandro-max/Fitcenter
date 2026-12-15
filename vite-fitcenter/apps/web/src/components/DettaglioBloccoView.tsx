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

function BonusBadge({ sbloccato, gating }: { sbloccato: boolean; gating: boolean }) {
  if (!gating) {
    return (
      <span className="inline-flex rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-400">
        Bonus linee sempre attivi
      </span>
    )
  }
  if (sbloccato) {
    return (
      <span className="inline-flex rounded-full bg-emerald-950/80 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-emerald-300 ring-1 ring-emerald-800/70">
        Sbloccato
      </span>
    )
  }
  return (
    <span className="inline-flex rounded-full bg-amber-950/80 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-300 ring-1 ring-amber-800/70">
      Da sbloccare al raggiungimento budget
    </span>
  )
}

function LineaPremioCell({
  n,
  unit,
  maturato,
  bonus,
  sbloccato,
}: {
  n: number
  unit: string
  maturato: number
  bonus?: number
  sbloccato: boolean
}) {
  const bonusN = bonus ?? 0
  return (
    <td className={`px-3 py-2 text-right ${maturato ? "text-emerald-400" : ""}`}>
      <div>
        {n} {unit}
      </div>
      {maturato ? <div className="text-[11px] text-amber-400/90">{fmtEuroInt(maturato)}</div> : null}
      {bonusN > 0 ? (
        <div className={`text-[11px] ${sbloccato ? "text-emerald-400/80" : "text-amber-500/80"}`}>
          {sbloccato ? "+" : "bloccati "}
          {fmtEuroInt(bonusN)}
        </div>
      ) : null}
    </td>
  )
}

export function SchedaIncentiviConsulente({
  row,
  gating,
}: {
  row: BudgetIncentiviConsulente
  gating: boolean
}) {
  const sbloccato = row.bonusSbloccato !== false
  const garantito = row.maturatoGarantito ?? 0
  const bonus = row.bonusPotenziali ?? 0
  const pct =
    row.budget.budget > 0 ? Math.min(100, Math.round((row.budget.consuntivo / row.budget.budget) * 1000) / 10) : 0
  return (
    <div className="rounded-xl border border-violet-900/50 bg-violet-950/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-zinc-100">{row.consulente}</p>
          <p className="text-xs text-zinc-500">
            Budget {pct}% · {fmtEuroInt(row.budget.consuntivo)} su {fmtEuroInt(row.budget.budget)}
          </p>
        </div>
        <BonusBadge sbloccato={sbloccato} gating={gating} />
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <p className="text-[11px] uppercase tracking-wider text-zinc-500">Maturato garantito</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-amber-300">{fmtEuroInt(garantito)}</p>
          <p className="mt-1 text-[11px] text-zinc-500">
            Gettoni base SPA / Reformer / ESTIVO + ore extra
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <p className="text-[11px] uppercase tracking-wider text-zinc-500">
            {sbloccato ? "Bonus sbloccati" : "Bonus potenziali / bloccati"}
          </p>
          <p className={`mt-1 text-2xl font-semibold tabular-nums ${sbloccato ? "text-emerald-300" : "text-amber-200"}`}>
            {fmtEuroInt(bonus)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">
            Referral + soglie/extra SPA·Reformer·ESTIVO + premio budget
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <p className="text-[11px] uppercase tracking-wider text-zinc-500">
            {sbloccato ? "Totale premi" : "Totale se raggiungi il budget"}
          </p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-zinc-100">
            {fmtEuroInt(sbloccato ? row.premiTotale : garantito + bonus)}
          </p>
          {!sbloccato ? (
            <p className="mt-1 text-[11px] text-zinc-500">Oggi pagati {fmtEuroInt(row.premiTotale)}</p>
          ) : null}
        </div>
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
  const gating = data.targets.bonusSoloSeBudget !== false
  return (
    <div className="mt-3">
      {titolo ? <p className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-500">{titolo}</p> : null}
      <div className="overflow-x-auto rounded-lg border border-zinc-700">
        <table className="w-full min-w-[52rem] text-sm">
          <thead>
            <tr className="bg-violet-950/70 text-zinc-100">
              <th className="px-3 py-2.5 text-left font-medium">Consulente</th>
              <th className="px-3 py-2.5 text-right font-medium">Referral</th>
              <th className="px-3 py-2.5 text-right font-medium">Budget 100%</th>
              <th className="px-3 py-2.5 text-right font-medium">Ore extra</th>
              <th className="px-3 py-2.5 text-right font-medium">SPA</th>
              <th className="px-3 py-2.5 text-right font-medium">Reformer</th>
              <th className="px-3 py-2.5 text-right font-medium">ESTIVO</th>
              <th className="px-3 py-2.5 text-right font-medium">Garantito</th>
              <th className="px-3 py-2.5 text-right font-medium">Bonus</th>
              <th className="px-3 py-2.5 text-right font-medium">Premi</th>
            </tr>
          </thead>
          <tbody className="text-zinc-300">
            {data.perConsulente.map((r) => {
              const sbloccato = r.bonusSbloccato !== false
              return (
                <tr key={r.consulente} className="border-t border-zinc-700/50 hover:bg-zinc-800/30">
                  <td className="px-3 py-2 font-medium text-zinc-200">
                    <div>{r.consulente}</div>
                    <div className="mt-1">
                      <BonusBadge sbloccato={sbloccato} gating={gating} />
                    </div>
                  </td>
                  <td className={`px-3 py-2 text-right ${r.referral.raggiunto ? "text-emerald-400" : ""}`}>
                    <div>
                      {r.referral.n} / {r.referral.soglia || "—"}
                      {r.referral.raggiunto ? " ✓" : ""}
                    </div>
                    {r.referral.premioMaturato ? (
                      <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.referral.premioMaturato)}</div>
                    ) : r.referral.premioPieno ? (
                      <div className="text-[11px] text-amber-500/80">bloccati {fmtEuroInt(r.referral.premioPieno)}</div>
                    ) : null}
                  </td>
                  <td className={`px-3 py-2 text-right ${r.budget.raggiunto ? "text-emerald-400" : ""}`}>
                    {r.budget.raggiunto ? "sì ✓" : "no"}
                    {r.budget.premioMaturato ? (
                      <div className="text-[11px] text-amber-400/90">{fmtEuroInt(r.budget.premioMaturato)}</div>
                    ) : gating && data.targets.raggiungimentoBudgetEuro ? (
                      <div className="text-[11px] text-amber-500/80">
                        bloccati {fmtEuroInt(data.targets.raggiungimentoBudgetEuro)}
                      </div>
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
                  <LineaPremioCell
                    n={r.spa.n}
                    unit="pz"
                    maturato={r.spa.premioMaturato}
                    bonus={sbloccato ? undefined : r.spa.premioBonus}
                    sbloccato={sbloccato}
                  />
                  <LineaPremioCell
                    n={r.reformer.n}
                    unit="pz"
                    maturato={r.reformer.premioMaturato}
                    bonus={sbloccato ? undefined : r.reformer.premioBonus}
                    sbloccato={sbloccato}
                  />
                  <LineaPremioCell
                    n={r.estivo.n}
                    unit="pz"
                    maturato={r.estivo.premioMaturato}
                    bonus={sbloccato ? undefined : r.estivo.premioBonus}
                    sbloccato={sbloccato}
                  />
                  <td className="px-3 py-2 text-right tabular-nums text-amber-300">
                    {fmtEuroInt(r.maturatoGarantito ?? 0)}
                  </td>
                  <td className={`px-3 py-2 text-right tabular-nums ${sbloccato ? "text-emerald-300" : "text-amber-200"}`}>
                    {fmtEuroInt(r.bonusPotenziali ?? 0)}
                  </td>
                  <td className="px-3 py-2 text-right font-medium text-amber-400">
                    {r.premiTotale ? fmtEuroInt(r.premiTotale) : "—"}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-[11px] text-zinc-500">
        Maturato garantito = gettoni base SPA/Reformer/ESTIVO + ore extra. Bonus = scaglioni referral, soglie/extra e
        premio budget: {gating ? "si sbloccano al 100% del budget della consulente." : "le linee pagano subito; il premio budget resta al 100%."}{" "}
        Ore extra: 10 €/ora solo oltre 40h (Carmen) o 30h (Serena e Ombretta).
      </p>
    </div>
  )
}
