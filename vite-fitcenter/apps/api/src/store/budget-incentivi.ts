import { readJson, writeJson } from "./persist.js"

/** Soglia da raggiungere nel mese e premio in euro se raggiunta. */
export type IncentivoTarget = { soglia: number; premio: number }

export type IncentiviMese = {
  referral: IncentivoTarget
  spa: IncentivoTarget
  reformer: IncentivoTarget
}

const EMPTY: IncentiviMese = {
  referral: { soglia: 0, premio: 0 },
  spa: { soglia: 0, premio: 0 },
  reformer: { soglia: 0, premio: 0 },
}

const store = new Map<string, IncentiviMese>()
const PERSIST_FILE = "budget-incentivi.json"

function key(anno: number, mese: number) {
  return `${anno}-${mese}`
}

function normTarget(raw: unknown): IncentivoTarget {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const soglia = Number(o.soglia)
  const premio = Number(o.premio)
  return {
    soglia: Number.isFinite(soglia) && soglia > 0 ? Math.round(soglia) : 0,
    premio: Number.isFinite(premio) && premio > 0 ? Math.round(premio) : 0,
  }
}

function normMese(raw: unknown): IncentiviMese {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    referral: normTarget(o.referral),
    spa: normTarget(o.spa),
    reformer: normTarget(o.reformer),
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
  return store.get(key(anno, mese)) ?? { ...EMPTY, referral: { ...EMPTY.referral }, spa: { ...EMPTY.spa }, reformer: { ...EMPTY.reformer } }
}

export function set(anno: number, mese: number, next: Partial<IncentiviMese>): IncentiviMese {
  const cur = get(anno, mese)
  const merged: IncentiviMese = {
    referral: next.referral ? normTarget(next.referral) : cur.referral,
    spa: next.spa ? normTarget(next.spa) : cur.spa,
    reformer: next.reformer ? normTarget(next.reformer) : cur.reformer,
  }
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
  return {
    referral: { soglia: 0, premio: 0 },
    spa: { soglia: 0, premio: 0 },
    reformer: { soglia: 0, premio: 0 },
  }
}
