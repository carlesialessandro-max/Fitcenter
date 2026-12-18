import { readJson, writeJson } from "./persist.js"

/** Referral: 10 → 100 €; da 10 a 15 → +5 € ciascuno; oltre 15 → +10 € ciascuno. */
export type ReferralRegola = {
  soglia: number
  premio: number
  extraFinoA: number
  extra1Euro: number
  extra2Euro: number
}

/** SPA (percorso SPA + Premium) / Reformer (solo pacchetti Reformer) / ESTIVO (piscina esterna + Gold): conteggio, premio per vendita. */
export type VenditaCountRegola = {
  /** Euro per ogni abbonamento venduto (anche il primo). */
  premioOgni: number
  /** Se > 0, bonus una tantum al raggiungimento. */
  soglia: number
  premioSoglia: number
  /** Euro extra per ciascuno oltre la soglia. */
  extraOltre: number
}

export type IncentiviMese = {
  referral: ReferralRegola
  spa: VenditaCountRegola
  reformer: VenditaCountRegola
  estivo: VenditaCountRegola
  /** Premio al 90% del budget. */
  premioBudget90Euro: number
  /** Premio al 100% del budget. Alias storico: raggiungimentoBudgetEuro. */
  premioBudget100Euro: number
  raggiungimentoBudgetEuro: number
  oreExtraEuroOra: number
}

export const DEFAULT_INCENTIVI: IncentiviMese = {
  referral: { soglia: 10, premio: 100, extraFinoA: 15, extra1Euro: 5, extra2Euro: 10 },
  spa: { premioOgni: 0, soglia: 0, premioSoglia: 0, extraOltre: 0 },
  reformer: { premioOgni: 0, soglia: 0, premioSoglia: 0, extraOltre: 0 },
  estivo: { premioOgni: 0, soglia: 0, premioSoglia: 0, extraOltre: 0 },
  premioBudget90Euro: 50,
  premioBudget100Euro: 100,
  raggiungimentoBudgetEuro: 100,
  oreExtraEuroOra: 10,
}

/** Orario settimanale da contratto: extra = ore del mese oltre (queste × feriali/5), a 10 €/ora a mese chiuso. */
export const ORE_SETTIMANALI: Record<string, number> = {
  "Carmen Severino": 40,
  "Serena Del Prete": 30,
  "Ombretta Zenoni": 30,
}

export function oreSettimanaliDi(consulenteNome: string): number {
  const want = String(consulenteNome ?? "").trim().toLowerCase()
  for (const [label, ore] of Object.entries(ORE_SETTIMANALI)) {
    if (label.toLowerCase() === want) return ore
  }
  for (const [label, ore] of Object.entries(ORE_SETTIMANALI)) {
    const first = label.split(" ")[0]?.toLowerCase() ?? ""
    if (first && (want === first || want.startsWith(`${first} `))) return ore
  }
  return 30
}

const store = new Map<string, IncentiviMese>()
const PERSIST_FILE = "budget-incentivi.json"

function key(anno: number, mese: number) {
  return `${anno}-${mese}`
}

function posInt(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

function posNum(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : fallback
}

function cloneDefaults(): IncentiviMese {
  const d = DEFAULT_INCENTIVI
  return {
    referral: { ...d.referral },
    spa: { ...d.spa },
    reformer: { ...d.reformer },
    estivo: { ...d.estivo },
    premioBudget90Euro: d.premioBudget90Euro,
    premioBudget100Euro: d.premioBudget100Euro,
    raggiungimentoBudgetEuro: d.premioBudget100Euro,
    oreExtraEuroOra: d.oreExtraEuroOra,
  }
}

function normReferral(raw: unknown): ReferralRegola {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const d = DEFAULT_INCENTIVI.referral
  const soglia = posInt(o.soglia, d.soglia)
  const extraFinoA = Math.max(soglia, posInt(o.extraFinoA, d.extraFinoA))
  return {
    soglia,
    premio: posInt(o.premio, d.premio),
    extraFinoA,
    extra1Euro: posNum(o.extra1Euro, d.extra1Euro),
    extra2Euro: posNum(o.extra2Euro, d.extra2Euro),
  }
}

function normVendita(raw: unknown): VenditaCountRegola {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    premioOgni: posNum(o.premioOgni, 0),
    soglia: posInt(o.soglia, 0),
    premioSoglia: posInt(o.premioSoglia ?? o.premio, 0),
    extraOltre: posNum(o.extraOltre, 0),
  }
}

function normMese(raw: unknown): IncentiviMese {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const premioBudget100Euro = posInt(
    o.premioBudget100Euro ?? o.raggiungimentoBudgetEuro,
    DEFAULT_INCENTIVI.premioBudget100Euro
  )
  const premioBudget90Euro = posInt(o.premioBudget90Euro, Math.round(premioBudget100Euro / 2) || DEFAULT_INCENTIVI.premioBudget90Euro)
  return {
    referral: normReferral(o.referral),
    spa: normVendita(o.spa),
    reformer: normVendita(o.reformer),
    estivo: normVendita(o.estivo),
    premioBudget90Euro,
    premioBudget100Euro,
    raggiungimentoBudgetEuro: premioBudget100Euro,
    oreExtraEuroOra: posNum(o.oreExtraEuroOra, DEFAULT_INCENTIVI.oreExtraEuroOra),
  }
}

function loadPersisted() {
  const data = readJson<Record<string, unknown>>(PERSIST_FILE, {})
  for (const [k, v] of Object.entries(data)) {
    if (!/^\d+-\d+$/.test(k)) continue
    store.set(k, normMese(v))
  }
}

function persist() {
  const obj: Record<string, IncentiviMese> = {}
  store.forEach((v, k) => {
    obj[k] = v
  })
  writeJson(PERSIST_FILE, obj)
}

loadPersisted()

export function get(anno: number, mese: number): IncentiviMese {
  return store.get(key(anno, mese)) ?? cloneDefaults()
}

export function set(anno: number, mese: number, next: Partial<IncentiviMese>): IncentiviMese {
  const cur = get(anno, mese)
  const merged = normMese({
    ...cur,
    ...next,
    referral: next.referral ?? cur.referral,
    spa: next.spa ?? cur.spa,
    reformer: next.reformer ?? cur.reformer,
    estivo: next.estivo ?? cur.estivo,
  })
  store.set(key(anno, mese), merged)
  persist()
  return merged
}

export function getStoricoAnno(anno: number): { anno: number; mese: number; incentivi: IncentiviMese }[] {
  const out: { anno: number; mese: number; incentivi: IncentiviMese }[] = []
  for (let mese = 1; mese <= 12; mese++) {
    out.push({ anno, mese, incentivi: get(anno, mese) })
  }
  return out
}

export function empty(): IncentiviMese {
  return cloneDefaults()
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

export type ReferralEval = {
  n: number
  soglia: number
  raggiunto: boolean
  extra1N: number
  extra2N: number
  premioBase: number
  premioBonus: number
  premioPieno: number
  premioMaturato: number
}

export function evalReferral(n: number, r: ReferralRegola): ReferralEval {
  const count = Math.max(0, Math.round(n))
  if (r.soglia <= 0 || count < r.soglia) {
    return {
      n: count,
      soglia: r.soglia,
      raggiunto: false,
      extra1N: 0,
      extra2N: 0,
      premioBase: 0,
      premioBonus: 0,
      premioPieno: 0,
      premioMaturato: 0,
    }
  }
  const extra1N = Math.max(0, Math.min(count, r.extraFinoA) - r.soglia)
  const extra2N = Math.max(0, count - r.extraFinoA)
  const premioPieno = round2(r.premio + extra1N * r.extra1Euro + extra2N * r.extra2Euro)
  return {
    n: count,
    soglia: r.soglia,
    raggiunto: true,
    extra1N,
    extra2N,
    premioBase: 0,
    premioBonus: premioPieno,
    premioPieno,
    premioMaturato: premioPieno,
  }
}

export type VenditaCountEval = {
  n: number
  soglia: number
  raggiunto: boolean
  premioBase: number
  premioBonus: number
  premioPieno: number
  premioMaturato: number
}

export function evalVenditaCount(n: number, v: VenditaCountRegola): VenditaCountEval {
  const count = Math.max(0, Math.round(n))
  const premioBase = round2(count * v.premioOgni)
  const hit = v.soglia > 0 && count >= v.soglia
  const extraN = hit ? count - v.soglia : 0
  const premioBonus = hit ? round2(v.premioSoglia + extraN * v.extraOltre) : 0
  const premioPieno = round2(premioBase + premioBonus)
  return {
    n: count,
    soglia: v.soglia,
    raggiunto: hit || (v.soglia <= 0 && v.premioOgni > 0 && count > 0),
    premioBase,
    premioBonus,
    premioPieno,
    premioMaturato: premioPieno,
  }
}

export function evalRaggiungimentoBudget(
  consuntivo: number,
  budget: number,
  premio90: number,
  premio100: number = premio90,
) {
  const c = round2(consuntivo)
  const b = round2(budget)
  const pct = b > 0 ? c / b : 0
  const pieno = b > 0 && c + 0.005 >= b
  const meta = b > 0 && c + 0.005 >= b * 0.9
  let premioMaturato = 0
  if (pieno) premioMaturato = premio100
  else if (meta) premioMaturato = premio90
  return {
    consuntivo: c,
    budget: b,
    percentuale: round2(pct * 100),
    raggiunto: pieno,
    soglia90: meta,
    premioMaturato,
  }
}

export function evalOreExtra(args: {
  oreExtra: number
  oreLavorate: number
  oreContratto: number
  oreSettimanali: number
  euroOra: number
  meseChiuso?: boolean
}) {
  const extra = Math.max(0, Math.round(args.oreExtra * 100) / 100)
  const meseChiuso = args.meseChiuso !== false
  return {
    oreExtra: extra,
    oreLavorate: Math.round(args.oreLavorate * 100) / 100,
    oreContratto: Math.round(args.oreContratto * 100) / 100,
    oreSettimanali: args.oreSettimanali,
    euroOra: args.euroOra,
    meseChiuso,
    premioMaturato: meseChiuso ? Math.round(extra * args.euroOra * 100) / 100 : 0,
  }
}
