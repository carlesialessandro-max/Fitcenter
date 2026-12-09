import fs from "fs"
import path from "path"
import { randomUUID } from "crypto"
import { getDataDir, readJson, writeJson } from "./persist.js"
import { normalizzaNominativo, stessoNominativo, trovaPerNominativo } from "../lib/nominativo-match.js"
import {
  FORNITORI_QUOTE_SEED,
  isQuoteDumpDefault,
  normFornitoreKey,
  quotesMatch,
  resolveQuoteFornitore,
  seedFornitore,
  type AmmStagionaleFornitore,
} from "../services/amministrazione-fornitori-quote.js"

export type AmmRepartoTipo = "operativo" | "struttura"
export type AmmLivello = "macro" | "sotto"
export type AmmTipoCosto = "fisso" | "variabile"
export type AmmOrigine = "manuale" | "ocr" | "excel" | "fattureincloud"
export type AmmBustaOrigine = "manuale" | "mastrino" | "pdf"
export type AmmCollabTipo = "sportivo" | "gestionale"
export type AmmCollabOrigine = "riepilogo" | "manuale" | "excel"

export type AmmCollabAudit = {
  id: string
  at: string
  user: string
  nominativo: string
  mese: string
  da: number | null
  a: number | null
  azione: "importo" | "aggiunto" | "eliminato"
}

export type AmmCollabRimanenza = {
  nominativo: string
  anno: number
  importo: number
  updatedAt: string
  modificatoDa?: string
}

/** Compensi dichiarati dall'istruttore per altre società (soglia 5.000 €). Non sono costi FitCenter. */
export type AmmCollabAltraAzienda = {
  id: string
  nominativo: string
  anno: number
  azienda: string
  importo: number
  updatedAt: string
  modificatoDa?: string
}

export type AmmReparto = {
  id: string
  codice: string
  nome: string
  tipo: AmmRepartoTipo
  livello: AmmLivello
  macroId?: string
  note?: string
  attivo: boolean
  ordine: number
}

export type AmmFornitore = {
  id: string
  ragioneSociale: string
}

export type AmmFornitoreQuote = {
  key: string
  ragioneSociale: string
  quote: AmmQuota[]
  stagionale?: AmmStagionaleFornitore
  updatedAt: string
}

export type AmmQuota = {
  repartoId: string
  percentuale: number
}

export type AmmSpesa = {
  id: string
  fornitore: string
  fornitoreId?: string
  numeroDocumento: string
  dataDocumento: string
  descrizione: string
  totale: number
  tipoCosto: AmmTipoCosto
  quote: AmmQuota[]
  /** true = ripartizione solo di questo documento, non diventa la regola del fornitore. */
  quoteEccezione?: boolean
  pathPdf?: string
  origine: AmmOrigine
  ficId?: number
  createdAt: string
  updatedAt: string
}

export type AmmBusta = {
  id: string
  nominativo: string
  mese: string
  descrizione: string
  totale: number
  quote: AmmQuota[]
  origine: AmmBustaOrigine
  dettaglioDipendenti?: { nominativo: string; totale: number }[]
  createdAt: string
  updatedAt: string
}

export type AmmCollaboratore = {
  id: string
  nominativo: string
  mese: string
  descrizione: string
  totale: number
  tipo: AmmCollabTipo
  quote: AmmQuota[]
  origine: AmmCollabOrigine
  modificatoDa?: string
  createdAt: string
  updatedAt: string
}

export type AmmCollaboratoreRimborso = {
  id: string
  nominativo: string
  mese: string
  descrizione: string
  totale: number
  quote: AmmQuota[]
  createdAt: string
  updatedAt: string
}

export type AmmCollaboratoreCentroCosto = {
  nominativo: string
  repartoId: string
  updatedAt: string
}

type FileShape = {
  reparti: AmmReparto[]
  fornitori: AmmFornitore[]
  fornitoriQuote: AmmFornitoreQuote[]
  spese: AmmSpesa[]
  buste: AmmBusta[]
  collaboratori: AmmCollaboratore[]
  collaboratoriRimborsi: AmmCollaboratoreRimborso[]
  collaboratoriCentriCosto: AmmCollaboratoreCentroCosto[]
  collaboratoriAudit: AmmCollabAudit[]
  collaboratoriRimanenze: AmmCollabRimanenza[]
  collaboratoriAltreAziende: AmmCollabAltraAzienda[]
}

export const BUSTA_DEFAULT_REPARTO = "amministrazione-uffici"

const FILE = "amministrazione-costi.json"

function macro(id: string, nome: string, tipo: AmmRepartoTipo, ordine: number, note?: string): AmmReparto {
  return { id, codice: id, nome, tipo, livello: "macro", attivo: true, ordine, note }
}

function sotto(id: string, macroId: string, nome: string, tipo: AmmRepartoTipo, ordine: number, note?: string): AmmReparto {
  return { id, codice: id, nome, tipo, livello: "sotto", macroId, attivo: true, ordine, note }
}

export const REPARTI_SEED: AmmReparto[] = [
  macro("piscina", "Piscina", "operativo", 10, "Coperta, estiva, scuole nuoto, corsi in acqua, agonismo"),
  sotto("piscina-coperta", "piscina", "Piscina coperta", "operativo", 11),
  sotto("piscina-estiva", "piscina", "Piscina estiva e parco acquatico", "operativo", 12),
  sotto("scuola-nuoto-bambini", "piscina", "Scuola nuoto bambini", "operativo", 13),
  sotto("scuola-nuoto-adulti", "piscina", "Scuola nuoto adulti", "operativo", 14),
  sotto("corsi-acqua", "piscina", "Corsi in acqua e attività di gruppo", "operativo", 15),
  sotto("agonismo", "piscina", "Agonismo", "operativo", 16, "Hotel, iscrizioni gare e trasferte della squadra nuoto"),

  macro("fitness", "Palestra & Fitness", "operativo", 20, "Palestra, corsi, pole dance, personal"),
  sotto("palestra-sala-pesi", "fitness", "Palestra e sala pesi", "operativo", 21),
  sotto("corsi-fitness", "fitness", "Corsi fitness e attività di gruppo", "operativo", 22),
  sotto("pole-dance", "fitness", "Pole Dance", "operativo", 23),
  sotto("personal-training", "fitness", "Personal Training", "operativo", 24),

  macro("spa", "SPA & Benessere", "operativo", 30),
  sotto("spa-benessere", "spa", "SPA e benessere", "operativo", 31),

  macro("servizi", "Servizi operativi", "operativo", 40),
  sotto("manutenzione-impianti", "servizi", "Manutenzione e impianti", "operativo", 41),
  sotto("pulizie", "servizi", "Pulizie", "operativo", 42),
  sotto("personale-condiviso", "servizi", "Personale condiviso", "operativo", 43),

  macro("gestione", "Gestione & Direzione", "struttura", 50, "Costi fissi: desk, uffici, marketing, commerciale"),
  sotto("amministrazione-uffici", "gestione", "Amministrazione e uffici", "struttura", 51, "Desk, segreteria, direzione"),
  sotto("marketing-pubblicita", "gestione", "Marketing e pubblicità", "struttura", 52),
  sotto("commerciale-vendite", "gestione", "Commerciale e vendite", "struttura", 53),

  macro("generali", "Spese generali & Utenze", "struttura", 60, "Da ripartire sulle macro-aree operative"),
  sotto("utenze-generali", "generali", "Utenze generali", "struttura", 61, "Luce, gas, acqua dell'intera struttura"),
  sotto("costi-generali-struttura", "generali", "Costi generali della struttura", "struttura", 62, "Affitti, assicurazioni"),
  sotto("altri-costi", "generali", "Altri costi", "struttura", 63),
]

const SEED_IDS = new Set(REPARTI_SEED.map((r) => r.id))

/** Vecchi centri (prima del dettaglio sotto-reparto) → macro attuale. */
export const REPARTO_ID_LEGACY: Record<string, string> = {
  manutenzione: "servizi",
  amministrazione: "gestione",
  utenze: "generali",
}

function empty(): FileShape {
  return {
    reparti: REPARTI_SEED.map((r) => ({ ...r })),
    fornitori: [],
    fornitoriQuote: [],
    spese: [],
    buste: [],
    collaboratori: [],
    collaboratoriRimborsi: [],
    collaboratoriCentriCosto: [],
    collaboratoriAudit: [],
    collaboratoriRimanenze: [],
    collaboratoriAltreAziende: [],
  }
}

function remapRepartoId(id: string): string {
  return REPARTO_ID_LEGACY[id] ?? id
}

function migrate(raw: Partial<FileShape>): FileShape {
  const seedById = new Map(REPARTI_SEED.map((r) => [r.id, r]))
  const incoming = Array.isArray(raw.reparti) ? raw.reparti : []
  const byId = new Map<string, AmmReparto>()
  for (const r of incoming) {
    if (!r?.id) continue
    const id = remapRepartoId(String(r.id))
    const seed = seedById.get(id)
    byId.set(id, {
      id,
      codice: String(r.codice ?? seed?.codice ?? id),
      nome: seed?.nome ?? String(r.nome ?? id),
      tipo: seed?.tipo ?? (r.tipo === "struttura" ? "struttura" : "operativo"),
      livello: seed?.livello ?? (r.livello === "sotto" ? "sotto" : "macro"),
      macroId: seed?.macroId ?? (r.livello === "sotto" ? r.macroId : undefined),
      note: seed?.note ?? r.note,
      attivo: r.attivo !== false,
      ordine: seed?.ordine ?? (Number(r.ordine) || 99),
    })
  }
  for (const s of REPARTI_SEED) {
    const cur = byId.get(s.id)
    if (!cur) byId.set(s.id, { ...s })
    else {
      cur.livello = s.livello
      cur.macroId = s.macroId
      cur.tipo = s.tipo
      cur.ordine = s.ordine
      cur.codice = s.codice
      cur.nome = s.nome
      cur.note = s.note
      if (s.livello === "macro" || cur.attivo !== false) cur.attivo = true
    }
  }
  const spese: AmmSpesa[] = (Array.isArray(raw.spese) ? raw.spese : []).map((s) => {
    const origine: AmmOrigine =
      s.origine === "ocr" || s.origine === "excel" || s.origine === "fattureincloud" ? s.origine : "manuale"
    const ficId = Number(s.ficId)
    return {
      ...s,
      quote: normalizeQuoteList(s.quote ?? []),
      quoteEccezione: s.quoteEccezione === true ? true : undefined,
      origine,
      ficId: Number.isFinite(ficId) && ficId > 0 ? ficId : undefined,
    }
  })
  const buste: AmmBusta[] = (Array.isArray(raw.buste) ? raw.buste : []).map((b) => ({
    ...b,
    mese: String(b.mese ?? "").slice(0, 7),
    quote: normalizeQuoteList(b.quote ?? []),
    origine: b.origine === "mastrino" || b.origine === "pdf" ? b.origine : "manuale",
  }))
  const collaboratori: AmmCollaboratore[] = (Array.isArray(raw.collaboratori) ? raw.collaboratori : []).map((c) => ({
    ...c,
    mese: String(c.mese ?? "").slice(0, 7),
    quote: normalizeQuoteList(c.quote ?? []),
    tipo: c.tipo === "gestionale" ? "gestionale" : "sportivo",
    origine: c.origine === "manuale" || c.origine === "excel" ? c.origine : "riepilogo",
    modificatoDa: String(c.modificatoDa ?? "").trim() || undefined,
  }))
  const collaboratoriAudit: AmmCollabAudit[] = (Array.isArray(raw.collaboratoriAudit) ? raw.collaboratoriAudit : [])
    .map((a) => {
      const azione: AmmCollabAudit["azione"] =
        a.azione === "aggiunto" || a.azione === "eliminato" ? a.azione : "importo"
      return {
        id: String(a.id ?? ""),
        at: String(a.at ?? ""),
        user: String(a.user ?? ""),
        nominativo: String(a.nominativo ?? ""),
        mese: String(a.mese ?? "").slice(0, 7),
        da: a.da == null ? null : Number(a.da),
        a: a.a == null ? null : Number(a.a),
        azione,
      }
    })
    .filter((a) => a.id && a.at)
  const collaboratoriRimborsi: AmmCollaboratoreRimborso[] = (
    Array.isArray(raw.collaboratoriRimborsi) ? raw.collaboratoriRimborsi : []
  )
    .map((r) => ({
      ...r,
      id: String(r.id ?? ""),
      nominativo: String(r.nominativo ?? "").trim(),
      mese: String(r.mese ?? "").slice(0, 7),
      descrizione: String(r.descrizione ?? "").trim(),
      totale: Math.round((Number(r.totale) || 0) * 100) / 100,
      quote: normalizeQuoteList(r.quote ?? []),
      createdAt: String(r.createdAt ?? ""),
      updatedAt: String(r.updatedAt ?? ""),
    }))
    .filter((r) => r.id && r.nominativo && /^\d{4}-\d{2}$/.test(r.mese) && r.totale > 0)
  const collaboratoriCentriCosto: AmmCollaboratoreCentroCosto[] = (
    Array.isArray(raw.collaboratoriCentriCosto) ? raw.collaboratoriCentriCosto : []
  )
    .map((item) => ({
      nominativo: String(item.nominativo ?? "").trim(),
      repartoId: remapRepartoId(String(item.repartoId ?? "").trim()),
      updatedAt: String(item.updatedAt ?? ""),
    }))
    .filter((item) => item.nominativo && item.repartoId && byId.has(item.repartoId))
  const collaboratoriRimanenze: AmmCollabRimanenza[] = (
    Array.isArray(raw.collaboratoriRimanenze) ? raw.collaboratoriRimanenze : []
  )
    .map((r) => ({
      nominativo: String(r.nominativo ?? "").trim(),
      anno: Number(r.anno),
      importo: Math.round((Number(r.importo) || 0) * 100) / 100,
      updatedAt: String(r.updatedAt ?? ""),
      modificatoDa: String(r.modificatoDa ?? "").trim() || undefined,
    }))
    .filter((r) => r.nominativo && Number.isFinite(r.anno) && r.anno >= 1990 && r.importo > 0)
  const collaboratoriAltreAziende: AmmCollabAltraAzienda[] = (
    Array.isArray(raw.collaboratoriAltreAziende) ? raw.collaboratoriAltreAziende : []
  )
    .map((r) => ({
      id: String(r.id ?? "").trim() || randomUUID(),
      nominativo: String(r.nominativo ?? "").trim(),
      anno: Number(r.anno),
      azienda: String(r.azienda ?? "").trim(),
      importo: Math.round((Number(r.importo) || 0) * 100) / 100,
      updatedAt: String(r.updatedAt ?? ""),
      modificatoDa: String(r.modificatoDa ?? "").trim() || undefined,
    }))
    .filter(
      (r) => r.id && r.nominativo && r.azienda && Number.isFinite(r.anno) && r.anno >= 1990 && r.importo > 0
    )
  let fornitoriQuote: AmmFornitoreQuote[] = (Array.isArray(raw.fornitoriQuote) ? raw.fornitoriQuote : [])
    .map((r) => ({
      key: normFornitoreKey(String(r.key ?? r.ragioneSociale ?? "")),
      ragioneSociale: String(r.ragioneSociale ?? "").trim(),
      quote: normalizeQuoteList(r.quote ?? []),
      stagionale: r.stagionale === "piscina-estate" ? ("piscina-estate" as const) : undefined,
      updatedAt: String(r.updatedAt ?? ""),
    }))
    .filter((r) => r.key && r.quote.length && !isQuoteDumpDefault(r.quote))
  if (!fornitoriQuote.length) {
    const latest = new Map<string, AmmFornitoreQuote>()
    for (const s of spese) {
      const key = normFornitoreKey(s.fornitore)
      if (!key || !s.quote?.length || isQuoteDumpDefault(s.quote) || s.quoteEccezione) continue
      const prev = latest.get(key)
      if (!prev || String(s.updatedAt ?? "") > prev.updatedAt) {
        latest.set(key, {
          key,
          ragioneSociale: s.fornitore,
          quote: s.quote.map((q) => ({ ...q })),
          updatedAt: String(s.updatedAt ?? s.createdAt ?? ""),
        })
      }
    }
    fornitoriQuote = [...latest.values()]
  }
  return {
    reparti: [...byId.values()].filter((r) => SEED_IDS.has(r.id) || (r.livello === "sotto" && r.macroId && SEED_IDS.has(r.macroId))),
    fornitori: Array.isArray(raw.fornitori) ? raw.fornitori : [],
    fornitoriQuote,
    spese,
    buste,
    collaboratori,
    collaboratoriRimborsi,
    collaboratoriCentriCosto,
    collaboratoriAudit,
    collaboratoriRimanenze,
    collaboratoriAltreAziende,
  }
}

function load(): FileShape {
  return migrate(readJson<Partial<FileShape>>(FILE, empty()))
}

function save(d: FileShape) {
  writeJson(FILE, d)
}

function nowIso(): string {
  return new Date().toISOString()
}

function origineRank(origine?: string): number {
  if (origine === "manuale") return 3
  if (origine === "excel") return 2
  return 1
}

function isWholeEuro(n: number): boolean {
  return Math.abs(n - Math.round(n)) < 0.001
}

/**
 * Una cifra per persona/mese. Non basta “l’ultima data”: i doppioni del parser Excel
 * (447,52 / 1.025,58) restavano in file e, aprendo la pagina, vincevano di nuovo.
 * Ordine: modifica a mano, poi Excel, poi riepilogo; a parità gli euro interi; poi la data.
 */
export function scegliRigaCollaboratoreMese<T extends { totale?: number; origine?: string; updatedAt?: string }>(
  cands: T[]
): T | undefined {
  if (!cands.length) return undefined
  const positivi = cands.filter((c) => (Number(c.totale) || 0) > 0.004)
  const pool = (positivi.length ? positivi : cands).slice()
  pool.sort((a, b) => {
    const orig = origineRank(b.origine) - origineRank(a.origine)
    if (orig) return orig
    const whole =
      Number(isWholeEuro(Number(b.totale) || 0)) - Number(isWholeEuro(Number(a.totale) || 0))
    if (whole) return whole
    return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))
  })
  return pool[0]
}

export function pdfDir(): string {
  const dir = path.join(getDataDir(), "amministrazione-pdf")
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function quoteSomma(quote: AmmQuota[]): number {
  return Math.round(quote.reduce((s, q) => s + Number(q.percentuale || 0), 0) * 100) / 100
}

export function quoteValide(quote: AmmQuota[]): boolean {
  if (!quote.length) return false
  const seen = new Set<string>()
  for (const q of quote) {
    if (!q.repartoId || seen.has(q.repartoId)) return false
    if (!Number.isFinite(q.percentuale) || q.percentuale < 0) return false
    seen.add(q.repartoId)
  }
  return Math.abs(quoteSomma(quote) - 100) < 0.05
}

export function allocateQuote(totale: number, quote: AmmQuota[]): { repartoId: string; importo: number }[] {
  const t = Number(totale) || 0
  const out: { repartoId: string; importo: number }[] = []
  let acc = 0
  quote.forEach((q, i) => {
    const last = i === quote.length - 1
    const imp = last ? Math.round((t - acc) * 100) / 100 : Math.round(((t * q.percentuale) / 100) * 100) / 100
    acc = Math.round((acc + imp) * 100) / 100
    out.push({ repartoId: q.repartoId, importo: imp })
  })
  return out
}

export function macroIdOf(reparti: AmmReparto[], id: string): string {
  const r = reparti.find((x) => x.id === id)
  if (!r) return id
  return r.livello === "macro" ? r.id : (r.macroId ?? r.id)
}

export const PISCINA_MACRO_SPLIT_IDS = ["piscina-coperta", "piscina-estiva"] as const

export function macroSplitTargets(reparti: AmmReparto[]): AmmReparto[] {
  const attivi = reparti.filter((x) => x.attivo)
  const byId = new Map(attivi.map((r) => [r.id, r]))
  const macros = attivi.filter((r) => r.livello === "macro").sort((a, b) => a.ordine - b.ordine || a.nome.localeCompare(b.nome, "it"))
  const out: AmmReparto[] = []
  for (const m of macros) {
    if (m.id === "piscina") {
      for (const sid of PISCINA_MACRO_SPLIT_IDS) {
        const s = byId.get(sid)
        if (s) out.push(s)
      }
    } else out.push(m)
  }
  return out
}

/** Ripartizioni con % sulla macro «piscina» → piscina coperta (stesso totale %). */
export function normalizeMacroSplitQuote(quote: AmmQuota[]): AmmQuota[] {
  if (!quote.some((q) => q.repartoId === "piscina")) return quote
  const out: AmmQuota[] = []
  for (const q of quote) {
    if (q.repartoId === "piscina") out.push({ repartoId: "piscina-coperta", percentuale: q.percentuale })
    else out.push(q)
  }
  const merged = new Map<string, number>()
  for (const q of out) {
    merged.set(q.repartoId, Math.round(((merged.get(q.repartoId) ?? 0) + q.percentuale) * 100) / 100)
  }
  return [...merged.entries()].map(([repartoId, percentuale]) => ({ repartoId, percentuale }))
}

function normalizeQuoteList(quote: AmmQuota[]): AmmQuota[] {
  return normalizeMacroSplitQuote(
    quote.map((q) => ({
      repartoId: remapRepartoId(String(q.repartoId ?? "")),
      percentuale: Number(q.percentuale) || 0,
    }))
  )
}

export const ammCostiStore = {
  listReparti(all = false): AmmReparto[] {
    const r = load().reparti.sort((a, b) => a.ordine - b.ordine || a.nome.localeCompare(b.nome, "it"))
    return all ? r : r.filter((x) => x.attivo)
  },
  upsertReparto(body: Partial<AmmReparto> & { nome: string }): AmmReparto {
    const d = load()
    const nome = body.nome.trim()
    if (!nome) throw Object.assign(new Error("Nome reparto obbligatorio"), { status: 400 })
    const id = String(body.id ?? "").trim() || randomUUID()
    const cur = d.reparti.find((r) => r.id === id)
    const livello: AmmLivello = body.livello === "sotto" || body.livello === "macro" ? body.livello : (cur?.livello ?? "sotto")
    const macroId = livello === "sotto" ? String(body.macroId ?? cur?.macroId ?? "").trim() || undefined : undefined
    if (livello === "sotto" && (!macroId || !d.reparti.some((r) => r.id === macroId && r.livello === "macro"))) {
      throw Object.assign(new Error("Sotto-reparto: scegli la macro-area"), { status: 400 })
    }
    const parent = macroId ? d.reparti.find((r) => r.id === macroId) : undefined
    const row: AmmReparto = {
      id,
      codice: (body.codice ?? cur?.codice ?? nome).trim().toLowerCase().replace(/\s+/g, "-"),
      nome,
      tipo: body.tipo === "struttura" || body.tipo === "operativo" ? body.tipo : (parent?.tipo ?? cur?.tipo ?? "operativo"),
      livello,
      macroId,
      note: (body.note ?? cur?.note ?? "").trim() || undefined,
      attivo: body.attivo ?? cur?.attivo ?? true,
      ordine: Number(body.ordine ?? cur?.ordine ?? 50),
    }
    if (cur) Object.assign(cur, row)
    else d.reparti.push(row)
    save(d)
    return row
  },
  listFornitori(): AmmFornitore[] {
    return load().fornitori.sort((a, b) => a.ragioneSociale.localeCompare(b.ragioneSociale, "it"))
  },
  rememberFornitoreQuote(nome: string, quote: AmmQuota[]): void {
    const key = normFornitoreKey(nome)
    if (!key || !quoteValide(quote) || isQuoteDumpDefault(quote)) return
    if (seedFornitore(nome)?.stagionale) return
    const d = load()
    const row: AmmFornitoreQuote = {
      key,
      ragioneSociale: nome.trim(),
      quote: normalizeQuoteList(quote),
      updatedAt: nowIso(),
    }
    const i = d.fornitoriQuote.findIndex((x) => x.key === key)
    if (i >= 0) d.fornitoriQuote[i] = row
    else d.fornitoriQuote.push(row)
    save(d)
  },
  rememberedQuote(nome: string): AmmQuota[] | null {
    const key = normFornitoreKey(nome)
    if (!key) return null
    const d = load()
    const exact = d.fornitoriQuote.find((x) => x.key === key)
    if (exact?.quote?.length && !isQuoteDumpDefault(exact.quote)) return exact.quote.map((q) => ({ ...q }))
    const compactNome = key.replace(/ /g, "")
    const fuzzy = d.fornitoriQuote.find((x) => {
      const k = x.key.replace(/ /g, "")
      return k && (compactNome.includes(k) || k.includes(compactNome))
    })
    if (fuzzy?.quote?.length && !isQuoteDumpDefault(fuzzy.quote)) return fuzzy.quote.map((q) => ({ ...q }))
    return null
  },
  /** Spese finite su «Altri costi» dallo scarico: applica i default fornitore (Italpower → utenze, ecc.). */
  riapplicaQuoteFornitoriNoti(): number {
    const d = load()
    let n = 0
    for (const s of d.spese) {
      const seed = seedFornitore(s.fornitore)
      if (seed?.collabSportivaMesePrec && seed.quote?.length && !s.quoteEccezione) {
        if (!quotesMatch(s.quote, seed.quote)) {
          s.quote = seed.quote.map((x) => ({ ...x }))
          s.updatedAt = nowIso()
          n += 1
        }
        continue
      }
      if (!isQuoteDumpDefault(s.quote)) continue
      const q = resolveQuoteFornitore({
        nome: s.fornitore,
        dataDocumento: s.dataDocumento,
        descrizione: s.descrizione,
        remembered: null,
        spese: d.spese,
        excludeSpesaId: s.id,
      })
      if (!q?.length || isQuoteDumpDefault(q)) continue
      s.quote = q.map((x) => ({ ...x }))
      s.updatedAt = nowIso()
      n += 1
    }
    const before = d.fornitoriQuote.length
    d.fornitoriQuote = d.fornitoriQuote.filter((r) => !isQuoteDumpDefault(r.quote))
    if (n || d.fornitoriQuote.length !== before) save(d)
    return n
  },
  /** Aggiorna spese dei fornitori chimica piscina (giu → prima fornitura set): 75% estiva / 25% coperta. */
  riapplicaQuotePiscinaEstate(): number {
    const d = load()
    let n = 0
    for (const s of d.spese) {
      const seed = seedFornitore(s.fornitore)
      if (seed?.stagionale !== "piscina-estate") continue
      const expected = resolveQuoteFornitore({
        nome: s.fornitore,
        dataDocumento: s.dataDocumento,
        remembered: null,
        spese: d.spese,
        excludeSpesaId: s.id,
      })
      if (!expected?.length || !quoteValide(expected) || quotesMatch(s.quote, expected)) continue
      const defaultCoperta =
        s.quote.length === 1 &&
        (s.quote[0]!.repartoId === "piscina-coperta" || s.quote[0]!.repartoId === "piscina") &&
        Math.abs(Number(s.quote[0]!.percentuale) - 100) < 0.05
      if (s.quoteEccezione && !defaultCoperta && !isQuoteDumpDefault(s.quote)) continue
      s.quote = expected.map((x) => ({ ...x }))
      delete s.quoteEccezione
      s.updatedAt = nowIso()
      n += 1
    }
    if (n) save(d)
    return n
  },
  quoteForFornitore(nome: string, dataDocumento: string, fallbackRepartoId?: string, descrizione?: string): AmmQuota[] {
    const d = load()
    const resolved = resolveQuoteFornitore({
      nome,
      dataDocumento,
      descrizione,
      remembered: this.rememberedQuote(nome),
      spese: d.spese,
    })
    if (resolved?.length) return resolved
    const fb = String(fallbackRepartoId ?? "").trim() || "altri-costi"
    return [{ repartoId: fb, percentuale: 100 }]
  },
  listFornitoriQuoteMeta(): {
    chiave: string
    ragioneSociale: string
    quote: AmmQuota[]
    stagionale?: AmmStagionaleFornitore
  }[] {
    const remembered = load().fornitoriQuote
    const out: {
      chiave: string
      ragioneSociale: string
      quote: AmmQuota[]
      stagionale?: AmmStagionaleFornitore
    }[] = []
    const seen = new Set<string>()
    const mark = (k: string) => {
      const c = k.replace(/ /g, "")
      if (!c || seen.has(c)) return false
      seen.add(c)
      return true
    }
    for (const r of remembered) {
      if (!r.key || !mark(r.key)) continue
      const seed = seedFornitore(r.ragioneSociale) ?? seedFornitore(r.key)
      out.push({
        chiave: r.key,
        ragioneSociale: r.ragioneSociale,
        quote: r.quote.map((q) => ({ ...q })),
        stagionale: r.stagionale ?? seed?.stagionale,
      })
    }
    for (const s of FORNITORI_QUOTE_SEED) {
      const chiave = normFornitoreKey(s.match[0] ?? s.label)
      if (!chiave || !mark(chiave)) continue
      out.push({
        chiave,
        ragioneSociale: s.label,
        quote: s.quote.map((q) => ({ ...q })),
        stagionale: s.stagionale,
      })
    }
    return out
  },
  ensureFornitore(nome: string): AmmFornitore {
    const d = load()
    const n = nome.trim()
    if (!n) throw Object.assign(new Error("Fornitore obbligatorio"), { status: 400 })
    const hit = d.fornitori.find((f) => f.ragioneSociale.toLowerCase() === n.toLowerCase())
    if (hit) return hit
    const row: AmmFornitore = { id: randomUUID(), ragioneSociale: n }
    d.fornitori.push(row)
    save(d)
    return row
  },
  listSpese(): AmmSpesa[] {
    return load().spese.slice().sort((a, b) => b.dataDocumento.localeCompare(a.dataDocumento) || b.createdAt.localeCompare(a.createdAt))
  },
  getSpesa(id: string): AmmSpesa | undefined {
    return load().spese.find((s) => s.id === id)
  },
  findByFicId(ficId: number): AmmSpesa | undefined {
    if (!Number.isFinite(ficId) || ficId <= 0) return undefined
    return load().spese.find((s) => s.ficId === ficId)
  },
  findByDocumento(fornitore: string, numeroDocumento: string, dataDocumento: string): AmmSpesa | undefined {
    const f = fornitore.trim().toLowerCase()
    const n = numeroDocumento.trim().toLowerCase()
    if (!n) return undefined
    return load().spese.find(
      (s) =>
        s.fornitore.trim().toLowerCase() === f &&
        s.dataDocumento === dataDocumento &&
        s.numeroDocumento.trim().toLowerCase() === n
    )
  },
  findDuplicate(fornitore: string, numeroDocumento: string, dataDocumento: string, totale: number): AmmSpesa | undefined {
    const f = fornitore.trim().toLowerCase()
    const n = numeroDocumento.trim().toLowerCase()
    const t = Math.round(totale * 100) / 100
    return load().spese.find(
      (s) =>
        s.fornitore.trim().toLowerCase() === f &&
        s.dataDocumento === dataDocumento &&
        Math.abs(s.totale - t) < 0.01 &&
        (n ? s.numeroDocumento.trim().toLowerCase() === n : true)
    )
  },
  upsertSpesa(
    body: Partial<AmmSpesa> & {
      fornitore: string
      dataDocumento: string
      totale: number
      quote: AmmQuota[]
      rememberQuote?: boolean
    }
  ): AmmSpesa {
    const d = load()
    const dataDocumento = String(body.dataDocumento ?? "").slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataDocumento)) throw Object.assign(new Error("Data documento non valida"), { status: 400 })
    const totale = Number(String(body.totale).replace(",", "."))
    if (!Number.isFinite(totale) || totale < 0) throw Object.assign(new Error("Importo non valido"), { status: 400 })
    const id = String(body.id ?? "").trim() || randomUUID()
    const cur = d.spese.find((s) => s.id === id)
    const eccezione = body.rememberQuote === false || body.quoteEccezione === true
    let quote = normalizeQuoteList(
      (body.quote ?? []).map((q) => ({
        repartoId: String(q.repartoId ?? "").trim(),
        percentuale: Number(String(q.percentuale).replace(",", ".")),
      }))
    )
    const fornitore = body.fornitore.trim()
    if (!eccezione && seedFornitore(fornitore)?.stagionale === "piscina-estate") {
      const auto = resolveQuoteFornitore({
        nome: fornitore,
        dataDocumento,
        remembered: null,
        spese: d.spese,
        excludeSpesaId: cur?.id ?? id,
      })
      if (auto?.length) quote = auto
    }
    if (!quoteValide(quote)) throw Object.assign(new Error("La ripartizione deve sommare 100%"), { status: 400 })
    const ids = new Set(d.reparti.map((r) => r.id))
    for (const q of quote) {
      if (!ids.has(q.repartoId)) throw Object.assign(new Error("Reparto sconosciuto nella ripartizione"), { status: 400 })
    }
    if (!fornitore) throw Object.assign(new Error("Fornitore obbligatorio"), { status: 400 })
    const f = this.ensureFornitore(fornitore)
    const origine: AmmOrigine =
      body.origine === "ocr" || body.origine === "excel" || body.origine === "manuale" || body.origine === "fattureincloud"
        ? body.origine
        : (cur?.origine ?? "manuale")
    const ficNum = Number(body.ficId ?? cur?.ficId)
    const row: AmmSpesa = {
      id,
      fornitore,
      fornitoreId: f.id,
      numeroDocumento: String(body.numeroDocumento ?? cur?.numeroDocumento ?? "").trim(),
      dataDocumento,
      descrizione: String(body.descrizione ?? cur?.descrizione ?? "").trim(),
      totale: Math.round(totale * 100) / 100,
      tipoCosto: body.tipoCosto === "variabile" || body.tipoCosto === "fisso" ? body.tipoCosto : (cur?.tipoCosto ?? "fisso"),
      quote,
      quoteEccezione: eccezione ? true : undefined,
      pathPdf: body.pathPdf ?? cur?.pathPdf,
      origine,
      ficId: Number.isFinite(ficNum) && ficNum > 0 ? ficNum : undefined,
      createdAt: cur?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    }
    if (cur) {
      Object.assign(cur, row)
      if (!eccezione) delete cur.quoteEccezione
    } else d.spese.push(row)
    save(d)
    if (!eccezione) this.rememberFornitoreQuote(fornitore, quote)
    return row
  },
  setPdf(id: string, filename: string): AmmSpesa {
    const d = load()
    const cur = d.spese.find((s) => s.id === id)
    if (!cur) throw Object.assign(new Error("Spesa non trovata"), { status: 404 })
    cur.pathPdf = filename
    cur.updatedAt = nowIso()
    save(d)
    return cur
  },
  deleteSpesa(id: string): void {
    const d = load()
    const cur = d.spese.find((s) => s.id === id)
    d.spese = d.spese.filter((s) => s.id !== id)
    save(d)
    if (cur?.pathPdf) {
      const p = path.join(pdfDir(), path.basename(cur.pathPdf))
      if (fs.existsSync(p)) fs.unlinkSync(p)
    }
  },
  listBuste(): AmmBusta[] {
    return load().buste.slice().sort((a, b) => b.mese.localeCompare(a.mese) || a.nominativo.localeCompare(b.nominativo, "it"))
  },
  getBusta(id: string): AmmBusta | undefined {
    return load().buste.find((b) => b.id === id)
  },
  findBustaDup(nominativo: string, mese: string, totale: number): AmmBusta | undefined {
    const n = nominativo.trim().toLowerCase()
    const t = Math.round(totale * 100) / 100
    return load().buste.find(
      (b) => b.nominativo.trim().toLowerCase() === n && b.mese === mese && Math.abs(b.totale - t) < 0.01
    )
  },
  upsertBusta(body: Partial<AmmBusta> & { nominativo: string; mese: string; totale: number; quote: AmmQuota[] }): AmmBusta {
    const d = load()
    const mese = String(body.mese ?? "").slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(mese)) throw Object.assign(new Error("Mese non valido"), { status: 400 })
    const totale = Number(String(body.totale).replace(",", "."))
    if (!Number.isFinite(totale) || totale < 0) throw Object.assign(new Error("Importo non valido"), { status: 400 })
    const quote = normalizeQuoteList(
      (body.quote ?? []).map((q) => ({
        repartoId: String(q.repartoId ?? "").trim(),
        percentuale: Number(String(q.percentuale).replace(",", ".")),
      }))
    )
    if (!quoteValide(quote)) throw Object.assign(new Error("La ripartizione deve sommare 100%"), { status: 400 })
    const ids = new Set(d.reparti.map((r) => r.id))
    for (const q of quote) {
      if (!ids.has(q.repartoId)) throw Object.assign(new Error("Reparto sconosciuto nella ripartizione"), { status: 400 })
    }
    const nominativo = body.nominativo.trim()
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    const id = String(body.id ?? "").trim() || randomUUID()
    const cur = d.buste.find((b) => b.id === id)
    if (body.dettaglioDipendenti != null && !Array.isArray(body.dettaglioDipendenti)) {
      throw Object.assign(new Error("Dettaglio dipendenti non valido"), { status: 400 })
    }
    const dettaglioDipendenti = (body.dettaglioDipendenti ?? cur?.dettaglioDipendenti)?.map((riga) => {
      const detailName = String(riga?.nominativo ?? "").trim()
      const detailTotal = Number(String(riga?.totale ?? "").replace(",", "."))
      if (!detailName || !Number.isFinite(detailTotal) || detailTotal <= 0) {
        throw Object.assign(new Error("Riga di dettaglio dipendente non valida"), { status: 400 })
      }
      return { nominativo: detailName, totale: Math.round(detailTotal * 100) / 100 }
    })
    if (
      dettaglioDipendenti?.length &&
      Math.abs(dettaglioDipendenti.reduce((sum, riga) => sum + riga.totale, 0) - totale) > 0.03
    ) {
      throw Object.assign(new Error("Il totale del dettaglio dipendenti non coincide con il consuntivo"), { status: 400 })
    }
    const row: AmmBusta = {
      id,
      nominativo,
      mese,
      descrizione: String(body.descrizione ?? cur?.descrizione ?? "").trim(),
      totale: Math.round(totale * 100) / 100,
      quote,
      origine:
        body.origine === "mastrino" || body.origine === "manuale" || body.origine === "pdf"
          ? body.origine
          : (cur?.origine ?? "manuale"),
      dettaglioDipendenti,
      createdAt: cur?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    }
    if (cur) Object.assign(cur, row)
    else d.buste.push(row)
    save(d)
    return row
  },
  deleteBusta(id: string): void {
    const d = load()
    d.buste = d.buste.filter((b) => b.id !== id)
    save(d)
  },
  replacePdfBusteMese(
    body: Partial<AmmBusta> & { nominativo: string; mese: string; totale: number; quote: AmmQuota[] },
  ): { busta: AmmBusta; sostituite: number } {
    const mese = String(body.mese ?? "").slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(mese)) throw Object.assign(new Error("Mese non valido"), { status: 400 })
    const aggregate = load().buste.find(
      (b) =>
        b.mese === mese &&
        b.origine === "pdf" &&
        b.nominativo.trim().toLowerCase() === "dipendenti fissi (costo azienda)",
    )
    const busta = this.upsertBusta({
      ...body,
      id: aggregate?.id,
      mese,
      origine: "pdf",
      dettaglioDipendenti: body.dettaglioDipendenti ?? [],
    })
    const d = load()
    const before = d.buste.filter((b) => b.mese === mese && b.origine === "pdf" && b.id !== busta.id).length
    d.buste = d.buste.filter((b) => b.mese !== mese || b.origine !== "pdf" || b.id === busta.id)
    save(d)
    return { busta, sostituite: before }
  },
  listCollaboratori(): AmmCollaboratore[] {
    return load()
      .collaboratori.slice()
      .sort((a, b) => b.mese.localeCompare(a.mese) || a.nominativo.localeCompare(b.nominativo, "it"))
  },
  /** Una riga per persona/mese: toglie i doppioni Excel+manuale che facevano tornare indietro gli importi. */
  collapseCollaboratoriDuplicati(): number {
    const d = load()
    const groups: AmmCollaboratore[][] = []
    for (const c of d.collaboratori) {
      const g = groups.find((rows) => rows[0] && rows[0].mese === c.mese && stessoNominativo(rows[0].nominativo, c.nominativo))
      if (g) g.push(c)
      else groups.push([c])
    }
    const keep = new Set<string>()
    for (const rows of groups) {
      const winner = scegliRigaCollaboratoreMese(rows) ?? rows[0]
      if (winner) keep.add(winner.id)
    }
    const next = d.collaboratori.filter((c) => keep.has(c.id))
    const rimosse = d.collaboratori.length - next.length
    if (rimosse > 0) {
      d.collaboratori = next
      save(d)
    }
    return rimosse
  },
  listCollaboratoriRimborsi(mese?: string): AmmCollaboratoreRimborso[] {
    return load()
      .collaboratoriRimborsi.filter((r) => !mese || r.mese === mese)
      .slice()
      .sort((a, b) => b.mese.localeCompare(a.mese) || a.nominativo.localeCompare(b.nominativo, "it"))
  },
  listCollaboratoriCentriCosto(): AmmCollaboratoreCentroCosto[] {
    return load().collaboratoriCentriCosto.slice().sort((a, b) => a.nominativo.localeCompare(b.nominativo, "it"))
  },
  repartoCollaboratore(nominativo: string): string | undefined {
    const map = new Map(
      load().collaboratoriCentriCosto.map((item) => [normalizzaNominativo(item.nominativo), item.repartoId])
    )
    return trovaPerNominativo(map, nominativo)
  },
  setRepartoCollaboratore(nominativo: string, repartoId: string): AmmCollaboratoreCentroCosto {
    const name = nominativo.trim()
    const key = name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    if (!name) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    const d = load()
    if (!d.reparti.some((r) => r.id === repartoId)) {
      throw Object.assign(new Error("Centro di costo sconosciuto"), { status: 400 })
    }
    const row = { nominativo: name, repartoId, updatedAt: nowIso() }
    const index = d.collaboratoriCentriCosto.findIndex(
      (item) => item.nominativo.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase() === key
    )
    if (index >= 0) d.collaboratoriCentriCosto[index] = row
    else d.collaboratoriCentriCosto.push(row)
    save(d)
    return row
  },
  upsertCollaboratoreRimborso(
    body: Omit<Partial<AmmCollaboratoreRimborso>, "quote"> & {
      nominativo: string
      mese: string
      descrizione: string
      totale: number
      quote: AmmQuota[]
    }
  ): AmmCollaboratoreRimborso {
    const mese = String(body.mese ?? "").slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(mese)) throw Object.assign(new Error("Mese non valido"), { status: 400 })
    const nominativo = String(body.nominativo ?? "").trim()
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    const descrizione = String(body.descrizione ?? "").trim()
    if (!descrizione) throw Object.assign(new Error("Descrizione obbligatoria"), { status: 400 })
    const totale = Number(String(body.totale).replace(",", "."))
    if (!Number.isFinite(totale) || totale <= 0) {
      throw Object.assign(new Error("L'importo del rimborso deve essere maggiore di zero"), { status: 400 })
    }
    const quote = normalizeQuoteList(body.quote ?? [])
    if (!quoteValide(quote)) throw Object.assign(new Error("Ripartizione non valida"), { status: 400 })
    const ids = new Set(load().reparti.map((r) => r.id))
    if (quote.some((q) => !ids.has(q.repartoId))) {
      throw Object.assign(new Error("Reparto sconosciuto nella ripartizione"), { status: 400 })
    }
    const d = load()
    const now = nowIso()
    const row: AmmCollaboratoreRimborso = {
      id: String(body.id ?? "").trim() || randomUUID(),
      nominativo,
      mese,
      descrizione,
      totale: Math.round(totale * 100) / 100,
      quote,
      createdAt: d.collaboratoriRimborsi.find((r) => r.id === body.id)?.createdAt ?? now,
      updatedAt: now,
    }
    const index = d.collaboratoriRimborsi.findIndex((r) => r.id === row.id)
    if (index >= 0) d.collaboratoriRimborsi[index] = row
    else d.collaboratoriRimborsi.push(row)
    save(d)
    return row
  },
  deleteCollaboratoreRimborso(id: string): void {
    const d = load()
    d.collaboratoriRimborsi = d.collaboratoriRimborsi.filter((r) => r.id !== id)
    save(d)
  },
  findCollabDup(nominativo: string, mese: string, totale: number): AmmCollaboratore | undefined {
    const n = nominativo.trim().toLowerCase()
    const t = Math.round(totale * 100) / 100
    return load().collaboratori.find(
      (c) => c.nominativo.trim().toLowerCase() === n && c.mese === mese && Math.abs(c.totale - t) < 0.01
    )
  },
  upsertCollaboratore(
    body: Partial<AmmCollaboratore> & { nominativo: string; mese: string; totale: number; quote: AmmQuota[] }
  ): AmmCollaboratore {
    const d = load()
    const mese = String(body.mese ?? "").slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(mese)) throw Object.assign(new Error("Mese non valido"), { status: 400 })
    const totale = Number(String(body.totale).replace(",", "."))
    if (!Number.isFinite(totale) || totale < 0) throw Object.assign(new Error("Importo non valido"), { status: 400 })
    const quote = normalizeQuoteList(
      (body.quote ?? []).map((q) => ({
        repartoId: String(q.repartoId ?? "").trim(),
        percentuale: Number(String(q.percentuale).replace(",", ".")),
      }))
    )
    if (!quoteValide(quote)) throw Object.assign(new Error("La ripartizione deve sommare 100%"), { status: 400 })
    const ids = new Set(d.reparti.map((r) => r.id))
    for (const q of quote) {
      if (!ids.has(q.repartoId)) throw Object.assign(new Error("Reparto sconosciuto nella ripartizione"), { status: 400 })
    }
    const nominativo = body.nominativo.trim()
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    const id = String(body.id ?? "").trim() || randomUUID()
    const cur = d.collaboratori.find((c) => c.id === id)
    const row: AmmCollaboratore = {
      id,
      nominativo,
      mese,
      descrizione: String(body.descrizione ?? cur?.descrizione ?? "").trim(),
      totale: Math.round(totale * 100) / 100,
      tipo: body.tipo === "gestionale" || cur?.tipo === "gestionale" ? "gestionale" : "sportivo",
      quote,
      origine:
        body.origine === "manuale" || body.origine === "riepilogo" || body.origine === "excel"
          ? body.origine
          : (cur?.origine ?? "riepilogo"),
      modificatoDa: (body.modificatoDa ?? cur?.modificatoDa)?.trim() || undefined,
      createdAt: cur?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    }
    if (cur) Object.assign(cur, row)
    else d.collaboratori.push(row)
    save(d)
    return row
  },
  deleteCollaboratore(id: string): void {
    const d = load()
    d.collaboratori = d.collaboratori.filter((c) => c.id !== id)
    save(d)
  },
  /** Rimuove un nominativo da tutte le mensilità dell'anno (righe 0 € inserite per sbaglio, ecc.). */
  deleteCollaboratoreNominativoAnno(body: {
    nominativo: string
    anno: number
    user: string
  }): { rimosse: number; nominativo: string; anno: number } {
    const nominativo = String(body.nominativo ?? "").trim()
    const anno = Number(body.anno)
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    if (!Number.isFinite(anno) || anno < 1990 || anno > 2100) {
      throw Object.assign(new Error("Anno non valido"), { status: 400 })
    }
    const key = normalizzaNominativo(nominativo)
    const prefix = `${anno}-`
    const d = load()
    const hit = d.collaboratori.filter(
      (c) => c.mese.startsWith(prefix) && normalizzaNominativo(c.nominativo) === key
    )
    const rim = d.collaboratoriRimanenze.filter(
      (r) => r.anno === anno && normalizzaNominativo(r.nominativo) === key
    )
    const altre = (d.collaboratoriAltreAziende ?? []).filter(
      (r) => r.anno === anno && normalizzaNominativo(r.nominativo) === key
    )
    if (!hit.length && !rim.length && !altre.length) {
      throw Object.assign(new Error("Nominativo non trovato in quest'anno"), { status: 404 })
    }
    const label = hit[0]?.nominativo ?? rim[0]?.nominativo ?? altre[0]?.nominativo ?? nominativo
    d.collaboratori = d.collaboratori.filter(
      (c) => !(c.mese.startsWith(prefix) && normalizzaNominativo(c.nominativo) === key)
    )
    d.collaboratoriRimanenze = d.collaboratoriRimanenze.filter(
      (r) => !(r.anno === anno && normalizzaNominativo(r.nominativo) === key)
    )
    d.collaboratoriAltreAziende = (d.collaboratoriAltreAziende ?? []).filter(
      (r) => !(r.anno === anno && normalizzaNominativo(r.nominativo) === key)
    )
    const tot = hit.reduce((s, c) => s + (c.totale || 0), 0) + rim.reduce((s, r) => s + (r.importo || 0), 0)
    const audit: AmmCollabAudit = {
      id: randomUUID(),
      at: nowIso(),
      user: body.user.trim() || "sconosciuto",
      nominativo: label,
      mese: String(anno),
      da: Math.round(tot * 100) / 100,
      a: 0,
      azione: "eliminato",
    }
    d.collaboratoriAudit = [audit, ...d.collaboratoriAudit].slice(0, 400)
    save(d)
    return { rimosse: hit.length + rim.length + altre.length, nominativo: label, anno }
  },
  listCollaboratoriAudit(limit = 80): AmmCollabAudit[] {
    return load()
      .collaboratoriAudit.slice()
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, Math.max(1, Math.min(limit, 300)))
  },
  setImportoCollaboratore(body: {
    nominativo: string
    mese: string
    totale: number
    tipo?: AmmCollabTipo
    user: string
  }): AmmCollaboratore {
    const nominativo = body.nominativo.trim()
    const mese = String(body.mese ?? "").slice(0, 7)
    const totale = Number(String(body.totale).replace(",", "."))
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    if (!/^\d{4}-\d{2}$/.test(mese)) throw Object.assign(new Error("Mese non valido"), { status: 400 })
    if (!Number.isFinite(totale) || totale < 0) throw Object.assign(new Error("Importo non valido"), { status: 400 })
    const d = load()
    const key = nominativo.toLowerCase()
    const sameMonth = d.collaboratori.filter(
      (c) => c.mese === mese && (stessoNominativo(c.nominativo, nominativo) || c.nominativo.trim().toLowerCase() === key)
    )
    const same = scegliRigaCollaboratoreMese(sameMonth) ?? sameMonth[0]
    const cur =
      same ??
      d.collaboratori.find((c) => stessoNominativo(c.nominativo, nominativo) || c.nominativo.trim().toLowerCase() === key)
    const tipo: AmmCollabTipo =
      body.tipo === "gestionale" || body.tipo === "sportivo"
        ? body.tipo
        : (cur?.tipo === "gestionale" ? "gestionale" : "sportivo")
    const quote =
      same?.quote ??
      (tipo === "gestionale"
        ? [{ repartoId: "amministrazione-uffici", percentuale: 100 }]
        : [{ repartoId: "personale-condiviso", percentuale: 100 }])
    const prevTot = same ? same.totale : null
    const extras = sameMonth.filter((c) => c.id !== same?.id).map((c) => c.id)
    const row = this.upsertCollaboratore({
      id: same?.id,
      nominativo,
      mese,
      totale: Math.round(totale * 100) / 100,
      tipo,
      quote,
      origine: "manuale",
      modificatoDa: body.user.trim() || undefined,
      descrizione: same?.descrizione ?? "",
    })
    if (extras.length) {
      const dDup = load()
      dDup.collaboratori = dDup.collaboratori.filter((c) => !extras.includes(c.id))
      save(dDup)
    }
    const audit: AmmCollabAudit = {
      id: randomUUID(),
      at: nowIso(),
      user: body.user.trim() || "sconosciuto",
      nominativo,
      mese,
      da: prevTot,
      a: row.totale,
      azione: same ? "importo" : "aggiunto",
    }
    const d2 = load()
    d2.collaboratoriAudit = [audit, ...d2.collaboratoriAudit].slice(0, 400)
    save(d2)
    this.collapseCollaboratoriDuplicati()
    return row
  },
  /** Sostituisce gli importi di quel mese (non solo i mancanti). Conserva le quote già salvate per nominativo. */
  replaceCollaboratoriMese(
    mese: string,
    righe: (Partial<AmmCollaboratore> & { nominativo: string; totale: number; quote: AmmQuota[] })[]
  ): { inserite: number; sostituite: number } {
    if (!/^\d{4}-\d{2}$/.test(mese)) throw Object.assign(new Error("Mese non valido"), { status: 400 })
    const d = load()
    const prev = d.collaboratori.filter((c) => c.mese === mese)
    const prevQuote = new Map(prev.map((c) => [c.nominativo.trim().toLowerCase(), c.quote]))
    d.collaboratori = d.collaboratori.filter((c) => c.mese !== mese)
    save(d)
    let inserite = 0
    for (const raw of righe) {
      const nominativo = String(raw.nominativo ?? "").trim()
      const key = nominativo.toLowerCase()
      this.upsertCollaboratore({
        ...raw,
        nominativo,
        mese,
        quote: prevQuote.get(key) ?? raw.quote,
      })
      inserite += 1
    }
    return { inserite, sostituite: prev.length }
  },
  listRimanenze(anno: number): AmmCollabRimanenza[] {
    return load().collaboratoriRimanenze.filter((r) => r.anno === anno)
  },
  setRimanenzaCollaboratore(body: {
    nominativo: string
    anno: number
    importo: number
    user: string
  }): AmmCollabRimanenza | null {
    const nominativo = body.nominativo.trim()
    const anno = Number(body.anno)
    const importo = Math.round((Number(String(body.importo).replace(",", ".")) || 0) * 100) / 100
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    if (!Number.isFinite(anno) || anno < 1990 || anno > 2100) {
      throw Object.assign(new Error("Anno non valido"), { status: 400 })
    }
    if (!Number.isFinite(importo) || importo < 0) throw Object.assign(new Error("Importo non valido"), { status: 400 })
    const d = load()
    const key = nominativo.toLowerCase()
    const prev = d.collaboratoriRimanenze.find((r) => r.nominativo.trim().toLowerCase() === key && r.anno === anno)
    d.collaboratoriRimanenze = d.collaboratoriRimanenze.filter(
      (r) => !(r.nominativo.trim().toLowerCase() === key && r.anno === anno)
    )
    const row: AmmCollabRimanenza | null =
      importo > 0
        ? {
            nominativo: prev?.nominativo ?? nominativo,
            anno,
            importo,
            updatedAt: nowIso(),
            modificatoDa: body.user.trim() || undefined,
          }
        : null
    if (row) d.collaboratoriRimanenze.push(row)
    const audit: AmmCollabAudit = {
      id: randomUUID(),
      at: nowIso(),
      user: body.user.trim() || "sconosciuto",
      nominativo,
      mese: String(anno),
      da: prev?.importo ?? null,
      a: row?.importo ?? 0,
      azione: "importo",
    }
    d.collaboratoriAudit = [audit, ...d.collaboratoriAudit].slice(0, 400)
    save(d)
    return row
  },
  listAltreAziende(anno: number): AmmCollabAltraAzienda[] {
    return load()
      .collaboratoriAltreAziende.filter((r) => r.anno === anno)
      .slice()
      .sort((a, b) => a.nominativo.localeCompare(b.nominativo, "it") || a.azienda.localeCompare(b.azienda, "it"))
  },
  listAltreAziendeDi(nominativo: string, anno: number): AmmCollabAltraAzienda[] {
    return this.listAltreAziende(anno).filter((r) => stessoNominativo(r.nominativo, nominativo))
  },
  getAltraAzienda(id: string): AmmCollabAltraAzienda | undefined {
    const key = String(id ?? "").trim()
    if (!key) return undefined
    return load().collaboratoriAltreAziende.find((r) => r.id === key)
  },
  upsertAltraAzienda(body: {
    id?: string
    nominativo: string
    anno: number
    azienda: string
    importo: number
    user: string
  }): AmmCollabAltraAzienda {
    const nominativo = body.nominativo.trim()
    const azienda = String(body.azienda ?? "").trim().slice(0, 80)
    const anno = Number(body.anno)
    const importo = Math.round((Number(String(body.importo).replace(",", ".")) || 0) * 100) / 100
    if (!nominativo) throw Object.assign(new Error("Nominativo obbligatorio"), { status: 400 })
    if (!azienda) throw Object.assign(new Error("Indica l’azienda"), { status: 400 })
    if (!Number.isFinite(anno) || anno < 1990 || anno > 2100) {
      throw Object.assign(new Error("Anno non valido"), { status: 400 })
    }
    if (!Number.isFinite(importo) || importo < 0 || importo > 200000) {
      throw Object.assign(new Error("Importo non valido"), { status: 400 })
    }
    const d = load()
    const id = String(body.id ?? "").trim()
    const sameId = id ? d.collaboratoriAltreAziende.find((r) => r.id === id) : undefined
    if (id && !sameId) throw Object.assign(new Error("Voce non trovata"), { status: 404 })
    const sameAzienda = d.collaboratoriAltreAziende.find(
      (r) =>
        r.anno === anno &&
        stessoNominativo(r.nominativo, nominativo) &&
        normalizzaNominativo(r.azienda) === normalizzaNominativo(azienda) &&
        r.id !== sameId?.id
    )
    const prev = sameId ?? sameAzienda
    const row: AmmCollabAltraAzienda = {
      id: prev?.id ?? randomUUID(),
      nominativo: prev?.nominativo ?? nominativo,
      anno,
      azienda,
      importo,
      updatedAt: nowIso(),
      modificatoDa: body.user.trim() || undefined,
    }
    d.collaboratoriAltreAziende = d.collaboratoriAltreAziende.filter((r) => r.id !== row.id)
    if (importo > 0) d.collaboratoriAltreAziende.push(row)
    const audit: AmmCollabAudit = {
      id: randomUUID(),
      at: nowIso(),
      user: body.user.trim() || "sconosciuto",
      nominativo: row.nominativo,
      mese: `${anno} · ${azienda}`,
      da: prev?.importo ?? null,
      a: importo > 0 ? importo : 0,
      azione: importo > 0 ? (prev ? "importo" : "aggiunto") : "eliminato",
    }
    d.collaboratoriAudit = [audit, ...d.collaboratoriAudit].slice(0, 400)
    save(d)
    return row
  },
  deleteAltraAzienda(id: string, user: string): AmmCollabAltraAzienda {
    const key = String(id ?? "").trim()
    const d = load()
    const prev = d.collaboratoriAltreAziende.find((r) => r.id === key)
    if (!prev) throw Object.assign(new Error("Voce non trovata"), { status: 404 })
    d.collaboratoriAltreAziende = d.collaboratoriAltreAziende.filter((r) => r.id !== key)
    const audit: AmmCollabAudit = {
      id: randomUUID(),
      at: nowIso(),
      user: user.trim() || "sconosciuto",
      nominativo: prev.nominativo,
      mese: `${prev.anno} · ${prev.azienda}`,
      da: prev.importo,
      a: 0,
      azione: "eliminato",
    }
    d.collaboratoriAudit = [audit, ...d.collaboratoriAudit].slice(0, 400)
    save(d)
    return prev
  },
  /**
   * Carichi l’Excel: quel mese viene sostituito per intero e memorizzato.
   * Il file non si rilegge più. Poi modifiche e aggiunte restano finché non ricarichi.
   */
  importCollaboratoriReport(
    anno: number,
    righe: { nominativo: string; mese: string; totale: number; tipo?: AmmCollabTipo }[],
    user: string,
    rimanenze: { nominativo: string; importo: number }[] = [],
    opts?: { aggiornaRimanenze?: boolean }
  ): { inserite: number; sostituite: number; nPersone: number; rimosse: number } {
    if (!Number.isFinite(anno) || anno < 1990 || anno > 2100) {
      throw Object.assign(new Error("Anno non valido"), { status: 400 })
    }
    const prefix = `${anno}-`
    const mesiFile = [
      ...new Set(
        righe
          .map((r) => String(r.mese ?? "").slice(0, 7))
          .filter((m) => /^\d{4}-\d{2}$/.test(m) && m.startsWith(prefix))
      ),
    ]
    if (!mesiFile.length) {
      throw Object.assign(new Error("Nessun mese valido da importare"), { status: 400 })
    }
    const d = load()
    const nomeMap = new Map<string, AmmCollaboratore>()
    const quoteMap = new Map<string, AmmQuota[]>()
    for (const c of d.collaboratori) {
      const nk = normalizzaNominativo(c.nominativo)
      if (nk && !nomeMap.has(nk)) nomeMap.set(nk, c)
      if (c.mese.startsWith(prefix) && nk) quoteMap.set(nk, c.quote)
    }
    const prevMese = d.collaboratori.filter((c) => mesiFile.includes(c.mese))
    d.collaboratori = d.collaboratori.filter((c) => !mesiFile.includes(c.mese))
    const persone = new Set<string>()
    const byKey = new Map<string, AmmCollaboratore>()
    const at = nowIso()
    const chi = user.trim() || undefined
    for (const raw of righe) {
      const nomeFile = String(raw.nominativo ?? "").trim()
      const mese = String(raw.mese ?? "").slice(0, 7)
      const totale = Number(String(raw.totale ?? "").replace(",", "."))
      if (!nomeFile || !/^\d{4}-\d{2}$/.test(mese) || !mesiFile.includes(mese)) continue
      if (!Number.isFinite(totale) || totale <= 0) continue
      const hit = trovaPerNominativo(nomeMap, nomeFile)
      const nominativo = hit?.nominativo?.trim() || nomeFile
      const keyNome = normalizzaNominativo(nominativo)
      persone.add(keyNome)
      const tipo: AmmCollabTipo =
        raw.tipo === "gestionale" || hit?.tipo === "gestionale" ? "gestionale" : "sportivo"
      const quoteRaw =
        quoteMap.get(keyNome) ??
        trovaPerNominativo(quoteMap, nomeFile) ??
        [{ repartoId: tipo === "gestionale" ? "amministrazione-uffici" : "personale-condiviso", percentuale: 100 }]
      const quote = normalizeQuoteList(quoteRaw)
      const rowKey = `${keyNome}|${mese}`
      const prevNew = byKey.get(rowKey)
      byKey.set(rowKey, {
        id: prevNew?.id ?? randomUUID(),
        nominativo,
        mese,
        descrizione: "",
        totale: Math.round(totale * 100) / 100,
        tipo,
        quote: quoteValide(quote)
          ? quote
          : [{ repartoId: tipo === "gestionale" ? "amministrazione-uffici" : "personale-condiviso", percentuale: 100 }],
        origine: "excel",
        modificatoDa: chi,
        createdAt: prevNew?.createdAt ?? at,
        updatedAt: at,
      })
    }
    d.collaboratori.push(...byKey.values())
    if (opts?.aggiornaRimanenze !== false) {
      const rimKeep = d.collaboratoriRimanenze.filter((r) => r.anno !== anno)
      const rimNew: typeof d.collaboratoriRimanenze = []
      for (const raw of rimanenze) {
        const nomeFile = String(raw.nominativo ?? "").trim()
        const importo = Math.round((Number(raw.importo) || 0) * 100) / 100
        if (!nomeFile || importo <= 0) continue
        const hit = trovaPerNominativo(nomeMap, nomeFile)
        const nominativo = hit?.nominativo?.trim() || nomeFile
        persone.add(normalizzaNominativo(nominativo))
        rimNew.push({
          nominativo,
          anno,
          importo,
          updatedAt: at,
          modificatoDa: chi,
        })
      }
      d.collaboratoriRimanenze = [...rimKeep, ...rimNew]
    }
    const inserite = byKey.size
    const sostituite = prevMese.length
    const audit: AmmCollabAudit = {
      id: randomUUID(),
      at,
      user: chi || "sconosciuto",
      nominativo: "Import Excel",
      mese: mesiFile.join(", "),
      da: sostituite,
      a: inserite,
      azione: "importo",
    }
    d.collaboratoriAudit = [audit, ...d.collaboratoriAudit].slice(0, 400)
    save(d)
    this.collapseCollaboratoriDuplicati()
    return { inserite, sostituite, nPersone: persone.size, rimosse: Math.max(0, sostituite - inserite) }
  },
}
