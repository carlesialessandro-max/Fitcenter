import { Request, Response } from "express"
import * as gestionaleSql from "../services/gestionale-sql.js"
import { getMockDashboardStats } from "../data/mock-gestionale.js"
import { store as leadsStore } from "../store/leads.js"
import { budgetStore } from "../store/budget.js"
import * as budgetPerConsulente from "../store/budget-per-consulente.js"
import * as budgetIncentivi from "../store/budget-incentivi.js"
import { store as chiamateStore } from "../store/chiamate.js"
import * as abbonamentiFollowUpStore from "../store/abbonamenti-follow-up.js"
import { insertCrmRinnovo } from "../services/crm-rinnovo.js"
import * as convalidazioniStore from "../store/convalidazioni-giorni.js"
import { store as oreLavorateStore } from "../store/ore-lavorate.js"
import { getOperatoreConsulenteNome, getScopedUser, canVedereTotaliCentro } from "../middleware/auth.js"
import { syncCrmTelefonateToStore } from "../services/sync-crm-chiamate.js"
import {
  bumpMetaVersion,
  cacheGet,
  cacheGetAllowExpired,
  cacheSet,
  getBudgetDepSig,
  getDepSig,
  baseAsOfDateKey,
  isTodayCacheAsOf,
} from "../services/persistent-cache.js"
import { rowToCliente, rowToAbbonamento } from "../data/map-sql-to-types.js"
import type {
  Cliente,
  Abbonamento,
  DashboardStats,
  DettaglioBlocco,
  DettaglioConsulente,
  DettaglioMeseResponse,
} from "../types/gestionale.js"
import {
  addSmshostingEmailBlacklist,
  saveCampagnaLanding,
  saveCampagnaLocandina,
  sendCampagnaEmails,
} from "../services/smshosting-email.js"
import { isSmtpConfigured } from "../services/mailer.js"
import { composeSmsText, SMS_MAX_CHARS } from "../lib/sms-campagne.js"
import { sendSms, isSmsConfigured, isSmsSandboxMode } from "../services/sms.js"
import { attiviInviiStore, type AttiviInvioRecipient } from "../store/attivi-invii.js"
import { mailBlacklistStore } from "../store/mail-blacklist.js"
import { campagneMailBody, firstHttpUrl } from "../lib/mail-campagne.js"
import { markRinnovato } from "../lib/mark-rinnovato.js"
import { inferSessoDaNome } from "../services/lp-istruttore-sesso.js"
import { matchesIncentivoLinea, type IncentivoLineaKind } from "../lib/incentivi-linee.js"

export { markRinnovato }

/** Budget mensile: solo valori salvati (somma consulenti o snapshot totale). */
function getBudgetListForYear(anno: number): { anno: number; mese: number; budget: number; vendite?: number }[] {
  return Array.from({ length: 12 }, (_, i) => {
    const mese = i + 1
    let budget = budgetPerConsulente.getTotaleMese(anno, mese)
    if (budget <= 0) {
      const snap = budgetStore.get(anno, mese)
      if (typeof snap === "number" && snap > 0) budget = snap
    }
    return { anno, mese, budget }
  })
}

/** Etichetta ufficiale Carmen / Serena / Ombretta se il nominativo coincide. */
function budgetLabelForConsulente(nome: string | undefined): string | undefined {
  const want = (nome ?? "").trim()
  if (!want) return undefined
  const labels = budgetPerConsulente.getConsulentiLabels()
  const exact = labels.find((l) => l.toLowerCase() === want.toLowerCase())
  if (exact) return exact
  return labels.find((l) => consulenteNomeMatch(l, want))
}

/** Budget dei 12 mesi: totale centro, oppure solo quello della consulente (mai il generale). */
function getBudgetListForYearScoped(
  anno: number,
  consulente?: string
): { anno: number; mese: number; budget: number; vendite?: number }[] {
  if (!consulente?.trim()) return getBudgetListForYear(anno)
  const label = budgetLabelForConsulente(consulente) ?? consulente.trim()
  return Array.from({ length: 12 }, (_, i) => {
    const mese = i + 1
    return { anno, mese, budget: budgetConsulenteSalvato(anno, mese, label) }
  })
}

function persistBudgetMeseSnapshot(anno: number, mese: number): void {
  const totale = budgetPerConsulente.getTotaleMese(anno, mese)
  if (totale > 0) budgetStore.set(anno, mese, totale)
}

function budgetConsulenteSalvato(anno: number, mese: number, label: string): number {
  return budgetPerConsulente.getSaved(anno, mese, label) ?? 0
}

/**
 * Parti data (anno, mese, giorno) per allineare i totali a SQL.
 * Default: UTC (il driver mssql spesso restituisce Date in UTC).
 * Se GESTIONALE_DATE_LOCALE=true: usa ora locale del server (prova se i totali con UTC non coincidono).
 */
function toDateParts(d: Date): { year: number; month: number; day: number } {
  const useLocal = process.env.GESTIONALE_DATE_LOCALE === "true"
  return {
    year: useLocal ? d.getFullYear() : d.getUTCFullYear(),
    month: (useLocal ? d.getMonth() : d.getUTCMonth()) + 1,
    day: useLocal ? d.getDate() : d.getUTCDate(),
  }
}

function parseAsOf(req: Request): { date: Date; key: string } {
  const raw = String(req.query.asOf ?? "").trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (m) {
    const year = Number(m[1])
    const month = Number(m[2])
    const day = Number(m[3])
    const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
    const p = toDateParts(dt)
    const key = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31 && !Number.isNaN(dt.getTime())) {
      return { date: dt, key }
    }
  }
  const dt = new Date()
  const p = toDateParts(dt)
  const key = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`
  return { date: dt, key }
}

function parseIntParam(v: unknown, min: number, max: number): number | null {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  const x = Math.floor(n)
  if (x < min) return min
  if (x > max) return max
  return x
}

/** Importo e data da riga MovimentiVenduto (nomi colonne comuni). */
function movimentoAmount(row: Record<string, unknown>): number {
  const v = row.Importo ?? row.Totale ?? row.ImportoVendita ?? row.Ammontare ?? row.Prezzo ?? 0
  return Number(v) || 0
}
function movimentoDate(row: Record<string, unknown>): Date | null {
  const d = row.Data ?? row.DataOperazione ?? row.DataVendita ?? row.DataMovimento
  if (d == null) return null
  const t = new Date(d as string | Date)
  return Number.isNaN(t.getTime()) ? null : t
}

/** Solo importi positivi: le vendite di abbonamenti non hanno segno negativo. */
function movimentoCountAsSale(row: Record<string, unknown>): boolean {
  return movimentoAmount(row) > 0
}

/** Fallback ID. Ombretta: 312,352,73 (dati in view sotto più nomi); totale mese con MAX per IDIscrizione. */
const CONSULENTE_NOME_TO_ID: Record<string, string> = {
  "carmen severino": process.env.CONSULENTE_ID_CARMEN ?? "336",
  "serena del prete": process.env.CONSULENTE_ID_SERENA ?? "348",
  "ombretta zenoni": process.env.CONSULENTE_ID_OMBRETTA ?? "312,352,73",
}

/** Consulenti pagina andamento bambini (tutti tranne Carmen/Serena/Ombretta). Override: CONSULENTI_BAMBINI. */
async function consulentiBambiniLabels(): Promise<string[]> {
  const raw = (process.env.CONSULENTI_BAMBINI ?? "").trim()
  const fromEnv = raw
    ? raw.split(",").map((s) => s.trim()).filter(Boolean)
    : []
  if (fromEnv.length) return fromEnv
  try {
    const fromDb = await gestionaleSql.getConsulentiNomiBambini()
    if (fromDb.length) return fromDb
  } catch {
    /* fallback */
  }
  return ["Irene Carlesi", "Elisa Garisi", "Victoria", "Alba Salata", "Tommaso", "Simona Chiti"]
}

/** Converte stringa data (YYYY-MM-DD o DD/MM/YYYY) in timestamp per confronti. */
function parseDateToTime(s: string): number {
  if (!s || !s.trim()) return 0
  const t = s.trim()
  const iso = /^\d{4}-\d{2}-\d{2}/.test(t)
  if (iso) return new Date(t).getTime()
  const it = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  if (it) return new Date(+it[3], +it[2] - 1, +it[1]).getTime()
  const d = new Date(t).getTime()
  return Number.isNaN(d) ? 0 : d
}

/** Cartella VARIE del gestionale e tutte le sottocategorie (tesseramenti, GYMPAY, BeActive, …). */
function isCartellaVarieAbb(a: Abbonamento): boolean {
  const blob = `${a.macroCategoriaDescrizione ?? ""} ${a.categoriaAbbonamentoDescrizione ?? ""} ${a.abbonamentoDescrizione ?? ""} ${a.pianoNome ?? ""}`
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
  const compact = blob.replace(/[.\-_\s+]/g, "")
  return (
    blob.includes("VARIE") ||
    blob.includes("GYMPAY") ||
    compact.includes("BEACTIVE") ||
    blob.includes("TESSERAMENT") ||
    blob.includes("SOSPENSIONI AGGIUNT") ||
    blob.includes("ATTIVAZIONE PHON") ||
    blob.includes("QUOTA ASSOCIATIVA") ||
    /\bFITRI\b/.test(blob)
  )
}

/** Allineato a KPI dashboard: esclusione tesseramenti e tutta la cartella VARIE. */
function isTesseramentoAbbForKpi(a: Abbonamento): boolean {
  return (
    a.isTesseramento === true ||
    isCartellaVarieAbb(a) ||
    (a.prezzo != null && Number(a.prezzo) === 39) ||
    (a.pianoNome ?? "").toLowerCase().includes("tesserament") ||
    ((a.pianoNome ?? "").toLowerCase().includes("asi") && (a.pianoNome ?? "").toLowerCase().includes("isc"))
  )
}

/**
 * Esclusioni macro/categoria per pagina Abbonamenti, report vendite consulenti, ecc.
 * Non si applica al KPI «abbonamenti attivi» né alla pagina analisi attivi (lì: solo tesseramenti).
 */
const EXCLUDE_MACRO_VENDITE_LISTE = new Set(["DANZA"])
// Non escludere "SCUOLA NUOTO": include anche vendite come "AGONISMO MASTER" e lezioni private adulti.
const EXCLUDE_CAT_DESC_VENDITE_LISTE = new Set(["ACQUATICITA", "CAMPUS SPORTIVI"])

function normalizeVenditeListeKey(s: string | undefined) {
  return (s ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/'/g, "'")
}

function isEsclusoVenditeListe(a: {
  macroCategoriaDescrizione?: string
  categoriaAbbonamentoDescrizione?: string
}) {
  const macro = normalizeVenditeListeKey(a.macroCategoriaDescrizione)
  const cat = normalizeVenditeListeKey(a.categoriaAbbonamentoDescrizione)
  return (
    (Boolean(macro) && EXCLUDE_MACRO_VENDITE_LISTE.has(macro)) ||
    (Boolean(cat) && EXCLUDE_CAT_DESC_VENDITE_LISTE.has(cat))
  )
}

function attiviAbbBlob(a: Abbonamento): string {
  return normalizeAttiviBlob(
    `${a.macroCategoriaDescrizione ?? ""} ${a.categoriaAbbonamentoDescrizione ?? ""} ${a.abbonamentoDescrizione ?? ""} ${a.pianoNome ?? ""}`
  )
}

/** Abbonamenti dipendenti / staff: esclusi da KPI attivi, analisi e messaggi. */
function isAbbonamentoStaff(a: Abbonamento): boolean {
  const blob = attiviAbbBlob(a)
  return blob.includes("ABBONAMENTI STAFF") || /\bSTAFF\b/.test(blob)
}

/** Pacchetti personal trainer: non sono abbonamenti palestra/piscina, esclusi dal KPI attivi. */
function isAbbonamentoPersonalTrainer(a: Abbonamento): boolean {
  const blob = attiviAbbBlob(a)
  return blob.includes("PERSONAL TRAINER") || blob.includes("PERSONAL TRAINING")
}

function abbonamentoGiornoKey(raw: string | undefined): string | null {
  const s = String(raw ?? "").trim()
  const iso = s.slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso
  const it = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s)
  if (!it) return null
  return `${it[3]}-${String(Number(it[2])).padStart(2, "0")}-${String(Number(it[1])).padStart(2, "0")}`
}

/** Abbonamenti attivi: validi alla data di riferimento (calendario, senza timezone), senza tesseramenti, staff né personal trainer. */
function filterAbbonamentiAttiviForKpi(abbonamenti: Abbonamento[], referenceDate: Date): Abbonamento[] {
  const oggi = toDateParts(referenceDate)
  const asOfKey = `${oggi.year}-${pad2(oggi.month)}-${pad2(oggi.day)}`
  return abbonamenti.filter((a) => {
    if (isTesseramentoAbbForKpi(a) || isAbbonamentoStaff(a) || isAbbonamentoPersonalTrainer(a)) return false
    const ini = abbonamentoGiornoKey(a.dataInizio)
    const fine = abbonamentoGiornoKey(a.dataFine)
    if (!ini || !fine) return false
    return asOfKey >= ini && asOfKey <= fine
  })
}

function attiviCategoriaLabel(a: Abbonamento): string {
  return (a.categoriaAbbonamentoDescrizione ?? a.macroCategoriaDescrizione ?? a.categoria ?? "ALTRO").toString().trim() || "ALTRO"
}

function normalizeAttiviCategoria(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

const ADULTI_CATEGORIA_ESCLUSE = new Set([
  "QUOTE DANZA",
  "DANZA ADULTI",
  "DANZA BAMBINI",
  "PROFESSIONALE",
  "INVITO",
  "ABBONAMENTI STAFF",
  "TESSERAMENTI",
  "GYMPAY",
  "BEACTIVE",
  "VARIE",
])

function isAdultiCategoriaEsclusa(a: Abbonamento): boolean {
  const n = normalizeAttiviCategoria(attiviCategoriaLabel(a))
  const macro = normalizeAttiviCategoria(a.macroCategoriaDescrizione ?? "")
  return (
    ADULTI_CATEGORIA_ESCLUSE.has(n) ||
    ADULTI_CATEGORIA_ESCLUSE.has(macro) ||
    n.includes("STAFF") ||
    macro.includes("STAFF") ||
    isAbbonamentoStaff(a)
  )
}

function consulenteNomeMatch(got: string | undefined, want: string): boolean {
  const g = normalizeAttiviCategoria(got ?? "")
  const w = normalizeAttiviCategoria(want)
  if (!g || !w) return false
  if (g === w) return true
  const wParts = w.split(" ").filter((p) => p.length >= 3)
  const gParts = g.split(" ").filter((p) => p.length >= 3)
  if (wParts.length >= 2 && wParts.every((p) => g.includes(p))) return true
  if (gParts.length === 1 && wParts.includes(gParts[0]!)) return true
  if (wParts.length === 1 && g.includes(wParts[0]!)) return true
  return false
}

function filterAbbonamentiDelConsulente(list: Abbonamento[], consulenteNome: string | undefined): Abbonamento[] {
  const want = (consulenteNome ?? "").trim()
  if (!want) return list
  return list.filter((a) => consulenteNomeMatch(a.consulenteNome, want))
}

function isArchivioProdottiVecchi(macro: string, cat: string, blob: string): boolean {
  if (macro.startsWith("Z_") || macro.startsWith("Z ") || macro.includes("FITNESS_OLD") || macro.includes("FITNESS OLD")) return true
  if (cat.includes("FITNESS_OLD") || cat.includes("FITNESS OLD")) return true
  if (blob.includes("CO-MARKETING") || blob.includes("CO MARKETING")) return true
  if (blob.includes("TRIATHLON")) return true
  if (blob.includes("ACQUA OPEN")) return true
  return false
}

/**
 * Adulti = solo cartelle spuntate in gestionale (GOLD, RINNOVI, GYM, nuoto libero,
 * pacchetti corsi, scuola nuoto adulti, rossi/verdi, agonismo master, private adulti).
 * Fuori: danza, kids, promozioni, PT, spa, FITNESS_old e prodotti archiviati.
 */
function isAbbonamentoAdultiListino(a: Abbonamento): boolean {
  if (isTesseramentoAbbForKpi(a) || isAbbonamentoStaff(a) || isAbbonamentoPersonalTrainer(a) || isAdultiCategoriaEsclusa(a)) {
    return false
  }
  const macro = normalizeAttiviCategoria(a.macroCategoriaDescrizione ?? "")
  const cat = normalizeAttiviCategoria(a.categoriaAbbonamentoDescrizione ?? "")
  const piano = normalizeAttiviCategoria(`${a.pianoNome ?? ""} ${a.abbonamentoDescrizione ?? ""}`)
  const blob = `${macro} ${cat} ${piano}`
  if (isArchivioProdottiVecchi(macro, cat, blob)) return false
  if (macro.includes("DANZA") || cat.includes("DANZA") || blob.includes("DANZA")) return false
  if (macro.includes("EVENTI") || macro.includes("VARIE") || macro.includes("PROMOZION")) return false
  if (cat.includes("MAMME FIT") || cat.includes("PISCINA ESTERNA") || cat.includes("ESTATE") || cat.includes("INVITO")) return false
  if (blob.includes("ACQUATIC") || blob.includes("CAMPUS") || blob.includes("JUJITSU") || blob.includes("GESTANTI")) return false
  if (blob.includes("AGONISMO CATEGORIE") || blob.includes("PRIVATE BAMBINI") || blob.includes("PRIVATE SPECIAL COPPIA")) return false
  if (blob.includes("POLE DANCE") || blob.includes("PERCORSO SPA") || blob.includes("ABBIGLIAMENTO")) return false
  if (blob.includes("SCUOLA NUOTO") && !blob.includes("ADULT")) return false
  if (macro.includes("GOLD") || macro === "RINNOVI" || macro.startsWith("RINNOVI ")) return true
  if (macro.includes("RINNOVO AUTOMATIC")) return true
  if (cat.includes("GYM") && !cat.includes("GYMPAY")) return true
  if (blob.includes("NUOTO LIBERO") || blob.includes("PACCHETTI CORSI")) return true
  if (blob.includes("SCUOLA NUOTO") && blob.includes("ADULT")) return true
  if (cat.includes("ROSSI") && cat.includes("ORARIO LIBERO")) return true
  if (cat.includes("VERDI") && cat.includes("ORARIO RIDOTTO")) return true
  if (blob.includes("AGONISMO MASTER") || blob.includes("PRIVATE ADULTI")) return true
  if (/\bOPEN\b/.test(blob) || blob.includes("SMILE")) return true
  return false
}

function dedupBambiniByClienteId(rows: Abbonamento[]): Abbonamento[] {
  const byCliente = new Map<string, Abbonamento>()
  for (const a of rows) {
    const id = String(a.clienteId ?? "").trim()
    if (!id) continue
    const prev = byCliente.get(id)
    if (!prev) {
      byCliente.set(id, a)
      continue
    }
    const dPrev = inferDurataMesiAbb(prev)
    const dNext = inferDurataMesiAbb(a)
    if (dPrev == null && dNext != null) {
      byCliente.set(id, a)
      continue
    }
    if (dNext != null && (dPrev == null || dNext > dPrev)) {
      byCliente.set(id, a)
    }
  }
  return Array.from(byCliente.values())
}

/** Stessa segmentazione della pagina Attivi: listino adulti spuntato; con consulente 1 cliente = 1 (come il gestionale). */
function segmentaAttiviComePaginaAttivi(attivi: Abbonamento[], soloAdulti: boolean): Abbonamento[] {
  const adulti = attivi.filter((a) => isAbbonamentoAdultiListino(a))
  if (soloAdulti) return dedupBambiniByClienteId(adulti)
  const bambini = dedupBambiniByClienteId(attivi.filter((a) => isAbbonamentoBambini(a) && !isAbbonamentoAdultiListino(a)))
  return [...adulti, ...bambini]
}

function inferDurataMesiAbb(a: Abbonamento): number | null {
  const d = a.durataMesi
  if (d != null && d >= 1 && d <= 120) return d
  const p = `${a.pianoNome ?? ""} ${a.abbonamentoDescrizione ?? ""} ${a.categoriaAbbonamentoDescrizione ?? ""}`.toUpperCase()
  if (/\bANNUAL/.test(p)) return 12
  if (/SEMESTR/.test(p)) return 6
  if (/TRIMESTR/.test(p)) return 3
  if (/MENSILE|\b1\s*MESE\b/.test(p)) return 1
  if (/BIENNAL/.test(p)) return 24
  return null
}

function bucketDurataLabel(m: number | null): string {
  if (m == null) return "Durata non nota"
  if (m <= 1) return "1 mese"
  if (m <= 3) return "2–3 mesi"
  if (m <= 6) return "4–6 mesi"
  if (m <= 12) return "7–12 mesi"
  return "Oltre 12 mesi"
}

function attiviClassificazioneBlob(a: Abbonamento): string {
  return `${a.macroCategoriaDescrizione ?? ""} ${a.categoriaAbbonamentoDescrizione ?? ""} ${a.pianoNome ?? ""} ${a.abbonamentoDescrizione ?? ""}`
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
}

/**
 * Adulti vs bambini dal tipo di abbonamento, non dall’età.
 * Scuola nuoto / acquaticità / corsi bambini = bambini; GYM, SMILE, OPEN, ecc. restano adulti anche se il cliente è minorenne.
 */
/** Scaduti bambini = solo voci spuntate (acquaticità, agonismo categorie, scuola nuoto bambini, private bambini). */
function isAbbonamentoBambiniListino(a: Abbonamento): boolean {
  if (isAbbonamentoAdultiListino(a)) return false
  const macro = normalizeAttiviCategoria(a.macroCategoriaDescrizione ?? "")
  const cat = normalizeAttiviCategoria(a.categoriaAbbonamentoDescrizione ?? "")
  const piano = normalizeAttiviCategoria(`${a.pianoNome ?? ""} ${a.abbonamentoDescrizione ?? ""}`)
  const blob = `${macro} ${cat} ${piano}`
  if (isArchivioProdottiVecchi(macro, cat, blob)) return false
  if (blob.includes("DANZA") || blob.includes("TESSERAMENT") || blob.includes("ABBIGLIAMENTO")) return false
  if (blob.includes("CAMPUS") || blob.includes("JUJITSU") || blob.includes("GESTANTI")) return false
  if (blob.includes("COMPLEANN") || blob.includes("ACCONTO") || blob.includes("PREVENDITA")) return false
  if (blob.includes("ESTIVA") || blob.includes("MASTER") || blob.includes("SENIOR")) return false
  if (cat === "AQ" || piano === "AQ") return false
  if (blob.includes("ACQUATICIT")) return true
  if (blob.includes("AGONISMO CATEGORIE")) return true
  if (blob.includes("AGONISMO") && !blob.includes("ABBIGLIAMENTO")) return true
  if (blob.includes("PRIVATE BAMBINI")) return true
  if (blob.includes("BAMBIN") && !blob.includes("ADULT")) return true
  if (blob.includes("SCUOLA NUOTO") && blob.includes("BAMBIN")) return true
  return false
}

function isAbbonamentoBambini(a: Abbonamento): boolean {
  const text = attiviClassificazioneBlob(a)
  if (/\bNUOTO ADULTI\b/.test(text)) return false
  // Agonismo master/senior = nuoto adulti, non scuola nuoto.
  if (/\bAGONISMO\b/.test(text) && /\b(MASTER|SENIOR)\b/.test(text)) return false
  if (/\bDANZA\b/.test(text) || /\bGIOCODANZA\b/.test(text) || /\bTEATRO\b/.test(text)) return false
  return (
    /SCUOLA\s*NUOTO/.test(text) ||
    /AGONISMO\s*CATEGORIE/.test(text) ||
    /ACQUATICIT/.test(text) ||
    /\bBAMBIN[IO]\b/.test(text) ||
    /\bBIMB[IO]\b/.test(text) ||
    /\bKIDS\b/.test(text) ||
    /\bMINI\b/.test(text) ||
    /GIOVANISSIM/.test(text) ||
    /ESORDIEN/.test(text) ||
    /PREAGONISMO/.test(text) ||
    /PROPAGANDA/.test(text) ||
    /RAGAZZ/.test(text) ||
    /\bU(6|8|10|12|14)\b/.test(text) ||
    /PICCOLI/.test(text) ||
    (/\bAGONISMO\b/.test(text) && !/\b(MASTER|SENIOR)\b/.test(text))
  )
}

/** Se consulente (nome) è passato, risolve ID venditore (da DB o fallback env). */
async function resolveConsultantId(consulente: string | undefined): Promise<string | undefined> {
  if (!consulente?.trim()) return undefined
  const nome = consulente.trim()
  const key = nome.toLowerCase()
  // Preferisci mapping deterministico (env/fallback) per evitare fuzzy-match sulla view
  // che può includere ID di altri venditori e gonfiare i totali.
  const fixed = CONSULENTE_NOME_TO_ID[key]
  if (fixed) return fixed
  const id = await gestionaleSql.getConsultantIdUtente(nome)
  if (id) return id
  return undefined
}

/** Solo admin e l'operatore con vedeTotaliCentro vedono i totali del centro. Gli altri restano sul proprio nominativo. */
function getVenditeConsulenteScope(req: Request): string | undefined {
  const u = getScopedUser(req)
  if (canVedereTotaliCentro(u)) {
    const q = String(req.query.consulente ?? "").trim()
    return q || undefined
  }
  return getOperatoreConsulenteNome(req) ?? undefined
}

function cacheScope(req: Request): string {
  const u = getScopedUser(req)
  if (u.role === "admin") return "admin"
  const nome = u.consulenteNome ?? u.nome ?? u.username
  return `operatore:${nome}`
}

const HISTORICAL_TTL_MS = Number(process.env.HISTORICAL_TTL_MS ?? 10 * 365 * 24 * 60 * 60 * 1000) // ~10 anni

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function getTodayKey(): string {
  const nowParts = toDateParts(new Date())
  return `${nowParts.year}-${pad2(nowParts.month)}-${pad2(nowParts.day)}`
}

function parseYmdKey(key: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

function lastDayOfMonthKey(year: number, month: number): string {
  const last = new Date(Date.UTC(year, month, 0, 12, 0, 0)).getUTCDate()
  return `${year}-${pad2(month)}-${pad2(last)}`
}

function isPastCalendarMonth(anno: number, mese: number): boolean {
  const t = parseYmdKey(getTodayKey())
  if (!t) return false
  return anno < t.year || (anno === t.year && mese < t.month)
}

/** Versione cache dashboard/dettaglio. Al cambio, si serve subito la versione precedente e si ricalcola in sottofondo. */
const DASHBOARD_CACHE_V = "budget-consulente-13"
const DASHBOARD_CACHE_V_PREV = [] as const

function dashboardCacheParams(consulente: string | undefined, v: string = DASHBOARD_CACHE_V) {
  return { consulente: consulente ?? null, v }
}

/** Per mesi già chiusi, i totali coincidono con l'ultimo giorno (allineato al precompute). */
function cacheAsOfKeyForTotals(asOfKey: string): string {
  if (isAsOfToday(asOfKey)) return asOfKey
  const p = parseYmdKey(asOfKey)
  const t = parseYmdKey(getTodayKey())
  if (!p || !t) return asOfKey
  const pastMonth = p.year < t.year || (p.year === t.year && p.month < t.month)
  if (pastMonth) return lastDayOfMonthKey(p.year, p.month)
  return asOfKey
}

function dettaglioMeseCacheLookup(
  asOfKey: string,
  anno: number,
  mese: number,
  giorno: number,
  consulente: string | undefined
): { cacheAsOf: string; cacheParams: { anno: number; mese: number; giorno: number; consulente: string | null; v?: string } } {
  if (isPastCalendarMonth(anno, mese)) {
    const last = new Date(anno, mese, 0).getDate()
    return {
      cacheAsOf: lastDayOfMonthKey(anno, mese),
        cacheParams: { anno, mese, giorno: last, consulente: consulente ?? null, v: DASHBOARD_CACHE_V },
    }
  }
  return {
    cacheAsOf: isAsOfToday(asOfKey) ? todayHourCacheKey(asOfKey) : cacheAsOfKeyForTotals(asOfKey),
      cacheParams: { anno, mese, giorno, consulente: consulente ?? null, v: DASHBOARD_CACHE_V },
  }
}

function dettaglioAnnoCacheAsOf(anno: number, asOfKey: string): string {
  const t = parseYmdKey(getTodayKey())
  if (!t) return asOfKey
  if (anno < t.year) return `${anno}-12-31`
  if (isAsOfToday(asOfKey)) return todayHourCacheKey(asOfKey)
  return cacheAsOfKeyForTotals(asOfKey)
}

function isAsOfToday(asOfKey: string): boolean {
  return isTodayCacheAsOf(asOfKey, getTodayKey())
}

/** Slot cache «oggi»: 2 minuti (es. 2026-09-21T1214). Override minuti con TODAY_CACHE_SLOT_MS. */
function todayCacheSlotMs(): number {
  const env = Number(process.env.TODAY_CACHE_SLOT_MS)
  if (Number.isFinite(env) && env >= 30_000) return env
  return 2 * 60_000
}

function todaySlotParts(slotOffset = 0): { h: number; min: number } {
  const useLocal = process.env.GESTIONALE_DATE_LOCALE === "true"
  const slotMs = todayCacheSlotMs()
  const d = new Date(Date.now() + slotOffset * slotMs)
  const h = useLocal ? d.getHours() : d.getUTCHours()
  const min = useLocal ? d.getMinutes() : d.getUTCMinutes()
  const step = Math.max(1, Math.round(slotMs / 60_000))
  return { h, min: Math.floor(min / step) * step }
}

function todayHourCacheKey(dateKey: string, slotOffset = 0): string {
  const { h, min } = todaySlotParts(slotOffset)
  return `${baseAsOfDateKey(dateKey)}T${pad2(h)}${pad2(min)}`
}

/** TTL cache oggi: fino alla fine dello slot da 2 minuti (override TODAY_CACHE_TTL_MS, min 30s). */
function getTodayCacheTtlMs(): number {
  const env = Number(process.env.TODAY_CACHE_TTL_MS)
  if (Number.isFinite(env) && env >= 30_000) return env
  const slotMs = todayCacheSlotMs()
  const now = Date.now()
  return Math.max(30_000, slotMs - (now % slotMs))
}

function getCacheTtlMsForAsOf(asOfKey: string, _fallbackMs: number): number {
  return isAsOfToday(asOfKey) ? getTodayCacheTtlMs() : HISTORICAL_TTL_MS
}

/**
 * Per i totali storici (asOf != oggi) vogliamo una cache "definitiva":
 * non deve dipendere da depSig che cambia (budget/chiamate/convalidazioni).
 * Per questo, congeliamo depSig in cache per asOf storici.
 */
function getFrozenDepSig(asOfKey: string, depSig: string): string {
  return isAsOfToday(asOfKey) ? depSig : `frozen:${asOfKey}`
}

function previousDateKey(dateKey: string): string {
  const p = parseYmdKey(baseAsOfDateKey(dateKey))
  if (!p) return dateKey
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day, 12, 0, 0))
  d.setUTCDate(d.getUTCDate() - 1)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function isSameCalendarMonth(a: string, b: string): boolean {
  const pa = parseYmdKey(baseAsOfDateKey(a))
  const pb = parseYmdKey(baseAsOfDateKey(b))
  return !!pa && !!pb && pa.year === pb.year && pa.month === pb.month
}

async function persistTotalsSnapshot(args: {
  name: "data.dashboard" | "data.dettaglio-mese" | "data.dettaglio-anno" | "data.andamento-vendite"
  scope: string
  params: unknown
  asOfKey: string
  cacheAsOf: string
  depSig: string
  ttlMs: number
  value: unknown
}): Promise<void> {
  await cacheSet({
    name: args.name,
    scope: args.scope,
    params: args.params,
    asOf: args.cacheAsOf,
    depSig: args.depSig,
    ttlMs: args.ttlMs,
    value: args.value,
  })
  const dateKey = baseAsOfDateKey(args.asOfKey)
  if (args.cacheAsOf !== dateKey) {
    await cacheSet({
      name: args.name,
      scope: args.scope,
      params: args.params,
      asOf: dateKey,
      depSig: args.depSig,
      ttlMs: isAsOfToday(args.asOfKey) ? args.ttlMs : HISTORICAL_TTL_MS,
      value: args.value,
    })
  }
}

const sqlInflight = new Map<string, Promise<unknown>>()
function shareInflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = sqlInflight.get(key)
  if (existing) return existing as Promise<T>
  const pending = fn().finally(() => {
    if (sqlInflight.get(key) === pending) sqlInflight.delete(key)
  })
  sqlInflight.set(key, pending)
  return pending
}

// Evita che React Query rimanga in loading infinito quando SQL non risponde.
const DASHBOARD_SQL_TIMEOUT_MS = Number(process.env.DASHBOARD_SQL_TIMEOUT_MS ?? 180_000)
const DASHBOARD_ATTIVI_SQL_TIMEOUT_MS = Number(process.env.DASHBOARD_ATTIVI_SQL_TIMEOUT_MS ?? 60_000)
function withDashboardSqlTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error("__FITCENTER_DASHBOARD_SQL_TIMEOUT__")), DASHBOARD_SQL_TIMEOUT_MS)
    ),
  ])
}

/** Stessa fonte della pagina Attivi se c’è la consulente; altrimenti solo non scaduti. Non fa fallire il resto della dashboard. */
async function loadAbbonamentiRowsForDashboardKpi(
  idConsultant: string | undefined,
  asOfKey: string
): Promise<Record<string, unknown>[]> {
  const q = idConsultant
    ? gestionaleSql.queryAbbonamenti(idConsultant)
    : gestionaleSql.queryAbbonamentiPerKpiAttivi(undefined, asOfKey)
  try {
    return await Promise.race([
      q,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("__DASHBOARD_ATTIVI_TIMEOUT__")), DASHBOARD_ATTIVI_SQL_TIMEOUT_MS)
      ),
    ])
  } catch {
    return []
  }
}

function dashboardCacheAsOf(asOfKey: string): string {
  if (isAsOfToday(asOfKey)) return todayHourCacheKey(asOfKey)
  return cacheAsOfKeyForTotals(asOfKey)
}

/** Chiavi cache: per i giorni chiusi la data; per oggi slot + snapshot del giorno. */
function dashboardCacheLookupKeys(asOfKey: string): string[] {
  const dateKey = baseAsOfDateKey(asOfKey)
  if (!isAsOfToday(asOfKey)) return [cacheAsOfKeyForTotals(asOfKey), dateKey]
  return [...new Set([todayHourCacheKey(asOfKey, 0), todayHourCacheKey(asOfKey, -1), dateKey])]
}

async function readDashboardCache(
  scope: string,
  cacheKeyParams: { consulente: string | null; v?: string },
  asOfKey: string,
  depSig: string,
  allowExpired: boolean
): Promise<{ stats: DashboardStats; cacheAsOf: string } | null> {
  for (const cacheAsOf of dashboardCacheLookupKeys(asOfKey)) {
    const args = {
      name: "data.dashboard" as const,
      scope,
      params: cacheKeyParams,
      asOf: cacheAsOf,
      depSig,
    }
    const hit = allowExpired
      ? await cacheGetAllowExpired<DashboardStats>({ ...args, depSig })
      : await cacheGet<DashboardStats>({ ...args, depSig })
    if (hit) return { stats: hit, cacheAsOf }
  }
  if (allowExpired && isAsOfToday(asOfKey)) {
    const yesterday = previousDateKey(asOfKey)
    if (isSameCalendarMonth(asOfKey, yesterday)) {
      const hit = await cacheGetAllowExpired<DashboardStats>({
        name: "data.dashboard",
        scope,
        params: cacheKeyParams,
        asOf: yesterday,
        depSig,
      })
      if (hit) return { stats: hit, cacheAsOf: yesterday }
    }
  }
  return null
}

async function readDashboardCacheAnyVersion(
  scope: string,
  consulente: string | undefined,
  asOfKey: string,
  depSig: string,
  allowExpired: boolean
): Promise<{ stats: DashboardStats; cacheAsOf: string; v: string } | null> {
  for (const v of [DASHBOARD_CACHE_V, ...DASHBOARD_CACHE_V_PREV]) {
    const hit = await readDashboardCache(scope, dashboardCacheParams(consulente, v), asOfKey, depSig, allowExpired)
    if (hit) return { ...hit, v }
  }
  return null
}

function overlayAttiviFromPrevious(stats: DashboardStats, prev: DashboardStats | null | undefined): DashboardStats {
  if (!prev || stats.abbonamentiAttivi > 0) return stats
  return {
    ...stats,
    abbonamentiAttivi: prev.abbonamentiAttivi,
    abbonamentiInScadenza: prev.abbonamentiInScadenza,
    abbonamentiInScadenza60: prev.abbonamentiInScadenza60,
    clientiAttivi: prev.clientiAttivi,
  }
}

/** Cache con attivi=0 (query stub) non va servita per oggi: forza ricalcolo SQL. */
function dashboardCacheHasAttivi(stats: DashboardStats, asOfKey: string): boolean {
  return !isAsOfToday(asOfKey) || (stats.abbonamentiAttivi ?? 0) > 0
}

function mapVenditePerMeseWithProgressivo(
  perMeseRaw: { mese: number; totale: number }[],
  mese: number,
  venditeMeseSql: number
): { mese: number; totale: number }[] {
  const mapMese = new Map<number, number>()
  for (const row of perMeseRaw) mapMese.set(row.mese, row.totale)
  mapMese.set(mese, venditeMeseSql)
  return Array.from({ length: 12 }, (_, i) => i + 1).map((m) => ({
    mese: m,
    totale: mapMese.get(m) ?? 0,
  }))
}

async function attachDashboardCross(
  stats: DashboardStats,
  anno: number,
  mese: number,
  giorno: number,
  idConsultant?: string
): Promise<DashboardStats> {
  if (!idConsultant) return stats
  const from = `${anno}-${pad2(mese)}-01`
  const to = `${anno}-${pad2(mese)}-${pad2(giorno)}`
  try {
    const cross = await gestionaleSql.getVenditeCrossElenco(from, to, idConsultant)
    return {
      ...stats,
      crossEuro: cross.totaleExtra,
      crossElencoEuro: cross.totale,
      crossGiaNelVendutoEuro: cross.totaleGiaNelConsuntivo,
      crossCount: cross.rows.length,
    }
  } catch {
    return stats
  }
}

async function computeDashboardSqlStats(
  consulente: string | undefined,
  asOf: { key: string; date: Date }
): Promise<DashboardStats> {
  const idUtente = await resolveConsultantId(consulente)
  const oggi = toDateParts(asOf.date)
  const anno = oggi.year
  const mese = oggi.month
  const venditeOpts = { throughMonth: mese }
  let venditeMeseSql: number
  let venditePerMeseSql: { mese: number; totale: number }[]

  if (consulente == null || consulente === "") {
    const labels = budgetPerConsulente.getConsulentiLabels()
    const idParts = await Promise.all(labels.map((label) => resolveConsultantId(label)))
    const mergedIds = gestionaleSql.mergeConsultantIdStrings(idParts)
    const abbonamentiPromise = loadAbbonamentiRowsForDashboardKpi(undefined, asOf.key)

    if (mergedIds) {
      const [abbonamentiRows, prog, perMeseRaw] = await Promise.all([
        abbonamentiPromise,
        gestionaleSql.getVenditeProgressivoMese(anno, mese, oggi.day, mergedIds),
        gestionaleSql.getVenditePerMeseAnno(anno, mergedIds, venditeOpts),
      ])
      venditeMeseSql = prog
      venditePerMeseSql = mapVenditePerMeseWithProgressivo(perMeseRaw, mese, venditeMeseSql)
      const abbonamenti = abbonamentiRows.map((r) => rowToAbbonamento(r))
      markRinnovato(abbonamenti)
      const leads = leadsStore.list({})
      const leadTotali = leads.length
      const leadVinti = leads.filter((l) => l.stato === "chiuso_vinto").length
      const leadPersi = leads.filter((l) => l.stato === "chiuso_perso").length
      const budgetList = getBudgetListForYear(anno)
      const leadRowsForFonte = leads.map((l) => ({ Fonte: l.fonte, fonte: l.fonte }))
      return attachDashboardCross(
        buildDashboardFromData(
          [],
          abbonamenti,
          budgetList,
          leadTotali,
          leadVinti,
          leadPersi,
          leadRowsForFonte,
          undefined,
          venditeMeseSql,
          venditePerMeseSql,
          asOf.date
        ),
        anno,
        mese,
        oggi.day,
        mergedIds
      )
    }

    const [abbonamentiRows, venditeResults] = await Promise.all([
      abbonamentiPromise,
      Promise.all(
        labels.map(async (label) => {
          const id = await resolveConsultantId(label)
          const [prog, perMese] = await Promise.all([
            gestionaleSql.getVenditeProgressivoMese(anno, mese, oggi.day, id),
            gestionaleSql.getVenditePerMeseAnno(anno, id, venditeOpts),
          ])
          return { prog, perMese }
        })
      ),
    ])
    venditeMeseSql = venditeResults.reduce((s, r) => s + r.prog, 0)
    const mapMese = new Map<number, number>()
    for (const r of venditeResults) {
      for (const row of r.perMese) mapMese.set(row.mese, (mapMese.get(row.mese) ?? 0) + row.totale)
    }
    mapMese.set(mese, venditeMeseSql)
    venditePerMeseSql = Array.from({ length: 12 }, (_, i) => i + 1).map((m) => ({
      mese: m,
      totale: mapMese.get(m) ?? 0,
    }))
    const abbonamenti = abbonamentiRows.map((r) => rowToAbbonamento(r))
    markRinnovato(abbonamenti)
    const leads = leadsStore.list({})
    const leadTotali = leads.length
    const leadVinti = leads.filter((l) => l.stato === "chiuso_vinto").length
    const leadPersi = leads.filter((l) => l.stato === "chiuso_perso").length
    const budgetList = getBudgetListForYear(anno)
    const leadRowsForFonte = leads.map((l) => ({ Fonte: l.fonte, fonte: l.fonte }))
    return attachDashboardCross(
      buildDashboardFromData(
        [],
        abbonamenti,
        budgetList,
        leadTotali,
        leadVinti,
        leadPersi,
        leadRowsForFonte,
        undefined,
        venditeMeseSql,
        venditePerMeseSql,
        asOf.date
      ),
      anno,
      mese,
      oggi.day,
      gestionaleSql.mergeConsultantIdStrings(
        await Promise.all(labels.map((label) => resolveConsultantId(label)))
      )
    )
  }

  const [abbonamentiRows, prog, perMeseSingle] = await Promise.all([
    loadAbbonamentiRowsForDashboardKpi(idUtente, asOf.key),
    gestionaleSql.getVenditeProgressivoMese(anno, mese, oggi.day, idUtente),
    gestionaleSql.getVenditePerMeseAnno(anno, idUtente, venditeOpts),
  ])
  venditeMeseSql = prog
  venditePerMeseSql = perMeseSingle.map((row) =>
    row.mese === mese ? { ...row, totale: venditeMeseSql } : row
  )
  const abbonamenti = filterAbbonamentiDelConsulente(
    abbonamentiRows.map((r) => rowToAbbonamento(r)),
    consulente
  )
  markRinnovato(abbonamenti)
  const leads = leadsStore.list({})
  const leadTotali = leads.length
  const leadVinti = leads.filter((l) => l.stato === "chiuso_vinto").length
  const leadPersi = leads.filter((l) => l.stato === "chiuso_perso").length
  const budgetList = getBudgetListForYearScoped(anno, consulente)
  const leadRowsForFonte = leads.map((l) => ({ Fonte: l.fonte, fonte: l.fonte }))
  return attachDashboardCross(
    buildDashboardFromData(
      [],
      abbonamenti,
      budgetList,
      leadTotali,
      leadVinti,
      leadPersi,
      leadRowsForFonte,
      undefined,
      venditeMeseSql,
      venditePerMeseSql,
      asOf.date,
      true
    ),
    anno,
    mese,
    oggi.day,
    idUtente
  )
}

let closedDaysSealStarted = false
async function sealClosedDaysInBackground(): Promise<void> {
  if (closedDaysSealStarted) return
  closedDaysSealStarted = true
  const today = getTodayKey()
  const p = parseYmdKey(today)
  if (!p) return
  const adminUser = { username: "admin", nome: "Amministratore", role: "admin" as const }
  try {
    for (let d = p.day - 1; d >= 1; d--) {
      const asOf = `${p.year}-${pad2(p.month)}-${pad2(d)}`
      const depSig = await getBudgetDepSig()
      const dash = await cacheGet<DashboardStats>({
        name: "data.dashboard",
        scope: "admin",
        params: { consulente: null },
        asOf,
        depSig,
      })
      const mese = await cacheGet<DettaglioMeseResponse>({
        name: "data.dettaglio-mese",
        scope: "admin",
        params: { anno: p.year, mese: p.month, giorno: d, consulente: null },
        asOf,
        depSig,
      })
      if (dash && mese) continue
      const fakeReq = { query: { asOf, anno: p.year, mese: p.month, giorno: d }, user: adminUser } as unknown as Request
      const fakeRes: any = {
        statusCode: 200,
        status(code: number) {
          fakeRes.statusCode = code
          return fakeRes
        },
        json() {
          return fakeRes
        },
      }
      if (!dash) await getDashboard(fakeReq, fakeRes)
      if (!mese) await getDettaglioMese(fakeReq, fakeRes)
    }
  } catch {
    closedDaysSealStarted = false
  }
}

async function refreshDashboardCache(args: {
  scope: string
  cacheKeyParams: { consulente: string | null; v?: string }
  cacheAsOf: string
  depSig: string
  consulente: string | undefined
  asOf: { key: string; date: Date }
}): Promise<void> {
  try {
    const stats = await shareInflight(
      `dashboard:${args.scope}:${String(args.consulente ?? "")}:${args.cacheAsOf}`,
      () => withDashboardSqlTimeout(computeDashboardSqlStats(args.consulente, args.asOf))
    )
    const prevKpi =
      (await readDashboardCacheAnyVersion(args.scope, args.consulente, args.asOf.key, args.depSig, true)) ??
      (await readDashboardCacheAnyVersion(args.scope, args.consulente, previousDateKey(args.asOf.key), args.depSig, true))
    const value = overlayAttiviFromPrevious(stats, prevKpi?.stats)
    await persistTotalsSnapshot({
      name: "data.dashboard",
      scope: args.scope,
      params: args.cacheKeyParams,
      asOfKey: args.asOf.key,
      cacheAsOf: args.cacheAsOf,
      depSig: args.depSig,
      ttlMs: getCacheTtlMsForAsOf(args.cacheAsOf, 0),
      value,
    })
  } catch {
    // best-effort refresh in background
  }
}

export async function getDashboard(req: Request, res: Response) {
  try {
    const operatoreNome = getOperatoreConsulenteNome(req)
    const consulente = operatoreNome ?? ((req.query.consulente as string) || undefined)
    const scope = cacheScope(req)
    const asOf = parseAsOf(req)
    const cacheAsOf = dashboardCacheAsOf(asOf.key)
    const depSig = getFrozenDepSig(cacheAsOf, await getBudgetDepSig())
    const cacheKeyParams = dashboardCacheParams(consulente)
    const cachedHit = await readDashboardCacheAnyVersion(scope, consulente, asOf.key, depSig, false)
    if (cachedHit && dashboardCacheHasAttivi(cachedHit.stats, asOf.key)) {
      if (cachedHit.v !== DASHBOARD_CACHE_V) {
        void refreshDashboardCache({
          scope,
          cacheKeyParams,
          cacheAsOf: dashboardCacheAsOf(asOf.key),
          depSig,
          consulente,
          asOf,
        })
      }
      if (isAsOfToday(asOf.key) && scope === "admin") void sealClosedDaysInBackground()
      return res.json(cachedHit.stats)
    }

    const fromSql = gestionaleSql.isGestionaleConfigured()
    if (fromSql) {
      if (isAsOfToday(asOf.key) && scope === "admin") void sealClosedDaysInBackground()
      const staleHit = await readDashboardCacheAnyVersion(scope, consulente, asOf.key, depSig, true)
      if (staleHit && dashboardCacheHasAttivi(staleHit.stats, asOf.key)) {
        res.json(staleHit.stats)
        void refreshDashboardCache({
          scope,
          cacheKeyParams,
          cacheAsOf: dashboardCacheAsOf(asOf.key),
          depSig,
          consulente,
          asOf,
        })
        return
      }
      try {
        const stats = await shareInflight(
          `dashboard:${scope}:${String(consulente ?? "")}:${dashboardCacheAsOf(asOf.key)}`,
          () => withDashboardSqlTimeout(computeDashboardSqlStats(consulente, asOf))
        )
        const prevKpi =
          (await readDashboardCacheAnyVersion(scope, consulente, asOf.key, depSig, true)) ??
          (await readDashboardCacheAnyVersion(scope, consulente, previousDateKey(asOf.key), depSig, true))
        const withAttivi = overlayAttiviFromPrevious(stats, prevKpi?.stats)
        await persistTotalsSnapshot({
          name: "data.dashboard",
          scope,
          params: cacheKeyParams,
          asOfKey: asOf.key,
          cacheAsOf: dashboardCacheAsOf(asOf.key),
          depSig,
          ttlMs: getCacheTtlMsForAsOf(dashboardCacheAsOf(asOf.key), 0),
          value: withAttivi,
        })
        return res.json(withAttivi)
      } catch (e) {
        if ((e as Error).message !== "__FITCENTER_DASHBOARD_SQL_TIMEOUT__") throw e
        const staleAfter = await readDashboardCacheAnyVersion(scope, consulente, asOf.key, depSig, true)
        if (staleAfter) return res.json(staleAfter.stats)
        return res.status(504).json({ message: `Timeout SQL dashboard dopo ${DASHBOARD_SQL_TIMEOUT_MS} ms` })
      }
    }
    const leads = leadsStore.list({})
    const leadVinti = leads.filter((l) => l.stato === "chiuso_vinto").length
    const leadPersi = leads.filter((l) => l.stato === "chiuso_perso").length
    const stats = getMockDashboardStats(leads.length, leadVinti, leadPersi, consulente)
    await cacheSet({
      name: "data.dashboard",
      scope,
      params: cacheKeyParams,
      asOf: dashboardCacheAsOf(asOf.key),
      depSig,
      ttlMs: getCacheTtlMsForAsOf(dashboardCacheAsOf(asOf.key), 0),
      value: stats,
    })
    res.json(stats)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}


function buildDashboardFromData(
  clienti: Cliente[],
  abbonamenti: Abbonamento[],
  budget: { anno: number; mese: number; budget: number; vendite?: number }[],
  leadTotali: number,
  leadVinti: number,
  leadPersi: number,
  leadRows?: Record<string, unknown>[],
  movimentiVenduto?: Record<string, unknown>[],
  venditeMeseSql?: number,
  venditePerMeseSql?: { mese: number; totale: number }[],
  referenceDate?: Date,
  soloAdulti?: boolean
): DashboardStats {
  const now = referenceDate ? new Date(referenceDate) : new Date()
  const oggi = toDateParts(now)
  const anno = oggi.year
  const mese = oggi.month
  const attivi = segmentaAttiviComePaginaAttivi(filterAbbonamentiAttiviForKpi(abbonamenti, now), Boolean(soloAdulti))
  const in30 = new Date(now)
  in30.setDate(in30.getDate() + 30)
  const in60 = new Date(now)
  in60.setDate(in60.getDate() + 60)
  // In scadenza: stessi «attivi» del KPI (allineati alla pagina Attivi), non già rinnovati.
  const inScadenza = attivi.filter((a) => a.rinnovato !== true && new Date(a.dataFine) <= in30)
  const inScadenza60 = attivi.filter((a) => a.rinnovato !== true && new Date(a.dataFine) <= in60)
  const budgetCorrente = budget.find((b) => b.anno === anno && b.mese === mese)
  const budgetVal = budgetCorrente?.budget && budgetCorrente.budget > 0 ? budgetCorrente.budget : 0
  /** Totale anno = somma esatta dei budget mese (ogni mese = somma Carmen + Serena + Ombretta). */
  const budgetAnno = Math.round(
    budget
      .filter((b) => b.anno === anno)
      .reduce((s, b) => s + b.budget, 0)
  )
  const mesi = ["Gen", "Feb", "Mar", "Apr", "Mag", "Giu", "Lug", "Ago", "Set", "Ott", "Nov", "Dic"]

  const useSqlTotals = venditeMeseSql !== undefined && venditePerMeseSql !== undefined
  const venditePerMeseMap = useSqlTotals
    ? new Map(venditePerMeseSql.map((x) => [x.mese, x.totale]))
    : null

  const venditeFromMovimenti = useSqlTotals || (movimentiVenduto && movimentiVenduto.length > 0)
  const venditeMese = useSqlTotals
    ? venditeMeseSql!
    : venditeFromMovimenti
      ? (movimentiVenduto as Record<string, unknown>[])
          .filter((r) => {
            const d = movimentoDate(r)
            if (!d || !movimentoCountAsSale(r)) return false
            const p = toDateParts(d)
            return p.year === anno && p.month === mese
          })
          .reduce((s, r) => s + movimentoAmount(r), 0)
      : abbonamenti
          .filter((a) => !a.isTesseramento && !isEsclusoVenditeListe(a))
          .filter((a) => {
            const inizio = new Date(a.dataInizio)
            return inizio.getFullYear() === anno && inizio.getMonth() + 1 === mese
          })
          .reduce((s, a) => s + a.prezzo, 0)

  const venditePerMese = budget.slice(0, 12).map((b) => {
    const vendite =
      useSqlTotals && venditePerMeseMap
        ? venditePerMeseMap.get(b.mese) ?? 0
        : venditeFromMovimenti
          ? (movimentiVenduto as Record<string, unknown>[])
              .filter((r) => {
                const d = movimentoDate(r)
                if (!d || !movimentoCountAsSale(r)) return false
                const p = toDateParts(d)
                return p.year === b.anno && p.month === b.mese
              })
              .reduce((s, r) => s + movimentoAmount(r), 0)
          : abbonamenti
              .filter((a) => !a.isTesseramento && !isEsclusoVenditeListe(a))
              .filter((a) => {
                const inizio = new Date(a.dataInizio)
                return inizio.getFullYear() === b.anno && inizio.getMonth() + 1 === b.mese
              })
              .reduce((s, a) => s + a.prezzo, 0)
    const pct = b.budget ? Math.round((vendite / b.budget) * 1000) / 10 : 0
    return {
      mese: mesi[b.mese - 1],
      anno: b.anno,
      meseNum: b.mese,
      vendite,
      budget: b.budget,
      percentuale: pct,
    }
  })

  const clientiAttivi =
    clienti.length > 0
      ? clienti.filter((c) => c.stato === "attivo").length
      : new Set(attivi.map((a) => a.clienteId)).size

  const catCount: Record<string, number> = {}
  attivi.forEach((a) => {
    catCount[a.categoria] = (catCount[a.categoria] ?? 0) + 1
  })
  const catLabels: Record<string, string> = {
    palestra: "Palestra",
    piscina: "Piscina",
    spa: "Spa",
    corsi: "Corsi",
    full_premium: "Full",
  }
  return {
    leadTotali,
    leadVinti,
    leadPersi,
    abbonamentiAttivi: attivi.length,
    abbonamentiInScadenza: inScadenza.length,
    abbonamentiInScadenza60: inScadenza60.length,
    entrateMese: venditeMese,
    budgetMese: budgetVal,
    budgetAnno,
    percentualeBudget: budgetVal ? Math.round((venditeMese / budgetVal) * 1000) / 10 : 0,
    tassoConversione: leadTotali ? Math.round((leadVinti / leadTotali) * 1000) / 10 : 0,
    clientiAttivi,
    venditePerMese,
    leadPerFonte: (() => {
      if (!leadRows?.length) return [{ fonte: "Sito Web", count: 0 }, { fonte: "Google", count: 0 }, { fonte: "Facebook", count: 0 }]
      const byFonte: Record<string, number> = {}
      leadRows.forEach((r) => {
        const f = String(r.Fonte ?? r.fonte ?? r.Source ?? r.source ?? "Altro")
        const label = f === "website" ? "Sito Web" : f === "google" ? "Google" : f === "facebook" ? "Facebook" : f
        byFonte[label] = (byFonte[label] ?? 0) + 1
      })
      return Object.entries(byFonte).map(([fonte, count]) => ({ fonte, count }))
    })(),
    abbonamentiPerCategoria: Object.entries(catCount).map(([k, v]) => ({ categoria: catLabels[k] ?? k, count: v })),
    abbonamentiInScadenzaLista: [],
    abbonamentiInScadenza60Lista: [],
  }
}

type FasciaRossiVerdi = "rossi" | "verdi" | "altro"
type FasciaRossiVerdiAgg = FasciaRossiVerdi | "misto"

type FasciaCounts = { rossi: number; verdi: number; altro: number }

function normalizeAttiviBlob(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** Rossi / Verdi da testi gestionale (categoria, piano, abbonamento). */
function inferFasciaRossiVerdi(a: Abbonamento): FasciaRossiVerdi {
  const blob = normalizeAttiviBlob(
    `${a.categoriaAbbonamentoDescrizione ?? ""} ${a.abbonamentoDescrizione ?? ""} ${a.pianoNome ?? ""} ${a.macroCategoriaDescrizione ?? ""}`
  )
  if (/\bVERDI\b/.test(blob) || blob.includes("ORARIO RIDOTTO")) return "verdi"
  if (/\bROSSI\b/.test(blob) || blob.includes("ORARIO LIBERO")) return "rossi"
  if (/\bOPEN\b/.test(blob) && !/\bVERDI\b/.test(blob)) return "rossi"
  return "altro"
}

function fasciaFromCounts(c: FasciaCounts): FasciaRossiVerdiAgg {
  const parts = [c.rossi > 0, c.verdi > 0, c.altro > 0].filter(Boolean).length
  if (parts > 1) return "misto"
  if (c.rossi > 0) return "rossi"
  if (c.verdi > 0) return "verdi"
  return "altro"
}

function sottocategoriaLabelAttivi(a: Abbonamento, categoria: string): string {
  const catN = normalizeAttiviBlob(categoria)
  const abb = (a.abbonamentoDescrizione ?? "").trim()
  const piano = (a.pianoNome ?? "").trim()
  if (abb && normalizeAttiviBlob(abb) !== catN) return abb
  if (piano && normalizeAttiviBlob(piano) !== catN && normalizeAttiviBlob(piano) !== normalizeAttiviBlob(abb)) return piano
  if (abb) return abb
  if (piano) return piano
  return "Piano non specificato"
}

/** Raggruppa varianti gestionale (GYM (Palestra), SMILE H2O …) in un’unica voce per drill-down. */
function gruppoSottocategoriaAttivi(raw: string, categoria: string): string {
  const blob = normalizeAttiviBlob(raw)
  const catN = normalizeAttiviBlob(categoria)
  const compact = blob.replace(/[\s-]/g, "")

  if (compact.includes("SMILEH2O") || blob.includes("SMILE H2O")) return "SMILE H2O"
  if (compact.includes("SMILEFIT") || blob.includes("SMILE FIT")) return "SMILE FIT"
  if (catN === "GYM" || /\bGYM\b/.test(blob) || blob.startsWith("GYM ")) return "GYM"

  return raw.trim() || "Piano non specificato"
}

function byFasciaRossiVerdi(rows: Abbonamento[]): FasciaCounts {
  const c: FasciaCounts = { rossi: 0, verdi: 0, altro: 0 }
  for (const a of rows) c[inferFasciaRossiVerdi(a)]++
  return c
}

function byCategoriaDettaglio(rows: Abbonamento[], categoriaLabelFn: (a: Abbonamento) => string) {
  type CatAcc = { totale: number; byFascia: FasciaCounts; subs: Map<string, FasciaCounts & { totale: number }> }
  const m = new Map<string, CatAcc>()
  for (const a of rows) {
    const cat = categoriaLabelFn(a)
    let acc = m.get(cat)
    if (!acc) {
      acc = { totale: 0, byFascia: { rossi: 0, verdi: 0, altro: 0 }, subs: new Map() }
      m.set(cat, acc)
    }
    acc.totale++
    const fascia = inferFasciaRossiVerdi(a)
    acc.byFascia[fascia]++
    const sub = gruppoSottocategoriaAttivi(sottocategoriaLabelAttivi(a, cat), cat)
    const subPrev = acc.subs.get(sub)
    if (!subPrev) acc.subs.set(sub, { totale: 1, rossi: fascia === "rossi" ? 1 : 0, verdi: fascia === "verdi" ? 1 : 0, altro: fascia === "altro" ? 1 : 0 })
    else {
      subPrev.totale++
      subPrev[fascia]++
    }
  }
  return Array.from(m.entries())
    .map(([categoria, acc]) => ({
      categoria,
      totale: acc.totale,
      fascia: fasciaFromCounts(acc.byFascia),
      byFascia: acc.byFascia,
      sottocategorie: Array.from(acc.subs.entries())
        .map(([sottocategoria, sub]) => ({
          sottocategoria,
          totale: sub.totale,
          fascia: fasciaFromCounts(sub),
          byFascia: { rossi: sub.rossi, verdi: sub.verdi, altro: sub.altro },
        }))
        .sort((a, b) => b.totale - a.totale || a.sottocategoria.localeCompare(b.sottocategoria, "it")),
    }))
    .sort((a, b) => b.totale - a.totale || a.categoria.localeCompare(b.categoria, "it"))
}

function shiftAsOfYear(key: string, year: number): { date: Date; key: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  const month = m ? Number(m[2]) : 1
  const day = m ? Number(m[3]) : 1
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const d = Math.min(day, last)
  const dt = new Date(Date.UTC(year, month - 1, d, 12, 0, 0))
  return { date: dt, key: `${year}-${pad2(month)}-${pad2(d)}` }
}

/** Admin: attivi per KPI, ripartiti per durata (fascia) e stima adulti / bambini. */
export async function getAbbonamentiAttiviAnalisi(req: Request, res: Response) {
  try {
    const { date, key } = parseAsOf(req)
    const consulenteQ = typeof req.query.consulente === "string" ? req.query.consulente.trim() : ""
    const idConsultant = consulenteQ ? await resolveConsultantId(consulenteQ) : undefined
    let list: Abbonamento[] = []
    if (gestionaleSql.isGestionaleConfigured()) {
      const rows = await gestionaleSql.queryAbbonamenti(idConsultant)
      list = rows.map((r) => rowToAbbonamento(r))
    } else {
      const { mockAbbonamenti } = await import("../data/mock-gestionale.js")
      list = [...mockAbbonamenti]
      if (consulenteQ) {
        const want = consulenteQ.toLowerCase()
        list = list.filter((a) => (a.consulenteNome ?? "").trim().toLowerCase() === want)
      }
    }
    markRinnovato(list)
    if (consulenteQ) list = filterAbbonamentiDelConsulente(list, consulenteQ)
    const orderDurata = ["1 mese", "2–3 mesi", "4–6 mesi", "7–12 mesi", "Oltre 12 mesi", "Durata non nota"] as const
    const byDurata = (rows: Abbonamento[]) => {
      const mCount = new Map<string, number>()
      const mMesi = new Map<string, number>()
      for (const a of rows) {
        const label = bucketDurataLabel(inferDurataMesiAbb(a))
        mCount.set(label, (mCount.get(label) ?? 0) + 1)
        const mesi = inferDurataMesiAbb(a) ?? 0
        mMesi.set(label, (mMesi.get(label) ?? 0) + mesi)
      }
      return orderDurata.map((durata) => ({
        durata,
        count: mCount.get(durata) ?? 0,
        totaleDurataMesi: mMesi.get(durata) ?? 0,
      }))
    }
    const categoriaLabel = attiviCategoriaLabel
    const byCategoria = (rows: Abbonamento[]) => {
      const m = new Map<string, number>()
      for (const a of rows) {
        const label = categoriaLabel(a)
        m.set(label, (m.get(label) ?? 0) + 1)
      }
      return Array.from(m.entries())
        .map(([categoria, totale]) => ({ categoria, totale }))
        .sort((a, b) => b.totale - a.totale || a.categoria.localeCompare(b.categoria))
    }
    const splitAttivi = (asOfDate: Date) => {
      const attivi = filterAbbonamentiAttiviForKpi(list, asOfDate)
      const adultiRaw = attivi.filter((a) => isAbbonamentoAdultiListino(a))
      const bambiniRaw = attivi.filter((a) => isAbbonamentoBambini(a) && !isAbbonamentoAdultiListino(a))
      const adulti = consulenteQ ? dedupBambiniByClienteId(adultiRaw) : adultiRaw
      const bambini = consulenteQ ? [] : dedupBambiniByClienteId(bambiniRaw)
      const sumDurataMesi = (rows: Abbonamento[]) => rows.reduce((s, a) => s + (inferDurataMesiAbb(a) ?? 0), 0)
      return { adulti, bambini, adultiTotDurataMesi: sumDurataMesi(adulti), bambiniTotDurataMesi: sumDurataMesi(bambini) }
    }

    const curr = splitAttivi(date)
    const attiviSegmentati = [...curr.adulti, ...curr.bambini]
    const totaleDurataMesi = curr.adultiTotDurataMesi + curr.bambiniTotDurataMesi
    const totaleAttiviSegmentati = attiviSegmentati.length
    const notaClassificazione =
      totaleAttiviSegmentati === 0
        ? "Nessun abbonamento attivo nel periodo."
        : consulenteQ
          ? "Filtro consulente adulti: solo abbonamenti adulti. Scuola nuoto, agonismo categorie e altri corsi bambini non contano. Esclusi tesseramenti, staff e personal trainer."
          : "Adulti / bambini dal tipo di abbonamento, non dall'età. Bambini = scuola nuoto, acquaticità, agonismo categorie e lezioni private. Agonismo master resta adulti. Esclusi danza, tesseramenti, staff e personal trainer. Validità: data inizio–fine comprende la data di riferimento."

    const yearCurr = Number(key.slice(0, 4))
    const confrontaAnnoRaw = Number(req.query.confrontaAnno)
    const confrontaAnno =
      Number.isFinite(confrontaAnnoRaw) && confrontaAnnoRaw >= 2000 && confrontaAnnoRaw <= 2100 && confrontaAnnoRaw !== yearCurr
        ? Math.floor(confrontaAnnoRaw)
        : yearCurr - 1
    const prevAsOf = shiftAsOfYear(key, confrontaAnno)
    const prev = splitAttivi(prevAsOf.date)

    const attiviKpi = filterAbbonamentiAttiviForKpi(list, date)
    const attiviKpiPrev = filterAbbonamentiAttiviForKpi(list, prevAsOf.date)
    const filterLinea = (rows: Abbonamento[], kind: IncentivoLineaKind) =>
      rows.filter((a) => matchesIncentivoLinea(attiviAbbBlob(a), kind))
    const lineaPayload = (kind: IncentivoLineaKind) => {
      const rows = filterLinea(attiviKpi, kind)
      const rowsPrev = filterLinea(attiviKpiPrev, kind)
      return {
        n: rows.length,
        nPrev: rowsPrev.length,
        dettaglio: byCategoriaDettaglio(rows, categoriaLabel),
        dettaglioPrev: byCategoriaDettaglio(rowsPrev, categoriaLabel),
      }
    }

    res.json({
      asOf: key,
      consulente: consulenteQ || null,
      sogliaEtaAdulti: 0,
      attiviConEta: 0,
      totaleAttivi: totaleAttiviSegmentati,
      totaleDurataMesi,
      adulti: {
        totale: curr.adulti.length,
        totaleDurataMesi: curr.adultiTotDurataMesi,
        byDurata: byDurata(curr.adulti),
        byCategoria: byCategoria(curr.adulti),
        byCategoriaDettaglio: byCategoriaDettaglio(curr.adulti, categoriaLabel),
        byFasciaRossiVerdi: byFasciaRossiVerdi(curr.adulti),
      },
      bambini: {
        totale: curr.bambini.length,
        totaleDurataMesi: curr.bambiniTotDurataMesi,
        byDurata: byDurata(curr.bambini),
        byCategoria: byCategoria(curr.bambini),
        byCategoriaDettaglio: byCategoriaDettaglio(curr.bambini, categoriaLabel),
        byFasciaRossiVerdi: byFasciaRossiVerdi(curr.bambini),
      },
      confronto: {
        asOf: prevAsOf.key,
        anno: confrontaAnno,
        totaleAttivi: prev.adulti.length + prev.bambini.length,
        adulti: prev.adulti.length,
        bambini: prev.bambini.length,
        adultiDettaglio: byCategoriaDettaglio(prev.adulti, categoriaLabel),
        bambiniDettaglio: byCategoriaDettaglio(prev.bambini, categoriaLabel),
      },
      lineeIncentivo: {
        spa: lineaPayload("spa"),
        reformer: lineaPayload("reformer"),
        estivo: lineaPayload("estivo"),
      },
      tuttiDettaglio: byCategoriaDettaglio(attiviKpi, categoriaLabel),
      tuttiDettaglioPrev: byCategoriaDettaglio(attiviKpiPrev, categoriaLabel),
      notaClassificazione,
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export type AttiviProdotto = {
  macro: string
  categoria: string
  piano: string
}

export type AttiviContatto = {
  clienteId: string
  nome: string
  cognome?: string
  nomeProprio?: string
  email: string | null
  telefono: string | null
  segmento: "adulti" | "bambini"
  sesso: "M" | "F" | null
  categoria: string
  categorie: string[]
  piano: string
  macro: string
  prodotti: AttiviProdotto[]
  dataFine?: string | null
}

function normalizeSessoCliente(row: Record<string, unknown>, nome: string): "M" | "F" | null {
  const raw = row.ClienteSesso ?? row.Sesso ?? row.sesso ?? row.Sex ?? ""
  const t = String(raw ?? "")
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
  if (t === "M" || t === "1" || t.startsWith("MASCH") || t === "UOMO" || t === "U" || t === "MALE") return "M"
  if (t === "F" || t === "2" || t.startsWith("FEMM") || t === "DONNA" || t === "D" || t === "FEMALE") return "F"
  return inferSessoDaNome(nome)
}

function parseSessoFiltro(raw: unknown): "M" | "F" | undefined {
  const t = String(raw ?? "").trim().toUpperCase()
  if (t === "M" || t === "MASCHI" || t === "MASCHIO" || t === "UOMO") return "M"
  if (t === "F" || t === "FEMMINE" || t === "FEMMINA" || t === "DONNA") return "F"
  return undefined
}

function splitNominativoAbb(row: Record<string, unknown>, clienteNome: string): { cognome: string; nomeProprio: string } {
  const cognome = String(row.ClienteCognome ?? row.Cognome ?? "")
    .replace(/\s+/g, " ")
    .trim()
  const nomeProprio = String(row.ClienteNome ?? "")
    .replace(/\s+/g, " ")
    .trim()
  if (cognome || nomeProprio) return { cognome, nomeProprio }
  const parts = String(clienteNome ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
  if (parts.length >= 2) return { cognome: parts[0] ?? "", nomeProprio: parts.slice(1).join(" ") }
  return { cognome: "", nomeProprio: String(clienteNome ?? "").trim() }
}

function pickEmailTelFromAbbRow(row: Record<string, unknown>): { email: string | null; telefono: string | null } {
  const emailRaw = String(
    row.ClienteEmail ?? row.Email ?? row.E_mail ?? row.Mail ?? row.email ?? row.PEC ?? row.Pec ?? ""
  ).trim()
  const firstEmail = emailRaw.split(/[;,/\s]+/).map((x) => x.trim()).find((x) => x.includes("@")) ?? ""
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(firstEmail) ? firstEmail : null
  const telRaw = String(
    row.ClienteSms ?? row.SMS ?? row.Cellulare ?? row.Telefono ?? row.Telefono_1 ?? row.telefono ?? ""
  ).trim()
  return { email, telefono: telRaw || null }
}

function categoriaLabelAttiviMsg(a: Abbonamento): string {
  return (a.categoriaAbbonamentoDescrizione ?? a.macroCategoriaDescrizione ?? a.categoria ?? "ALTRO").toString().trim() || "ALTRO"
}

function normalizeCategoriaAttiviMsg(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

type AttiviContattiLoaded = { rows: AttiviContatto[]; categorie: string[]; piani: string[] }

let attiviContattiCacheSlot: { key: string; at: number; data: AttiviContattiLoaded } | null = null

async function loadAttiviContatti(date: Date, idConsultant?: string): Promise<AttiviContattiLoaded> {
  const p = toDateParts(date)
  const key = `v5-${p.year}-${pad2(p.month)}-${pad2(p.day)}-${idConsultant ?? "all"}`
  const now = Date.now()
  if (attiviContattiCacheSlot && attiviContattiCacheSlot.key === key && now - attiviContattiCacheSlot.at < 8_000) {
    return attiviContattiCacheSlot.data
  }
  if (!gestionaleSql.isGestionaleConfigured()) return { rows: [], categorie: [], piani: [] }
  const rawRows = await gestionaleSql.queryAbbonamenti(idConsultant, { leftJoinVenditore: true })
  const pairs = rawRows.map((row) => ({ row, a: rowToAbbonamento(row) }))
  markRinnovato(pairs.map((p) => p.a))
  const attivi = filterAbbonamentiAttiviForKpi(
    pairs.map((p) => p.a),
    date
  )
  const attiviIds = new Set(attivi.map((a) => a.id))
  const attiviPairs = pairs.filter((p) => attiviIds.has(p.a.id))

  const adultiCategoriaEscluse = new Set([
    "QUOTE DANZA",
    "DANZA ADULTI",
    "DANZA BAMBINI",
    "PROFESSIONALE",
    "INVITO",
    "ABBONAMENTI STAFF",
  ])
  const isAdultiCategoriaEsclusa = (a: Abbonamento) => {
    const n = normalizeCategoriaAttiviMsg(categoriaLabelAttiviMsg(a))
    const macro = normalizeCategoriaAttiviMsg(a.macroCategoriaDescrizione ?? "")
    return (
      adultiCategoriaEscluse.has(n) ||
      adultiCategoriaEscluse.has(macro) ||
      n.includes("STAFF") ||
      macro.includes("STAFF") ||
      isAbbonamentoStaff(a)
    )
  }

  const adultiRaw = attiviPairs.filter((p) => !isAbbonamentoBambini(p.a))
  const bambiniRaw = attiviPairs.filter((p) => isAbbonamentoBambini(p.a))
  const adulti = adultiRaw.filter((p) => !isAdultiCategoriaEsclusa(p.a) && !isAbbonamentoPersonalTrainer(p.a))
  const bambiniMerged = idConsultant ? [] : [...bambiniRaw]

  const toContact = (p: (typeof pairs)[0], segmento: "adulti" | "bambini"): AttiviContatto => {
    const c = pickEmailTelFromAbbRow(p.row)
    const cat = categoriaLabelAttiviMsg(p.a).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
    const piano = (p.a.abbonamentoDescrizione ?? p.a.pianoNome ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
    const macroRaw = String(
      p.a.macroCategoriaDescrizione ??
        p.row.MacroCategoriaAbbonamentoDescrizione ??
        p.row.Tipo ??
        p.row.TipoDescrizione ??
        p.row.Cartella ??
        ""
    ).trim()
    const macro = macroRaw
    const clienteId = String(p.a.clienteId ?? "").trim() || `abb:${p.a.id}`
    const nome = p.a.clienteNome || "—"
    const prodotto: AttiviProdotto = { macro, categoria: cat, piano: piano || cat }
    return {
      clienteId,
      nome,
      email: c.email,
      telefono: c.telefono,
      segmento,
      sesso: normalizeSessoCliente(p.row, nome === "—" ? "" : nome),
      categoria: cat,
      categorie: [cat],
      piano: prodotto.piano,
      macro,
      prodotti: [prodotto],
    }
  }

  const mergeByCliente = (list: AttiviContatto[]): AttiviContatto[] => {
    const m = new Map<string, AttiviContatto>()
    for (const c of list) {
      const id = c.clienteId
      if (!id) continue
      const prev = m.get(id)
      if (!prev) {
        m.set(id, { ...c, categorie: [...c.categorie], prodotti: c.prodotti.map((x) => ({ ...x })) })
        continue
      }
      if (!prev.email && c.email) prev.email = c.email
      if (!prev.telefono && c.telefono) prev.telefono = c.telefono
      if (!prev.macro && c.macro) prev.macro = c.macro
      if (!prev.sesso && c.sesso) prev.sesso = c.sesso
      for (const cat of c.categorie) {
        if (!prev.categorie.includes(cat)) prev.categorie.push(cat)
      }
      for (const pr of c.prodotti) {
        const k = `${pr.categoria}|||${pr.piano}`
        if (!prev.prodotti.some((x) => `${x.categoria}|||${x.piano}` === k)) prev.prodotti.push({ ...pr })
      }
      prev.categoria = prev.prodotti[0]?.categoria || prev.categoria
      prev.piano = prev.prodotti.map((x) => x.piano).filter(Boolean).join(" · ")
      prev.macro = prev.prodotti[0]?.macro || prev.macro
    }
    return Array.from(m.values())
  }

  const categorie = Array.from(
    new Set(
      [...adulti, ...bambiniMerged]
        .map((p) => categoriaLabelAttiviMsg(p.a))
        .filter((x) => {
          const n = normalizeCategoriaAttiviMsg(x)
          return x && !n.includes("DANZA") && !n.includes("STAFF")
        })
    )
  ).sort((a, b) => a.localeCompare(b, "it"))

  const rows = [
    ...mergeByCliente(adulti.map((p) => toContact(p, "adulti"))),
    ...mergeByCliente(bambiniMerged.map((p) => toContact(p, "bambini"))),
  ]
  const piani = Array.from(
    new Set(
      rows
        .flatMap((c) => (c.piano || "").split("·").map((x) => x.trim()))
        .filter((x) => {
          const n = normalizeCategoriaAttiviMsg(x)
          return x && !n.includes("DANZA") && !n.includes("STAFF")
        })
    )
  ).sort((a, b) => a.localeCompare(b, "it"))
  const data: AttiviContattiLoaded = { rows, categorie, piani }
  attiviContattiCacheSlot = { key, at: now, data }
  return data
}

function contattoAttiviBlob(c: AttiviContatto): string {
  return normalizeCategoriaAttiviMsg(
    `${(c.categorie ?? [c.categoria]).join(" ")} ${c.piano} ${c.macro ?? ""} ${c.categoria}`
  )
}

function wantedTipologiaMatch(blob: string, wanted: string): boolean {
  if (!wanted) return false
  if (blob.includes(wanted)) return true
  // Stesso prodotto in albero NUOVI e in PACCHETTI INGRESSI (gestionale).
  if (wanted.includes("NUOTO LIBERO") && blob.includes("NUOTO LIBERO")) return true
  return false
}

function prodottiDi(c: AttiviContatto): AttiviProdotto[] {
  if (c.prodotti?.length) return c.prodotti
  return [{ macro: c.macro ?? "", categoria: c.categoria, piano: c.piano || c.categoria }]
}

function filterAttiviContatti(
  all: AttiviContatto[],
  opts: { segmento?: string; categorie?: string[]; piani?: string[]; q?: string; sesso?: string }
): AttiviContatto[] {
  const seg = String(opts.segmento ?? "tutti").trim().toLowerCase()
  const wantedSesso = parseSessoFiltro(opts.sesso)
  const wantedCat = (opts.categorie ?? []).map(normalizeCategoriaAttiviMsg).filter(Boolean)
  const wantedPiani = (opts.piani ?? []).map((x) => x.trim()).filter(Boolean)
  const q = String(opts.q ?? "").trim().toLowerCase()
  return all.filter((c) => {
    if (seg === "adulti" && c.segmento !== "adulti") return false
    if (seg === "bambini" && c.segmento !== "bambini") return false
    if (wantedSesso && c.sesso !== wantedSesso) return false
    const prods = prodottiDi(c)
    if (wantedPiani.length) {
      if (!prods.some((p) => wantedPiani.includes(p.piano) || wantedPiani.includes(`${p.categoria}|||${p.piano}`))) {
        return false
      }
    } else if (wantedCat.length) {
      const blob = contattoAttiviBlob(c)
      if (!wantedCat.some((w) => wantedTipologiaMatch(blob, w))) return false
    }
    if (q) {
      const hayNome = `${c.nome} ${c.email ?? ""}`.toLowerCase()
      const prodHit = prods.some(
        (p) =>
          p.piano.toLowerCase().includes(q) ||
          p.categoria.toLowerCase().includes(q) ||
          (p.macro ?? "").toLowerCase().includes(q)
      )
      if (!hayNome.includes(q) && !prodHit) return false
    }
    return true
  })
}

function parseCategorieParam(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean)
  const s = String(raw ?? "").trim()
  if (!s) return []
  return s.split(/[,;|]/).map((x) => x.trim()).filter(Boolean)
}

/** Admin: elenco contatti attivi (email/SMS) per filtri adulti/bambini/categoria. */
export async function getAbbonamentiAttiviContatti(req: Request, res: Response) {
  try {
    const { date, key } = parseAsOf(req)
    const consulenteQ = typeof req.query.consulente === "string" ? req.query.consulente.trim() : ""
    const idConsultant = consulenteQ ? await resolveConsultantId(consulenteQ) : undefined
    const loaded = await loadAttiviContatti(date, idConsultant)
    const all = [...loaded.rows].sort((a, b) => a.nome.localeCompare(b.nome, "it"))
    const tipologie = Array.from(
      new Set(
        [
          ...all.flatMap((c) => (c.prodotti ?? []).map((p) => p.categoria)),
          ...all.flatMap((c) => (c.prodotti ?? []).map((p) => p.piano)),
          ...loaded.categorie,
          ...loaded.piani,
        ].filter((x) => x && !x.toUpperCase().includes("DANZA") && !x.toUpperCase().includes("STAFF"))
      )
    ).sort((a, b) => a.localeCompare(b, "it"))
    res.json({
      asOf: key,
      totale: all.length,
      conEmail: all.filter((r) => r.email).length,
      conTelefono: all.filter((r) => r.telefono).length,
      categorie: tipologie,
      piani: loaded.piani,
      rows: all,
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/**
 * Ex / scaduti come nel gestionale (ricerca 6 − ricerca 7 sul listino spuntato):
 * ha almeno un abbonamento listino con DataFine prima di oggi, e NON ha un
 * abbonamento dello stesso listino ancora valido. Un danza/kids/PT attivo non
 * toglie chi è scaduto in palestra. Chi ha rinnovato il listino esce dalla lista.
 */
let scadutiContattiCacheSlot: { key: string; at: number; data: AttiviContattiLoaded } | null = null

type ScadutiLoadOpts = {
  segmento?: string
  sesso?: string
  q?: string
  gruppi?: string[]
  piani?: string[]
  idConsultant?: string
}

function scadutiFiltroKey(asOfKey: string, opts: ScadutiLoadOpts): string {
  const gruppi = (opts.gruppi ?? []).map((x) => x.trim()).filter(Boolean).sort().join(",")
  const piani = (opts.piani ?? []).map((x) => x.trim()).filter(Boolean).sort().join(",")
  return `ex-v11-${asOfKey}|${opts.idConsultant ?? ""}|${opts.segmento ?? ""}|${opts.sesso ?? ""}|${opts.q ?? ""}|${gruppi}|${piani}`
}

async function scadutiConsultantIdFromReq(req: Request, bodyConsulente?: string): Promise<string | undefined> {
  const u = getScopedUser(req)
  if (u.role === "operatore") {
    return resolveConsultantId(getOperatoreConsulenteNome(req) ?? undefined)
  }
  const q = String(bodyConsulente ?? req.query.consulente ?? "").trim()
  return q ? resolveConsultantId(q) : undefined
}

async function loadScadutiContatti(date: Date, opts: ScadutiLoadOpts = {}): Promise<AttiviContattiLoaded> {
  const parts = toDateParts(date)
  const asOfKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
  const key = scadutiFiltroKey(asOfKey, opts)
  const now = Date.now()
  if (scadutiContattiCacheSlot && scadutiContattiCacheSlot.key === key && now - scadutiContattiCacheSlot.at < 60_000) {
    return scadutiContattiCacheSlot.data
  }
  if (!gestionaleSql.isGestionaleConfigured()) return { rows: [], categorie: [], piani: [] }
  const segRaw = String(opts.segmento ?? "adulti").trim().toLowerCase()
  const ambito = segRaw === "bambini" ? "bambini" : segRaw === "tutti" ? undefined : "adulti"
  const rawRows = await gestionaleSql.queryAbbonamentiScadutiEx(asOfKey, {
    ambito,
    q: opts.q,
    gruppi: opts.gruppi,
    piani: opts.piani,
    idConsultant: opts.idConsultant,
  })
  const pairs = rawRows.map((row) => ({ row, a: rowToAbbonamento(row) }))

  const adultiCategoriaEscluse = new Set([
    "QUOTE DANZA",
    "DANZA ADULTI",
    "DANZA BAMBINI",
    "PROFESSIONALE",
    "INVITO",
    "ABBONAMENTI STAFF",
  ])
  const isEsclusaLista = (a: Abbonamento) => {
    if (isAbbonamentoStaff(a) || isAbbonamentoPersonalTrainer(a)) return true
    const n = normalizeCategoriaAttiviMsg(categoriaLabelAttiviMsg(a))
    const macro = normalizeCategoriaAttiviMsg(a.macroCategoriaDescrizione ?? "")
    const piano = normalizeCategoriaAttiviMsg(`${a.pianoNome ?? ""} ${a.abbonamentoDescrizione ?? ""}`)
    if (isArchivioProdottiVecchi(macro, n, `${macro} ${n} ${piano}`)) return true
    if (n.includes("TESSERAMENT") || macro.includes("TESSERAMENT") || piano.includes("TESSERAMENT")) return true
    if (macro.includes("VARIE") || n === "GYMPAY" || n.includes("BEACTIVE")) return true
    return (
      adultiCategoriaEscluse.has(n) ||
      adultiCategoriaEscluse.has(macro) ||
      n.includes("STAFF") ||
      macro.includes("STAFF") ||
      n.includes("DANZA") ||
      macro.includes("DANZA")
    )
  }

  const minFine = (() => {
    const p = parseYmdKey(asOfKey)
    if (!p) return "2018-01-01"
    return `${p.year - 1}-${pad2(p.month)}-${pad2(p.day)}`
  })()
  const scadutiPairs = pairs.filter((pair) => {
    const id = String(pair.a.clienteId ?? "").trim()
    if (!id) return false
    if (isEsclusaLista(pair.a)) return false
    const fine = abbonamentoGiornoKey(pair.a.dataFine)
    return Boolean(fine && fine < asOfKey && fine >= minFine)
  })

  const toContact = (pair: (typeof pairs)[0], segmento: "adulti" | "bambini"): AttiviContatto => {
    const c = pickEmailTelFromAbbRow(pair.row)
    const cat = categoriaLabelAttiviMsg(pair.a).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
    const piano = (pair.a.abbonamentoDescrizione ?? pair.a.pianoNome ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
    const macroRaw = String(
      pair.a.macroCategoriaDescrizione ??
        pair.row.MacroCategoriaAbbonamentoDescrizione ??
        pair.row.Tipo ??
        pair.row.TipoDescrizione ??
        pair.row.Cartella ??
        ""
    ).trim()
    const clienteId = String(pair.a.clienteId ?? "").trim() || `abb:${pair.a.id}`
    const nome = pair.a.clienteNome || "—"
    const { cognome, nomeProprio } = splitNominativoAbb(pair.row, nome === "—" ? "" : nome)
    const prodotto: AttiviProdotto = { macro: macroRaw, categoria: cat, piano: piano || cat }
    return {
      clienteId,
      nome,
      cognome,
      nomeProprio,
      email: c.email,
      telefono: c.telefono,
      segmento,
      sesso: normalizeSessoCliente(pair.row, nome === "—" ? "" : nome),
      categoria: cat,
      categorie: [cat],
      piano: prodotto.piano,
      macro: macroRaw,
      prodotti: [prodotto],
      dataFine: abbonamentoGiornoKey(pair.a.dataFine),
    }
  }

  const mergeByCliente = (list: AttiviContatto[]): AttiviContatto[] => {
    const m = new Map<string, AttiviContatto>()
    for (const c of list) {
      const id = c.clienteId
      if (!id) continue
      const prev = m.get(id)
      if (!prev) {
        m.set(id, { ...c, categorie: [...c.categorie], prodotti: c.prodotti.map((x) => ({ ...x })) })
        continue
      }
      if (!prev.email && c.email) prev.email = c.email
      if (!prev.telefono && c.telefono) prev.telefono = c.telefono
      if (!prev.macro && c.macro) prev.macro = c.macro
      if (!prev.sesso && c.sesso) prev.sesso = c.sesso
      if (!prev.cognome && c.cognome) prev.cognome = c.cognome
      if (!prev.nomeProprio && c.nomeProprio) prev.nomeProprio = c.nomeProprio
      if (c.segmento === "adulti") prev.segmento = "adulti"
      if ((c.dataFine ?? "") > (prev.dataFine ?? "")) prev.dataFine = c.dataFine
      for (const cat of c.categorie) {
        if (!prev.categorie.includes(cat)) prev.categorie.push(cat)
      }
      for (const pr of c.prodotti) {
        const k = `${pr.categoria}|||${pr.piano}`
        if (!prev.prodotti.some((x) => `${x.categoria}|||${x.piano}` === k)) prev.prodotti.push({ ...pr })
      }
      prev.categoria = prev.prodotti[0]?.categoria || prev.categoria
      prev.piano = prev.prodotti.map((x) => x.piano).filter(Boolean).join(" · ")
      prev.macro = prev.prodotti[0]?.macro || prev.macro
    }
    return Array.from(m.values())
  }

  const adultiRaw =
    ambito === "bambini" ? [] : scadutiPairs.filter((pair) => isAbbonamentoAdultiListino(pair.a))
  const bambiniRaw =
    ambito === "adulti"
      ? []
      : scadutiPairs.filter((pair) => isAbbonamentoBambiniListino(pair.a))
  const rows = mergeByCliente([
    ...adultiRaw.map((pair) => toContact(pair, "adulti")),
    ...bambiniRaw.map((pair) => toContact(pair, "bambini")),
  ])
  const categorie = Array.from(
    new Set(
      rows
        .flatMap((c) => (c.categorie ?? [c.categoria]).map((x) => x.trim()))
        .filter((x) => x && !x.toUpperCase().includes("DANZA") && !x.toUpperCase().includes("STAFF"))
    )
  ).sort((a, b) => a.localeCompare(b, "it"))
  const piani = Array.from(
    new Set(
      rows
        .flatMap((c) => (c.prodotti ?? []).map((pr) => pr.piano).filter(Boolean))
        .filter((x) => {
          const n = normalizeCategoriaAttiviMsg(x)
          return x && !n.includes("DANZA") && !n.includes("STAFF")
        })
    )
  ).sort((a, b) => a.localeCompare(b, "it"))
  const data: AttiviContattiLoaded = { rows, categorie, piani }
  scadutiContattiCacheSlot = { key, at: now, data }
  return data
}

function sortScadutiContatti(list: AttiviContatto[]): AttiviContatto[] {
  return [...list].sort((a, b) => {
    const fine = (b.dataFine ?? "").localeCompare(a.dataFine ?? "")
    if (fine) return fine
    const c = (a.cognome || "").localeCompare(b.cognome || "", "it")
    if (c) return c
    return (a.nomeProprio || a.nome).localeCompare(b.nomeProprio || b.nome, "it")
  })
}

/** Catalogo gruppi/prodotti degli scaduti (non solo il listino ancora in vigore). */
export async function getAbbonamentiScadutiCatalogo(req: Request, res: Response) {
  try {
    const { key } = parseAsOf(req)
    if (!gestionaleSql.isGestionaleConfigured()) {
      res.json({ asOf: key, prodotti: [] as gestionaleSql.CatalogoProdottoAbb[] })
      return
    }
    const prodotti = await gestionaleSql.queryAbbonamentiCatalogoProdotti(key)
    res.json({ asOf: key, prodotti })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Ex / scaduti (niente rinnovo in corso). Le consulenti vedono solo i propri. */
export async function getAbbonamentiScadutiContatti(req: Request, res: Response) {
  try {
    const { date, key } = parseAsOf(req)
    const segmento = String(req.query.segmento ?? "adulti").trim().toLowerCase()
    const sesso = String(req.query.sesso ?? "").trim()
    const q = String(req.query.q ?? "").trim()
    const gruppi = parseCategorieParam(req.query.gruppi ?? req.query.gruppo)
    const piani = parseCategorieParam(req.query.piani)
    const idConsultant = await scadutiConsultantIdFromReq(req)
    if (getScopedUser(req).role === "operatore" && !idConsultant) {
      res.json({ asOf: key, totale: 0, conEmail: 0, conTelefono: 0, categorie: [], piani: [], rows: [] })
      return
    }
    const loaded = await loadScadutiContatti(date, { segmento, sesso, q, gruppi, piani, idConsultant })
    const filtered = filterAttiviContatti(loaded.rows, {
      segmento,
      sesso,
      q,
      piani,
      categorie: gruppi,
    })
    const all = sortScadutiContatti(filtered)
    const tipologie = Array.from(
      new Set(
        [
          ...all.flatMap((c) => (c.prodotti ?? []).map((pr) => pr.categoria)),
          ...all.flatMap((c) => (c.prodotti ?? []).map((pr) => pr.piano)),
          ...loaded.categorie,
          ...loaded.piani,
        ].filter((x) => x && !x.toUpperCase().includes("DANZA") && !x.toUpperCase().includes("STAFF"))
      )
    ).sort((a, b) => a.localeCompare(b, "it"))
    res.json({
      asOf: key,
      totale: all.length,
      conEmail: all.filter((r) => r.email).length,
      conTelefono: all.filter((r) => r.telefono).length,
      categorie: tipologie,
      piani: loaded.piani,
      rows: all,
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

function sleepMs(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

const ATTIVI_IMAGE_MAX = 8 * 1024 * 1024
const ATTIVI_IMAGE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"])

function safeImageName(raw: string, ext: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? `locandina${ext}`
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80)
  const name = cleaned || `locandina${ext}`
  return /\.(jpe?g|png|webp|gif)$/i.test(name) ? name : `${name}${ext}`
}

function parseAttiviImmagine(raw: unknown):
  | { filename: string; contentType: string; buffer: Buffer }
  | { error: string }
  | null {
  if (raw == null) return null
  if (typeof raw !== "object") return { error: "Grafica non valida" }
  const o = raw as { filename?: string; contentType?: string; dataBase64?: string }
  let b64 = String(o.dataBase64 ?? "").trim()
  if (!b64) return null
  const dataUrl = b64.match(/^data:([^;]+);base64,(.+)$/i)
  let contentType = String(o.contentType ?? "").trim().toLowerCase()
  if (dataUrl) {
    if (!contentType) contentType = dataUrl[1]!.toLowerCase()
    b64 = dataUrl[2]!
  }
  if (contentType === "image/jpg") contentType = "image/jpeg"
  if (!ATTIVI_IMAGE_TYPES.has(contentType)) {
    return { error: "Formato grafica non valido (usa JPG, PNG, WebP o GIF)" }
  }
  let buffer: Buffer
  try {
    buffer = Buffer.from(b64, "base64")
  } catch {
    return { error: "Grafica non leggibile" }
  }
  if (!buffer.length) return { error: "Grafica vuota" }
  if (buffer.length > ATTIVI_IMAGE_MAX) return { error: "Grafica troppo pesante (max 8 MB)" }
  const ext =
    contentType === "image/png"
      ? ".png"
      : contentType === "image/webp"
        ? ".webp"
        : contentType === "image/gif"
          ? ".gif"
          : ".jpg"
  return {
    filename: safeImageName(String(o.filename ?? `locandina${ext}`), ext),
    contentType,
    buffer,
  }
}

/** Admin: invio email SMTP o SMS SMSHosting ai contatti attivi selezionati. */
export async function postAbbonamentiAttiviInvia(req: Request, res: Response) {
  try {
    const body = (req.body ?? {}) as {
      asOf?: string
      segmento?: string
      sesso?: string
      categorie?: string[] | string
      piani?: string[] | string
      clienteIds?: string[]
      channel?: string
      subject?: string
      text?: string
      confirm?: boolean
      consulente?: string
      elenco?: string
      gruppi?: string[] | string
      q?: string
      immagine?: { filename?: string; contentType?: string; dataBase64?: string }
      /** URL al clic sulla locandina (sul cellulare evita il popup foto). */
      linkOfferta?: string
      /** Se valorizzato: invia solo a questo indirizzo, nessuno degli abbonati. */
      testTo?: string
    }
    const testTo = String(body.testTo ?? "").trim()
    if (!testTo && !body.confirm) {
      return res.status(400).json({ message: "Conferma obbligatoria (confirm: true)" })
    }
    const channel = String(body.channel ?? "").trim().toLowerCase()
    if (channel !== "email" && channel !== "sms") {
      return res.status(400).json({ message: "channel deve essere email oppure sms" })
    }
    const text = String(body.text ?? "").trim()
    if (!text) return res.status(400).json({ message: "Testo messaggio obbligatorio" })
    if (channel === "sms" && text.length > SMS_MAX_CHARS) {
      return res.status(400).json({
        message: `SMS: massimo ${SMS_MAX_CHARS} caratteri (1 SMS). Con locandina il link alla landing conta nel totale.`,
      })
    }
    if (channel === "email" && text.length > 20_000) {
      return res.status(400).json({ message: "Email: testo troppo lungo" })
    }
    const subject = String(body.subject ?? "").trim().slice(0, 300)
    if (channel === "email" && !subject) {
      return res.status(400).json({ message: "Oggetto email obbligatorio" })
    }
    const parsedImage = parseAttiviImmagine(body.immagine)
    if (parsedImage && "error" in parsedImage) {
      return res.status(400).json({ message: parsedImage.error })
    }
    const locandina = parsedImage && "buffer" in parsedImage ? parsedImage : null
    const linkOfferta =
      String(body.linkOfferta ?? "").trim() || firstHttpUrl(text) || undefined

    if (channel === "email" && !isSmtpConfigured()) {
      return res.status(503).json({
        message: "Casella email non configurata (SMTP_HOST / SMTP_USER / SMTP_PASS).",
      })
    }
    const landing =
      channel === "sms" && locandina
        ? saveCampagnaLanding({
            buffer: locandina.buffer,
            contentType: locandina.contentType,
            filename: locandina.filename,
            href: linkOfferta,
            req,
          })
        : null
    const locandinaUrl =
      channel === "email" && locandina
        ? saveCampagnaLocandina({
            buffer: locandina.buffer,
            contentType: locandina.contentType,
            filename: locandina.filename,
            href: linkOfferta,
            req,
          })
        : landing?.imageUrl
    const smsText = channel === "sms" ? composeSmsText(text, landing?.landingUrl) : text
    if (channel === "sms" && smsText.length > SMS_MAX_CHARS) {
      return res.status(400).json({
        message: `SMS troppo lungo (${smsText.length} caratteri con il link landing). Massimo ${SMS_MAX_CHARS} per 1 SMS: accorcia il testo.`,
      })
    }
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (testTo) {
      const actorTest = getScopedUser(req)
      const userTest = String(actorTest.username ?? actorTest.nome ?? "").trim() || "admin"
      const logProva = (opts: {
        sent: boolean
        dest: string
        errors: string[]
        detail?: string
      }) => {
        try {
          attiviInviiStore.append({
            user: userTest,
            channel,
            subject: channel === "email" ? subject : "",
            text: channel === "sms" ? smsText : text,
            imageName: locandina?.filename,
            segmento: "prova",
            destinatari: 1,
            sent: opts.sent ? 1 : 0,
            failed: opts.sent ? 0 : 1,
            skipped: 0,
            errors: opts.errors,
            recipients: [
              {
                clienteId: "prova",
                nome: "Invio di prova",
                dest: opts.dest,
                esito: opts.sent ? "sent" : "failed",
                nota: "Prova: non inviato agli abbonati",
              },
            ],
          })
        } catch (e) {
          console.error("[ATTIVI-MSG] log prova non salvato:", (e as Error)?.message ?? e)
        }
      }

      if (channel === "sms") {
        if (!isSmsConfigured()) {
          return res.status(503).json({ message: "SMSHosting non configurato (SMS_PROVIDER=smshosting e credenziali)" })
        }
        if (isSmsSandboxMode()) {
          return res.status(503).json({ message: "SMS in sandbox: disattiva SMSHOSTING_SANDBOX per invii reali" })
        }
        const out = await sendSms({ to: testTo, text: smsText })
        const err = out.sent ? [] : [out.detail ?? "SMS non inviato"]
        logProva({ sent: out.sent, dest: out.e164 ?? testTo, errors: err })
        if (!out.sent) {
          const msg =
            out.detail === "numero_non_valido"
              ? "Cellulare di prova non valido (es. 3471234567)"
              : out.detail ?? "Invio di prova SMS non riuscito"
          return res.status(502).json({
            message: msg,
            ok: false,
            channel: "sms",
            destinatari: 1,
            sent: 0,
            failed: 1,
            skipped: 0,
            errors: err,
            test: true,
          })
        }
        return res.json({
          ok: true,
          channel: "sms",
          destinatari: 1,
          sent: 1,
          failed: 0,
          skipped: 0,
          errors: [] as string[],
          test: true,
        })
      }

      if (channel !== "email") {
        return res.status(400).json({ message: "Invio di prova: channel deve essere email oppure sms" })
      }
      if (!emailOk.test(testTo)) {
        return res.status(400).json({ message: "Email di prova non valida" })
      }
      const campaign = campagneMailBody(req, text, Boolean(locandina), linkOfferta, locandinaUrl)
      const out = await sendCampagnaEmails({
        emails: [testTo],
        subject,
        html: campaign.html,
        text: campaign.text,
        bodyText: text,
        imageUrl: locandinaUrl,
        linkUrl: linkOfferta || firstHttpUrl(text),
        unsubUrl: campaign.unsubUrl,
      }).then((r) => {
        const row = r.results.get(testTo.toLowerCase())
        return {
          sent: Boolean(row?.sent),
          detail: row?.nota ?? r.errors[0],
        }
      })
      logProva({
        sent: out.sent,
        dest: testTo,
        errors: out.sent ? [] : [out.detail ?? "Invio non accettato"],
      })
      if (!out.sent) {
        return res.status(502).json({
          message: out.detail ?? "Invio di prova non riuscito",
          ok: false,
          channel: "email",
          destinatari: 1,
          sent: 0,
          failed: 1,
          skipped: 0,
          errors: [out.detail ?? "Invio non accettato"],
          test: true,
        })
      }
      return res.json({
        ok: true,
        channel: "email",
        destinatari: 1,
        sent: 1,
        failed: 0,
        skipped: 0,
        errors: [] as string[],
        test: true,
      })
    }
    if (channel === "sms") {
      if (!isSmsConfigured()) {
        return res.status(503).json({ message: "SMSHosting non configurato (SMS_PROVIDER=smshosting e credenziali)" })
      }
      if (isSmsSandboxMode()) {
        return res.status(503).json({ message: "SMS in sandbox: disattiva SMSHOSTING_SANDBOX per invii reali" })
      }
    }

    const asOfRaw = String(body.asOf ?? "").trim()
    const fakeReq = { query: { asOf: asOfRaw } } as unknown as Request
    const { date } = parseAsOf(fakeReq)
    const elenco = String(body.elenco ?? "attivi").trim().toLowerCase() === "scaduti" ? "scaduti" : "attivi"
    const categorie = parseCategorieParam(elenco === "scaduti" ? (body.gruppi ?? body.categorie) : body.categorie)
    const piani = parseCategorieParam(body.piani)
    const qFiltro = String(body.q ?? "").trim()
    let rows
    const idConsultant = await scadutiConsultantIdFromReq(req, String(body.consulente ?? "").trim())
    if (elenco === "scaduti") {
      if (getScopedUser(req).role === "operatore" && !idConsultant) {
        return res.status(403).json({ message: "Consulente non associata all'account" })
      }
      const loaded = await loadScadutiContatti(date, {
        segmento: body.segmento,
        sesso: body.sesso,
        q: qFiltro,
        gruppi: categorie,
        piani,
        idConsultant,
      })
      rows = loaded.rows
    } else {
      if (getScopedUser(req).role === "operatore") {
        return res.status(403).json({ message: "Invio attivi riservato all'admin" })
      }
      const loaded = await loadAttiviContatti(date, idConsultant)
      rows = filterAttiviContatti(loaded.rows, { segmento: body.segmento, categorie, piani, sesso: body.sesso })
    }
    const ids = Array.isArray(body.clienteIds)
      ? body.clienteIds.map((x) => String(x).trim()).filter(Boolean)
      : []
    if (ids.length === 0) {
      return res.status(400).json({ message: "Seleziona almeno un destinatario dall'elenco" })
    }
    const allow = new Set(ids)
    rows = rows.filter((r) => allow.has(r.clienteId))
    if (rows.length === 0) {
      return res.status(400).json({ message: "Nessun destinatario con i filtri scelti" })
    }
    if (rows.length > 4000) {
      return res.status(400).json({
        message: `Troppi destinatari (${rows.length}). Restringi i filtri (max 4000 per richiesta).`,
      })
    }

    let sent = 0
    let failed = 0
    let skipped = 0
    const errors: string[] = []
    const recipients: AttiviInvioRecipient[] = []

    const actor = getScopedUser(req)
    const userLabel = String(actor.username ?? actor.nome ?? "").trim() || "admin"
    const autoBlacklist = new Set<string>()

    const mark = (
      r: (typeof rows)[number],
      esito: AttiviInvioRecipient["esito"],
      dest: string | null,
      nota?: string,
    ) => {
      recipients.push({ clienteId: r.clienteId, nome: r.nome, dest, esito, nota })
      if (esito === "sent") sent++
      else if (esito === "failed") failed++
      else skipped++
    }

    if (channel === "email") {
      const byEmail = new Map<string, typeof rows>()
      for (const r of rows) {
        const e = (r.email ?? "").trim()
        if (!e) {
          mark(r, "skipped", null, "Nessuna email in anagrafica")
          continue
        }
        if (!emailOk.test(e)) {
          mark(r, "skipped", e, "Email non valida")
          continue
        }
        const k = e.toLowerCase()
        if (mailBlacklistStore.has(k)) {
          mark(r, "skipped", e, "Blacklist: ha annullato l'iscrizione")
          continue
        }
        const list = byEmail.get(k) ?? []
        list.push(r)
        byEmail.set(k, list)
      }
      const emails = Array.from(byEmail.keys())
      await addSmshostingEmailBlacklist(mailBlacklistStore.list().map((r) => r.email))
      if (emails.length === 0) {
        if (skipped > 0) {
          try {
            attiviInviiStore.append({
              user: userLabel,
              channel,
              subject,
              text,
              imageName: locandina?.filename,
              segmento: String(body.segmento ?? "").trim() || undefined,
              piani: piani.length ? piani : undefined,
              destinatari: rows.length,
              sent: 0,
              failed: 0,
              skipped,
              errors: [],
              recipients,
            })
          } catch (e) {
            console.error("[ATTIVI-MSG] log non salvato:", (e as Error)?.message ?? e)
          }
          return res.json({
            ok: true,
            channel,
            destinatari: rows.length,
            sent: 0,
            failed: 0,
            skipped,
            errors: [] as string[],
          })
        }
        return res.status(400).json({ message: "Nessuna email valida nei destinatari selezionati" })
      }
      const campaign = campagneMailBody(req, text, Boolean(locandina), linkOfferta, locandinaUrl)
      const out = await sendCampagnaEmails({
        emails,
        subject,
        html: campaign.html,
        text: campaign.text,
        bodyText: text,
        imageUrl: locandinaUrl,
        linkUrl: linkOfferta || firstHttpUrl(text),
        unsubUrl: campaign.unsubUrl,
      })
      for (const det of out.errors) {
        if (errors.length < 8) errors.push(det)
      }
      for (const em of emails) {
        const row = out.results.get(em) ?? { sent: false, nota: "esito mancante" }
        if (row.skipped) autoBlacklist.add(em)
        for (const r of byEmail.get(em) ?? []) {
          mark(r, row.skipped ? "skipped" : row.sent ? "sent" : "failed", r.email, row.nota)
        }
      }
    } else {
      const byPhone = new Map<string, { raw: string; rows: typeof rows }>()
      for (const r of rows) {
        const t = (r.telefono ?? "").trim()
        const k = t.replace(/\D/g, "")
        if (!t || !k) {
          mark(r, "skipped", null, "Nessun cellulare in anagrafica")
          continue
        }
        if (elenco === "scaduti") {
          const e = (r.email ?? "").trim()
          if (e && emailOk.test(e)) {
            mark(r, "skipped", t, "Ha email: newsletter, non SMS")
            continue
          }
        }
        const prev = byPhone.get(k)
        if (prev) prev.rows.push(r)
        else byPhone.set(k, { raw: t, rows: [r] })
      }
      const phones = Array.from(byPhone.values())
      if (phones.length === 0) {
        return res.status(400).json({ message: "Nessun cellulare valido nei destinatari selezionati" })
      }
      const parallel = 6
      for (let i = 0; i < phones.length; i += parallel) {
        const part = phones.slice(i, i + parallel)
        const outs = await Promise.all(part.map((p) => sendSms({ to: p.raw, text: smsText })))
        for (let j = 0; j < outs.length; j++) {
          const o = outs[j]!
          const pack = part[j]!
          if (!o.sent && o.detail && errors.length < 8) {
            errors.push(`${pack.raw}: ${o.detail}`)
          }
          for (const r of pack.rows) {
            if (o.sent) mark(r, "sent", r.telefono, "SMSHosting ha accettato")
            else mark(r, "failed", r.telefono, o.detail ?? "SMS non inviato")
          }
        }
        if (i + parallel < phones.length) await sleepMs(80)
      }
    }

    if (autoBlacklist.size) {
      try {
        mailBlacklistStore.addMany([...autoBlacklist], {
          source: "smshosting",
          note: "Già in blacklist SMSHosting",
          user: userLabel,
        })
      } catch (e) {
        console.error("[ATTIVI-MSG] blacklist auto non salvata:", (e as Error)?.message ?? e)
      }
    }
    try {
      attiviInviiStore.append({
        user: userLabel,
        channel,
        subject: channel === "email" ? subject : "",
        text: channel === "sms" ? smsText : text,
        imageName: locandina?.filename,
        segmento: String(body.segmento ?? "").trim() || undefined,
        piani: piani.length ? piani : undefined,
        destinatari: rows.length,
        sent,
        failed,
        skipped,
        errors,
        recipients,
      })
    } catch (e) {
      console.error("[ATTIVI-MSG] log non salvato:", (e as Error)?.message ?? e)
    }
    console.log("[ATTIVI-MSG]", {
      user: userLabel,
      channel,
      destinatari: rows.length,
      sent,
      failed,
      skipped,
    })

    return res.json({
      ok: failed === 0,
      channel,
      destinatari: rows.length,
      sent,
      failed,
      skipped,
      errors,
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Admin: storico invii email/SMS dalla pagina Attivi. */
export async function getAbbonamentiAttiviInvii(req: Request, res: Response) {
  try {
    const limit = Number((req.query as Record<string, unknown>).limit ?? 40)
    const invii = attiviInviiStore.list(limit).map((row) => ({
      id: row.id,
      at: row.at,
      user: row.user,
      channel: row.channel,
      subject: row.subject,
      text: row.text,
      segmento: row.segmento,
      piani: row.piani,
      destinatari: row.destinatari,
      sent: row.sent,
      failed: row.failed,
      skipped: row.skipped,
      errors: row.errors,
      recipients: row.recipients,
    }))
    res.json({ invii })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Admin: elimina un invio dallo storico. */
export async function deleteAbbonamentiAttiviInvio(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").trim()
    if (!id) return res.status(400).json({ message: "Id invio mancante" })
    const ok = attiviInviiStore.remove(id)
    if (!ok) return res.status(404).json({ message: "Invio non trovato" })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Admin: svuota tutto lo storico invii. */
export async function deleteAbbonamentiAttiviInvii(_req: Request, res: Response) {
  try {
    const removed = attiviInviiStore.clear()
    res.json({ ok: true, removed })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Danza: abbonamenti attivi oggi filtrati su categoria DANZA (drilldown client). */
export async function getDanzaAttiviOggi(req: Request, res: Response) {
  try {
    const now = new Date()
    const todayIso = now.toISOString().slice(0, 10)
    let rawRows: Record<string, unknown>[] = []
    if (gestionaleSql.isGestionaleConfigured()) {
      rawRows = await gestionaleSql.queryAbbonamenti(undefined)
    } else {
      const { mockAbbonamenti } = await import("../data/mock-gestionale.js")
      // Mock: ricostruiamo righe "raw" minime partendo dal tipo Abbonamento.
      rawRows = mockAbbonamenti.map((a) => ({
        IDIscrizione: a.id,
        IDUtente: a.clienteId,
        ClienteCognome: (a.clienteNome ?? "").split(" ").slice(0, 1).join(" "),
        ClienteNome: (a.clienteNome ?? "").split(" ").slice(1).join(" "),
        ClienteEmail: "",
        ClienteSms: "",
        AbbonamentoDescrizione: a.abbonamentoDescrizione ?? a.pianoNome,
        CategoriaAbbonamentoDescrizione: a.categoriaAbbonamentoDescrizione ?? "DANZA",
        MacroCategoriaAbbonamentoDescrizione: a.macroCategoriaDescrizione ?? "",
        DataInizio: a.dataInizio,
        DataFine: a.dataFine,
        Totale: a.prezzo,
        // Mock pagamento: consideriamo non pagato.
        ImportoPagato: 0,
        DaPagare: a.prezzo,
        Residuo: a.prezzo,
        StatoPagamento: "NON PAGATO",
      }))
    }

    const norm = (s: string) =>
      s
        .toUpperCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/\s+/g, " ")
        .trim()
    const isDanzaRow = (row: Record<string, unknown>, a: Abbonamento) => {
      const cat = norm(String(row.CategoriaAbbonamentoDescrizione ?? a.categoriaAbbonamentoDescrizione ?? a.categoria ?? ""))
      const macro = norm(String(row.MacroCategoriaAbbonamentoDescrizione ?? a.macroCategoriaDescrizione ?? ""))
      const piano = norm(String(row.AbbonamentoDescrizione ?? a.pianoNome ?? ""))
      return cat === "DANZA" || cat.includes("DANZA") || macro.includes("DANZA") || piano.includes("DANZA")
    }

    const pick = (raw: any, keys: string[]) => {
      for (const k of keys) {
        const v = raw?.[k]
        if (v == null) continue
        const s = String(v).trim()
        if (s) return s
      }
      return null
    }

    const pickNum = (raw: any, keys: string[]): number | null => {
      for (const k of keys) {
        const v = raw?.[k]
        if (v == null || String(v).trim() === "") continue
        const n = typeof v === "number" ? v : Number(String(v).replace(",", "."))
        if (Number.isFinite(n)) return n
      }
      return null
    }

    type DanzaItem = {
      idIscrizione: string
      clienteId: string
      clienteNome: string
      email: string | null
      telefono: string | null
      abbonamento: string | null
      categoria: string
      microcategoria: string
      scadenza: string | null
      dataInizio: string // YYYY-MM-DD
      dataFine: string // YYYY-MM-DD
      totale: number
      pagato: number
      daPagare: number
    }

    const parseItDateOnly = (v: unknown): string | null => {
      if (v == null) return null
      const s = String(v).trim()
      if (!s) return null
      // placeholder comuni per "non pagato"
      if (s === "0" || s === "0.00.00" || s === "0,00,00" || s === "00/00/0000" || s === "00/00/0000 0.00.00") return null
      // es: "30/04/2026 0.00.00"
      const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/)
      if (m) {
        const iso = `${m[3]}-${m[2]}-${m[1]}`
        if (iso === "1900-01-01") return null
        return iso
      }
      const d = new Date(s as any)
      if (!Number.isNaN(d.getTime())) {
        const iso = d.toISOString().slice(0, 10)
        if (iso === "1900-01-01") return null
        // "0" su alcuni parser -> 1970-01-01
        if (iso === "1970-01-01" && (s === "0" || s === "0.0" || s === "0.00")) return null
        return iso
      }
      return null
    }

    const normKey = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "")
    const rowGetNorm = (row: any, wants: string[]): unknown => {
      const keys = Object.keys(row ?? {})
      if (!keys.length) return undefined
      const map = new Map<string, string>()
      for (const k of keys) map.set(normKey(k), k)
      for (const w of wants) {
        const hit = map.get(normKey(w))
        if (hit != null) return row[hit]
      }
      return undefined
    }

    let minDataInizioIso: string | null = null
    const itemsAll: DanzaItem[] = []
    const itemsDanza: DanzaItem[] = []
    const rateAggByIscrizione = new Map<string, { paid: number; due: number }>()
    const cassaPaidByIscrizione = new Map<string, number>()
    const totaleByIscrizione = new Map<string, number>()
    for (const row of rawRows) {
      const a = rowToAbbonamento(row)
      const di = String(a.dataInizio ?? "").slice(0, 10)
      const df = String(a.dataFine ?? "").slice(0, 10)
      if (!di || !df || di > todayIso || df < todayIso) continue
      const isDanza = isDanzaRow(row, a)
      if (!minDataInizioIso || di < minDataInizioIso) minDataInizioIso = di

      // Rate: preferiamo questa fonte se disponibile (Data Rata / Data Pagato / Abbonamenti Pagamenti Importo).
      const idIscrAgg =
        String(a.id ?? rowGetNorm(row, ["ID Iscrizione", "IDIscrizione", "IdIscrizione"]) ?? row.IDIscrizione ?? "").trim() ||
        String(row.IDIscrizione ?? "")

      // Regola richiesta: pagato = CassaMovimentiImporto, totale = Totale, daPagare = Totale - pagato (tutto sulla stessa riga/view)
      const totaleRow =
        pickNum(row, ["Totale", "totale", "Importo", "Prezzo"]) ??
        (() => {
          const v = rowGetNorm(row, ["Totale", "totale", "Importo", "Prezzo"])
          if (v == null || String(v).trim() === "") return null
          const n = typeof v === "number" ? v : Number(String(v).replace(",", "."))
          return Number.isFinite(n) ? n : null
        })()
      const cassaMovImpRow =
        pickNum(row, ["Cassa Movimenti Importo", "CassaMovimentiImporto", "CassaMovimenti Importo", "Cassamovimentiimporto"]) ??
        (() => {
          const v = rowGetNorm(row, ["Cassa Movimenti Importo", "CassaMovimentiImporto", "Cassamovimentiimporto"])
          if (v == null || String(v).trim() === "") return null
          const n = typeof v === "number" ? v : Number(String(v).replace(",", "."))
          return Number.isFinite(n) ? n : null
        })()
      if (idIscrAgg) {
        if (totaleRow != null && totaleRow > 0) {
          totaleByIscrizione.set(idIscrAgg, Math.max(totaleByIscrizione.get(idIscrAgg) ?? 0, totaleRow))
        }
        if (cassaMovImpRow != null && cassaMovImpRow >= 0) {
          cassaPaidByIscrizione.set(idIscrAgg, Math.max(cassaPaidByIscrizione.get(idIscrAgg) ?? 0, cassaMovImpRow))
        }
      }
      const rataIso = parseItDateOnly(
        rowGetNorm(row, ["Data Rata", "DataRata", "Abbonamenti Pagamenti Data Rata", "AbbonamentiPagamentiDataRata"])
      )
      const rataImporto =
        pickNum(row, [
          "Abbonamenti Pagamenti Importo",
          "AbbonamentiPagamentiImporto",
          "PagamentiImporto",
          "ImportoRata",
          "Importo Rata",
        ]) ??
        (() => {
          const v = rowGetNorm(row, [
            "Abbonamenti Pagamenti Importo",
            "AbbonamentiPagamentiImporto",
            "Abbonamenti_Pagamenti_Importo",
            "Pagamenti Importo",
            "PagamentiImporto",
            "ImportoRata",
            "Importo Rata",
            "Importo_Rata",
          ])
          if (v == null || String(v).trim() === "") return null
          const n = typeof v === "number" ? v : Number(String(v).replace(",", "."))
          return Number.isFinite(n) ? n : null
        })()

      // Pagato reale: usa CassaMovimentiImporto (se presente).
      const cassaMovImp =
        pickNum(row, ["Cassa Movimenti Importo", "CassaMovimentiImporto", "CassaMovimenti Importo", "CassaImporto"]) ??
        (() => {
          const v = rowGetNorm(row, ["Cassa Movimenti Importo", "CassaMovimentiImporto", "Cassamovimentiimporto"])
          if (v == null || String(v).trim() === "") return null
          const n = typeof v === "number" ? v : Number(String(v).replace(",", "."))
          return Number.isFinite(n) ? n : null
        })()
      // In alcune viste il campo Importo può contenere importo "previsto".
      // Quindi richiediamo anche un indicatore di movimento reale (data operazione o id movimento).
      const cassaMovIdIscr = String(rowGetNorm(row, ["Cassa Movimenti ID Iscrizione", "CassaMovimentiIDIscrizione"]) ?? "").trim()
      const cassaMovIdMov = String(
        rowGetNorm(row, ["IDCassaMovimenti", "IdCassaMovimenti", "CassaMovimentiId", "IDMovimento", "IdMovimento", "MovimentoId"]) ?? ""
      ).trim()
      // IMPORTANT: non usare "Data Operazione" come segnale, spesso è la data operazione dell'iscrizione.
      const hasMovimentoReale = !!cassaMovIdIscr || !!cassaMovIdMov
      const paidByCassa =
        hasMovimentoReale && cassaMovImp != null && (Number(cassaMovImp) || 0) > 0 ? (Number(cassaMovImp) || 0) : 0

      if (idIscrAgg && rataIso && rataImporto != null && rataImporto > 0) {
        // Considera solo rate nel periodo dell'abbonamento attivo
        if (rataIso >= di && rataIso <= df) {
          const cur = rateAggByIscrizione.get(idIscrAgg) ?? { paid: 0, due: 0 }
          // Se l'incasso in cassa è presente, conteggia pagato (al massimo l'importo rata). Altrimenti resta dovuto.
          if (paidByCassa > 0) cur.paid += Math.min(rataImporto, paidByCassa)
          else cur.due += rataImporto
          rateAggByIscrizione.set(idIscrAgg, cur)
        }
      }

      const email = pick(row, ["Email", "E_mail", "Mail", "ClienteEmail"])
      const telefono = pick(row, ["SMS", "Cellulare", "Telefono", "Telefono_1", "Telefono1", "ClienteSms"])
      const totale =
        pickNum(row, ["Totale", "Importo", "Prezzo"]) ??
        (Number(a.prezzo ?? 0) || 0)
      const pagatoRaw = pickNum(row, ["ImportoPagato", "Pagato", "Versato", "Incassato", "Acconto"])
      const daPagareRaw = pickNum(row, ["DaPagare", "ImportoDaPagare", "Residuo", "ResiduoEuro", "Rimanente", "SaldoResiduo"])

      const statoPagamento = String(
        row.StatoPagamento ?? row.StatoPag ?? row.Stato ?? row.Pagamento ?? row.EsitoPagamento ?? ""
      )
        .trim()
        .toLowerCase()

      let pagato = pagatoRaw
      let daPagare = daPagareRaw
      if (daPagare == null && pagato != null) daPagare = Math.max(0, totale - pagato)
      if (pagato == null && daPagare != null) pagato = Math.max(0, totale - daPagare)
      if (pagato == null && daPagare == null) {
        if (/\b(non pagat|da pagare|insolut|scopert)\b/.test(statoPagamento)) {
          pagato = 0
          daPagare = totale
        } else if (/\b(pagat|saldat|ok)\b/.test(statoPagamento)) {
          pagato = totale
          daPagare = 0
        } else {
          // Fallback storico in assenza di metadati pagamento.
          pagato = totale
          daPagare = 0
        }
      }
      pagato = Math.max(0, Number(pagato ?? 0) || 0)
      daPagare = Math.max(0, Number(daPagare ?? Math.max(0, totale - pagato)) || 0)

      const categoria = String(a.categoriaAbbonamentoDescrizione ?? row.CategoriaAbbonamentoDescrizione ?? "DANZA").trim() || "DANZA"
      const micro =
        String(row.AbbonamentoDurataDescrizione ?? row.AbbonamentoDescrizione ?? a.abbonamentoDescrizione ?? a.pianoNome ?? "").trim() ||
        "—"

      const it: DanzaItem = {
        idIscrizione: String(a.id ?? row["ID Iscrizione"] ?? row.IDIscrizione ?? "").trim() || String(row.IDIscrizione ?? ""),
        clienteId: String(a.clienteId ?? row.IDUtente ?? "").trim() || String(row.IDUtente ?? ""),
        clienteNome: String(a.clienteNome ?? "").trim() || "—",
        email,
        telefono,
        abbonamento: (a.abbonamentoDescrizione ?? a.pianoNome ?? null) as any,
        categoria,
        microcategoria: micro,
        scadenza: a.dataFine ? String(a.dataFine).slice(0, 10) : null,
        dataInizio: di,
        dataFine: df,
        totale,
        pagato,
        daPagare,
      }
      itemsAll.push(it)
      if (isDanza) itemsDanza.push(it)
    }

    // Se abbiamo rate per IDIscrizione, sono la fonte più affidabile.
    // pagato = somma rate con DataPagato valorizzata
    // daPagare = somma rate senza DataPagato
    for (const it of itemsAll) {
      const agg = rateAggByIscrizione.get(it.idIscrizione)
      if (!agg) continue
      const sum = (Number(agg.paid) || 0) + (Number(agg.due) || 0)
      if (sum <= 0) continue
      it.pagato = Math.max(0, Number(agg.paid) || 0)
      it.daPagare = Math.max(0, Number(agg.due) || 0)
      // Se il totale riga è incoerente, manteniamo comunque rate come verità.
      it.totale = Math.max(it.totale ?? 0, it.pagato + it.daPagare)
    }

    // Override finale (regola richiesta): pagato = CassaMovimentiImporto, totale = Totale, daPagare = Totale - pagato.
    // Se la view espone questi campi, sono la fonte di verità.
    for (const it of itemsAll) {
      if (!totaleByIscrizione.has(it.idIscrizione) && !cassaPaidByIscrizione.has(it.idIscrizione)) continue
      const tot = totaleByIscrizione.get(it.idIscrizione) ?? it.totale ?? 0
      const paid = cassaPaidByIscrizione.get(it.idIscrizione) ?? 0
      it.totale = Math.max(0, Number(tot) || 0)
      it.pagato = Math.max(0, Math.min(it.totale, Number(paid) || 0))
      it.daPagare = Math.max(0, it.totale - it.pagato)
    }

    // Allineamento "pagato / da pagare" con i movimenti di cassa (gestionale):
    // pagato = somma importo per IDIscrizione nel periodo [min(dataInizio), oggi]
    // daPagare = max(0, totale - pagato)
    // Applica solo se non abbiamo rate (altrimenti rischia di marcare pagato quando ci sono rate insolute).
    const hasAnyRate = rateAggByIscrizione.size > 0
    if (!hasAnyRate && gestionaleSql.isGestionaleConfigured() && minDataInizioIso) {
      const pagatoRows = await gestionaleSql.queryCassaMovimentiSumByIscrizione(minDataInizioIso, todayIso)
      const paidByIscrizione = new Map<string, number>()
      for (const r of pagatoRows) {
        const id = String((r as any)?.IDIscrizione ?? (r as any)?.idIscrizione ?? "").trim()
        if (!id) continue
        const tot = Number((r as any)?.Totale ?? (r as any)?.totale ?? 0) || 0
        paidByIscrizione.set(id, tot)
      }
      const hasAnyMatch = itemsAll.some((it) => paidByIscrizione.has(it.idIscrizione))

      if (hasAnyMatch) {
        for (const it of itemsAll) {
          const paid = paidByIscrizione.get(it.idIscrizione) ?? 0
          it.pagato = Math.max(0, paid)
          it.daPagare = Math.max(0, (it.totale ?? 0) - it.pagato)
        }
      } else {
        // Fallback robusto: attribuzione per cliente usando i movimenti nel range dell'abbonamento attivo.
        // Caso tipico: RVW_CassaMovimentiUtenti non espone/valorizza IDIscrizione.
        const clienteIds = [...new Set(itemsAll.map((it) => it.clienteId).filter(Boolean))].map(String)
        const movs = await gestionaleSql.queryCassaMovimentiLiteByClienteIds({
          from: minDataInizioIso,
          to: todayIso,
          clienteIds,
        })
        const movsByCliente = new Map<string, { t: number; imp: number }[]>()
        for (const m of movs) {
          const cid = String(m.clienteId ?? "").trim()
          if (!cid) continue
          const iso = m.dataOperazioneIso ? m.dataOperazioneIso.slice(0, 10) : null
          if (!iso) continue
          const imp = Number(m.importo ?? 0) || 0
          if (imp <= 0) continue
          const arr = movsByCliente.get(cid) ?? []
          arr.push({ t: Date.parse(`${iso}T00:00:00.000Z`), imp })
          movsByCliente.set(cid, arr)
        }
        for (const arr of movsByCliente.values()) arr.sort((a, b) => a.t - b.t)

        // Per ogni cliente: distribuisce i movimenti sugli abbonamenti attivi (ordinati per inizio),
        // rispettando il range date dell'abbonamento e senza superare il totale.
        const itemsByCliente = new Map<string, DanzaItem[]>()
        for (const it of itemsAll) {
          const arr = itemsByCliente.get(it.clienteId) ?? []
          arr.push(it)
          itemsByCliente.set(it.clienteId, arr)
        }
        for (const arr of itemsByCliente.values()) arr.sort((a, b) => a.dataInizio.localeCompare(b.dataInizio))

        for (const [cid, subs] of itemsByCliente.entries()) {
          const movArr = movsByCliente.get(cid) ?? []
          for (const it of subs) {
            it.pagato = 0
            it.daPagare = Math.max(0, it.totale ?? 0)
          }
          for (const mv of movArr) {
            // trova il primo abbonamento che include la data movimento e ha ancora residuo
            for (const it of subs) {
              const startT = Date.parse(`${it.dataInizio}T00:00:00.000Z`)
              const endT = Date.parse(`${it.dataFine}T23:59:59.999Z`)
              if (mv.t < startT || mv.t > endT) continue
              const due = Math.max(0, (it.totale ?? 0) - (it.pagato ?? 0))
              if (due <= 0) continue
              const take = Math.min(due, mv.imp)
              if (take <= 0) continue
              it.pagato = (it.pagato ?? 0) + take
              it.daPagare = Math.max(0, (it.totale ?? 0) - it.pagato)
              mv.imp -= take
              if (mv.imp <= 0) break
            }
          }
        }
      }
    }

    const byCategoria = new Map<string, DanzaItem[]>()
    for (const it of itemsDanza) {
      const arr = byCategoria.get(it.categoria) ?? []
      arr.push(it)
      byCategoria.set(it.categoria, arr)
    }

    const categorie = Array.from(byCategoria.entries())
      .map(([categoria, catItems]) => {
        const byMicro = new Map<string, DanzaItem[]>()
        for (const it of catItems) {
          const arr = byMicro.get(it.microcategoria) ?? []
          arr.push(it)
          byMicro.set(it.microcategoria, arr)
        }
        const microcategorie = Array.from(byMicro.entries())
          .map(([microcategoria, microItems]) => ({
            microcategoria,
            totaleIscritti: microItems.length,
            totaleEuro: microItems.reduce((s, x) => s + (x.totale || 0), 0),
            pagatoEuro: microItems.reduce((s, x) => s + (x.pagato || 0), 0),
            daPagareEuro: microItems.reduce((s, x) => s + (x.daPagare || 0), 0),
            items: microItems.sort((a, b) => String(a.clienteNome).localeCompare(String(b.clienteNome))),
          }))
          .sort((a, b) => b.totaleIscritti - a.totaleIscritti || a.microcategoria.localeCompare(b.microcategoria))
        return {
          categoria,
          totaleIscritti: catItems.length,
          totaleEuro: catItems.reduce((s, x) => s + (x.totale || 0), 0),
          pagatoEuro: catItems.reduce((s, x) => s + (x.pagato || 0), 0),
          daPagareEuro: catItems.reduce((s, x) => s + (x.daPagare || 0), 0),
          microcategorie,
        }
      })
      .sort((a, b) => b.totaleIscritti - a.totaleIscritti || a.categoria.localeCompare(b.categoria))

    const byCategoriaAll = new Map<string, DanzaItem[]>()
    for (const it of itemsAll) {
      const arr = byCategoriaAll.get(it.categoria) ?? []
      arr.push(it)
      byCategoriaAll.set(it.categoria, arr)
    }
    const categorieGenerali = Array.from(byCategoriaAll.entries())
      .map(([categoria, catItems]) => ({
        categoria,
        totaleIscritti: catItems.length,
        totaleEuro: catItems.reduce((s, x) => s + (x.totale || 0), 0),
        pagatoEuro: catItems.reduce((s, x) => s + (x.pagato || 0), 0),
        daPagareEuro: catItems.reduce((s, x) => s + (x.daPagare || 0), 0),
      }))
      .sort((a, b) => b.totaleIscritti - a.totaleIscritti || a.categoria.localeCompare(b.categoria))

    const totaliGenerali = {
      totaleIscritti: itemsAll.length,
      totaleEuro: itemsAll.reduce((s, x) => s + (x.totale || 0), 0),
      pagatoEuro: itemsAll.reduce((s, x) => s + (x.pagato || 0), 0),
      daPagareEuro: itemsAll.reduce((s, x) => s + (x.daPagare || 0), 0),
    }

    res.json({ asOf: todayIso, totaliGenerali, categorieGenerali, categorie })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function getClienti(req: Request, res: Response) {
  try {
    if (!gestionaleSql.isGestionaleConfigured()) {
      return res.json([])
    }
    const rows = await gestionaleSql.queryClienti()
    const abbonamentiCount = new Map<string, number>()
    const list = rows.map((r) => rowToCliente(r, abbonamentiCount))
    res.json(list)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

function sqlScalarDateToIso(v: unknown): string | null {
  if (v == null) return null
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10)
  const s = String(v).trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null
}

function addCalendarDaysIso(iso: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return iso
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + days, 12, 0, 0))
  return d.toISOString().slice(0, 10)
}

function monthRangeFromQuery(req: Request): { fromIso: string; toIso: string; year: number; month: number } {
  const now = new Date()
  const yRaw = typeof req.query.year === "string" ? Number(req.query.year) : NaN
  const mRaw = typeof req.query.month === "string" ? Number(req.query.month) : NaN
  const year = Number.isFinite(yRaw) && yRaw >= 2000 && yRaw <= 2100 ? Math.trunc(yRaw) : now.getFullYear()
  const month = Number.isFinite(mRaw) && mRaw >= 1 && mRaw <= 12 ? Math.trunc(mRaw) : now.getMonth() + 1
  const fromIso = `${year}-${String(month).padStart(2, "0")}-01`
  const nextMonth = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 }
  const toIso = `${nextMonth.y}-${String(nextMonth.m).padStart(2, "0")}-01`
  return { fromIso, toIso, year, month }
}

/** Mese intero (year/month) oppure intervallo Dal/Al inclusivo (from/to) come Stampa report. */
function referralRangeFromQuery(req: Request): {
  fromIso: string
  toIsoExclusive: string
  year: number
  month: number
  rangeToInclusive: string
} {
  const fromRaw = String(req.query.from ?? "").trim()
  const toRaw = String(req.query.to ?? "").trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) && /^\d{4}-\d{2}-\d{2}$/.test(toRaw) && fromRaw <= toRaw) {
    return {
      fromIso: fromRaw,
      toIsoExclusive: addCalendarDaysIso(toRaw, 1),
      year: Number(fromRaw.slice(0, 4)),
      month: Number(fromRaw.slice(5, 7)),
      rangeToInclusive: toRaw,
    }
  }
  const mr = monthRangeFromQuery(req)
  return {
    fromIso: mr.fromIso,
    toIsoExclusive: mr.toIso,
    year: mr.year,
    month: mr.month,
    rangeToInclusive: addCalendarDaysIso(mr.toIso, -1),
  }
}

export async function getReferralPresentati(req: Request, res: Response) {
  try {
    const u = getScopedUser(req)
    const consulenteQ = typeof req.query.consulente === "string" ? req.query.consulente.trim() : ""
    const tuttiIVenditori =
      u.role === "admin" &&
      (req.query.tutti === "1" || req.query.tutti === "true" || String(req.query.tutti ?? "").toLowerCase() === "yes")

    const rangeEarly = referralRangeFromQuery(req)

    if (!gestionaleSql.isGestionaleConfigured()) {
      return res.json({
        items: [],
        totaleEuro: 0,
        totaleClienti: 0,
        venditoreIdsResolved: [] as number[],
        tuttiIVenditori,
        range: undefined,
      })
    }

    let venditoreIdsResolved: number[] = []

    if (u.role === "admin") {
      if (!tuttiIVenditori) {
        if (!consulenteQ) {
          return res.json({
            items: [],
            totaleEuro: 0,
            totaleClienti: 0,
            venditoreIdsResolved: [],
            tuttiIVenditori: false,
            hint: "Seleziona «Tutti i venditori» oppure una consulente nel menu.",
            range: {
              year: rangeEarly.year,
              month: rangeEarly.month,
              from: rangeEarly.fromIso,
              to: rangeEarly.rangeToInclusive,
            },
          })
        }
        const idStr = await resolveConsultantId(consulenteQ)
        if (!idStr?.trim()) {
          return res.json({
            items: [],
            totaleEuro: 0,
            totaleClienti: 0,
            venditoreIdsResolved: [],
            tuttiIVenditori: false,
            range: {
              year: rangeEarly.year,
              month: rangeEarly.month,
              from: rangeEarly.fromIso,
              to: rangeEarly.rangeToInclusive,
            },
          })
        }
        venditoreIdsResolved = gestionaleSql.parseConsultantIds(idStr)
      }
    } else if (u.role === "operatore") {
      const opNome = getOperatoreConsulenteNome(req)?.trim() || ""
      if (!opNome) {
        return res.json({
          items: [],
          totaleEuro: 0,
          totaleClienti: 0,
          venditoreIdsResolved: [],
          tuttiIVenditori: false,
          hint: "Profilo operatore senza consulente associata.",
          range: {
            year: rangeEarly.year,
            month: rangeEarly.month,
            from: rangeEarly.fromIso,
            to: rangeEarly.rangeToInclusive,
          },
        })
      }
      const idStr = await resolveConsultantId(opNome)
      if (!idStr?.trim()) {
        return res.json({
          items: [],
          totaleEuro: 0,
          totaleClienti: 0,
          venditoreIdsResolved: [],
          tuttiIVenditori: false,
          range: {
            year: rangeEarly.year,
            month: rangeEarly.month,
            from: rangeEarly.fromIso,
            to: rangeEarly.rangeToInclusive,
          },
        })
      }
      venditoreIdsResolved = gestionaleSql.parseConsultantIds(idStr)
    }

    const { fromIso, toIsoExclusive, year, month, rangeToInclusive } = rangeEarly
    const rows = await gestionaleSql.queryReferralPresentati(venditoreIdsResolved, fromIso, toIsoExclusive)
    const items = rows
      .filter((row) => {
        const blob = `${row.ReferralAbbDescrizione ?? ""} ${row.ReferralMacro ?? ""} ${row.ReferralCategoria ?? ""}`.toUpperCase()
        if (blob.includes("DANZA")) return false
        if (blob.includes("INVITO") || blob.includes("SETTIMANA PROVA")) return false
        const rawPid =
          row.SocioPresentatoreIDUtente != null && String(row.SocioPresentatoreIDUtente).trim() !== ""
            ? String(row.SocioPresentatoreIDUtente).trim()
            : row.ReferralIDSocioPresentatore != null && String(row.ReferralIDSocioPresentatore).trim() !== ""
              ? String(row.ReferralIDSocioPresentatore).trim()
              : ""
        return rawPid !== "" && rawPid !== "0"
      })
      .map((row) => {
      const pc = String(row.SocioPresentatoreCognome ?? "").trim()
      const pn = String(row.SocioPresentatoreNome ?? "").trim()
      const pid =
        row.SocioPresentatoreIDUtente != null && String(row.SocioPresentatoreIDUtente).trim() !== ""
          ? String(row.SocioPresentatoreIDUtente)
          : row.ReferralIDSocioPresentatore != null && String(row.ReferralIDSocioPresentatore).trim() !== ""
            ? String(row.ReferralIDSocioPresentatore)
            : null
      return {
        clienteId: String(row.ClienteIDUtente ?? ""),
        cognome: String(row.ClienteCognome ?? ""),
        nome: String(row.ClienteNome ?? ""),
        email: row.ClienteEmail != null && String(row.ClienteEmail).trim() !== "" ? String(row.ClienteEmail) : null,
        telefono: row.ClienteSms != null && String(row.ClienteSms).trim() !== "" ? String(row.ClienteSms) : null,
        presentatoDaId: pid,
        presentatoDaNome: pc || pn ? `${pc} ${pn}`.trim() : null,
        idIscrizione: row.ReferralIDIscrizione != null ? String(row.ReferralIDIscrizione) : null,
        abbonamento: row.ReferralAbbDescrizione != null && String(row.ReferralAbbDescrizione).trim() !== "" ? String(row.ReferralAbbDescrizione) : null,
        dataPresentazione: sqlScalarDateToIso(row.ReferralDataPresentazione),
        dataVendita: sqlScalarDateToIso(row.ReferralDataVendita),
        dataInizioAbb: sqlScalarDateToIso(row.ReferralDataInizio),
        dataFineAbb: sqlScalarDateToIso(row.ReferralDataFine),
        importoPagato: Number(row.ReferralImportoPagato ?? row.ReferralImportoAbb ?? 0) || 0,
        totaleMese: Number(row.ReferralTotaleMese ?? 0) || 0,
        origine: Number(row.ReferralHasInvito ?? 0) === 1 ? "invito" : "immediato",
      }
    })
    const totaleEuro = Math.round(items.reduce((s, x) => s + x.totaleMese, 0) * 100) / 100
    const totaleClienti = items.length
    res.json({
      items,
      totaleEuro,
      totaleClienti,
      venditoreIdsResolved,
      tuttiIVenditori: u.role === "admin" ? tuttiIVenditori : false,
      range: { year, month, from: fromIso, to: rangeToInclusive },
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function getAbbonamenti(req: Request, res: Response) {
  try {
    const operatoreNome = getOperatoreConsulenteNome(req)
    const consulente = operatoreNome ?? ((req.query.consulente as string) || undefined)
    const inScadenzaRaw = req.query.inScadenza
    const inScadenza =
      inScadenzaRaw === "30" ? 30 : inScadenzaRaw === "60" ? 60 : undefined
    const options = inScadenza != null ? { inScadenza } : undefined
    if (gestionaleSql.isGestionaleConfigured()) {
      const idVenditore = await resolveConsultantId(consulente)
      if (consulente && !idVenditore) {
        return res.json([])
      }
      // Una sola query: se inScadenza è impostato si restituiscono solo abbonamenti in scadenza (meno righe)
      const rows = idVenditore
        ? await gestionaleSql.queryAbbonamenti(idVenditore, options)
        : await gestionaleSql.queryAbbonamenti(undefined, options)
      let list = rows.map((r) => rowToAbbonamento(r))
      markRinnovato(list)
      list = list.filter((a) => !a.isTesseramento)
      list = list.filter((a) => !isEsclusoVenditeListe(a))
      // Admin: quando non filtra per una consulente specifica, mostra solo abbonamenti delle 3 consulenti.
      if (!consulente?.trim()) {
        const allowed = budgetPerConsulente.getConsulentiLabels().map((x) => x.toLowerCase().trim())
        list = list.filter((a) => {
          const row = (a.consulenteNome ?? "").trim().toLowerCase()
          return allowed.some((want) => row === want || row.includes(want) || want.includes(row))
        })
      }
      if (consulente?.trim()) {
        const want = consulente.trim().toLowerCase()
        list = list.filter((a) => {
          const row = (a.consulenteNome ?? "").trim().toLowerCase()
          return row === want || row.includes(want) || want.includes(row)
        })
      }
      return res.json(list)
    }
    const { mockAbbonamenti } = await import("../data/mock-gestionale.js")
    let list = [...mockAbbonamenti]
    if (consulente) list = list.filter((a) => a.consulenteNome === consulente)
    markRinnovato(list)
    list = list.filter((a) => !a.isTesseramento)
    list = list.filter((a) => !isEsclusoVenditeListe(a))
    res.json(list)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Admin: clienti con più inserimenti dell'abbonamento Attivazione Phon. */
export async function getControlloAttivazionePhon(req: Request, res: Response) {
  const sogliaRaw = req.query.soglia
  const soglia = sogliaRaw == null ? 1 : Number(sogliaRaw)
  if (!Number.isSafeInteger(soglia) || soglia < 1) {
    return res.status(400).json({ message: "La soglia deve essere un numero intero pari o superiore a 1" })
  }
  if (!gestionaleSql.isGestionaleConfigured()) {
    return res.status(503).json({ message: "Gestionale non configurato" })
  }

  const normalize = (value: unknown) =>
    String(value ?? "")
      .toUpperCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[^A-Z0-9]+/g, " ")
      .trim()
  const oggi = toDateParts(new Date())
  const oggiKey = `${oggi.year}-${pad2(oggi.month)}-${pad2(oggi.day)}`

  try {
    const rows = await gestionaleSql.queryAbbonamenti(undefined, { leftJoinVenditore: true })
    const clients = new Map<
      string,
      {
        clienteId: string
        clienteNome: string
        tipologie: Set<string>
        attivazioni: {
          id: string
          abbonamento: string
          dataInizio: string
          dataFine: string
          tipologia: string
        }[]
        ids: Set<string>
      }
    >()

    for (const row of rows) {
      const nomeAbbonamento = normalize(
        row.AbbonamentoDescrizione ??
          row.AbbonamentiDescrizione ??
          row.DescrizioneAbbonamento ??
          row.NomeAbbonamento ??
          row.Abbonamento ??
          row.abbonamento ??
          row.PianoNome ??
          row.Piano ??
          row.piano
      )
      const durataAbbonamento = normalize(
        row.AbbonamentoDurataDescrizione ?? row.AbbonamentiDurataDescrizione ?? row.DurataDescrizione
      )
      const isAttivazionePhon =
        nomeAbbonamento === "ATTIVAZIONE PHON" &&
        /\bPHON ATTIVAZIONE 1 VOLTA\b/.test(durataAbbonamento)
      if (!isAttivazionePhon) continue

      const abbonamento = rowToAbbonamento(row)
      const inizioKey = abbonamentoGiornoKey(abbonamento.dataInizio)
      const fineKey = abbonamentoGiornoKey(abbonamento.dataFine)
      if (!inizioKey || !fineKey || oggiKey < inizioKey || oggiKey > fineKey) continue
      if (!abbonamento.clienteId) continue
      const cliente = clients.get(abbonamento.clienteId) ?? {
        clienteId: abbonamento.clienteId,
        clienteNome: abbonamento.clienteNome,
        tipologie: new Set<string>(),
        attivazioni: [],
        ids: new Set<string>(),
      }
      const categoriaCliente = normalize(row.CategoriaDescrizione)
      const tipoCliente =
        categoriaCliente === "CLIENTE"
          ? "Adulto"
          : categoriaCliente === "KIDS"
            ? "Bambino"
            : categoriaCliente === "STAFF"
              ? "Staff"
              : categoriaCliente === "DANZA"
                ? "Danza"
                : ""
      if (tipoCliente) cliente.tipologie.add(tipoCliente)
      if (cliente.ids.has(abbonamento.id)) continue
      cliente.ids.add(abbonamento.id)
      if (tipoCliente) {
        cliente.attivazioni.push({
          id: abbonamento.id,
          abbonamento: abbonamento.pianoNome,
          dataInizio: abbonamento.dataInizio,
          dataFine: abbonamento.dataFine,
          tipologia: tipoCliente,
        })
      }
      clients.set(abbonamento.clienteId, cliente)
    }

    const clienti = [...clients.values()]
      .filter((cliente) => cliente.attivazioni.length >= soglia)
      .map((cliente) => ({
        clienteId: cliente.clienteId,
        clienteNome: cliente.clienteNome,
        tipologia: [...cliente.tipologie].sort((a, b) => a.localeCompare(b, "it")).join(" / ") || "Non indicato",
        numeroAttivazioni: cliente.attivazioni.length,
        attivazioni: cliente.attivazioni.sort((a, b) => b.dataInizio.localeCompare(a.dataInizio)),
      }))
      .sort((a, b) => b.numeroAttivazioni - a.numeroAttivazioni || a.clienteNome.localeCompare(b.clienteNome))

    return res.json({
      soglia,
      totaleClienti: clienti.length,
      totaleAttivazioni: clienti.reduce((totale, cliente) => totale + cliente.numeroAttivazioni, 0),
      clienti,
    })
  } catch (e) {
    console.error("[controllo-attivazione-phon]", e)
    return res.status(500).json({ message: (e as Error).message })
  }
}

function isReferralRowUtile(row: Record<string, unknown>): boolean {
  const blob = `${row.ReferralAbbDescrizione ?? ""} ${row.ReferralMacro ?? ""} ${row.ReferralCategoria ?? ""}`.toUpperCase()
  if (blob.includes("DANZA")) return false
  if (blob.includes("INVITO") || blob.includes("SETTIMANA PROVA")) return false
  const rawPid =
    row.SocioPresentatoreIDUtente != null && String(row.SocioPresentatoreIDUtente).trim() !== ""
      ? String(row.SocioPresentatoreIDUtente).trim()
      : row.ReferralIDSocioPresentatore != null && String(row.ReferralIDSocioPresentatore).trim() !== ""
        ? String(row.ReferralIDSocioPresentatore).trim()
        : ""
  return rawPid !== "" && rawPid !== "0"
}

async function countReferralMese(consulenteNome: string, fromIso: string, toIsoExclusive: string): Promise<number> {
  if (!gestionaleSql.isGestionaleConfigured()) return 0
  const idStr = await resolveConsultantId(consulenteNome)
  if (!idStr?.trim()) return 0
  const ids = gestionaleSql.parseConsultantIds(idStr)
  const rows = await gestionaleSql.queryReferralPresentati(ids, fromIso, toIsoExclusive)
  return rows.filter(isReferralRowUtile).length
}

function meseRangeIso(anno: number, mese: number): { fromIso: string; toInclusive: string; toExclusive: string } {
  const fromIso = `${anno}-${String(mese).padStart(2, "0")}-01`
  const next = mese === 12 ? { y: anno + 1, m: 1 } : { y: anno, m: mese + 1 }
  const toExclusive = `${next.y}-${String(next.m).padStart(2, "0")}-01`
  const lastDay = new Date(anno, mese, 0).getDate()
  const toInclusive = `${anno}-${String(mese).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`
  return { fromIso, toInclusive, toExclusive }
}

/** Budget: suddiviso per le 3 consulenti per mese; il totale mese = budget generale. */
export async function getBudget(req: Request, res: Response) {
  try {
    const y = Number(req.query.anno)
    const anno = Number.isNaN(y) || req.query.anno === "" ? new Date().getFullYear() : y
    const budget = getBudgetListForYear(anno)
    const perConsulente = budgetPerConsulente.getAll(anno)
    res.json({
      list: budget,
      perConsulente,
      consulenti: budgetPerConsulente.getConsulentiLabels(),
      storico: budgetPerConsulente.getStoricoAnno(anno),
      incentivi: budgetIncentivi.getStoricoAnno(anno),
      anniDisponibili: budgetPerConsulente.getAnniDisponibili(),
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function setBudget(req: Request, res: Response) {
  try {
    const body = req.body as {
      anno: number
      mese: number
      budget?: number
      consulenteLabel?: string
      incentivi?: Partial<budgetIncentivi.IncentiviMese>
    }
    const { anno, mese, budget, consulenteLabel, incentivi } = body
    if (anno == null || mese == null) {
      return res.status(400).json({ message: "anno e mese sono obbligatori" })
    }
    let savedIncentivi = budgetIncentivi.get(anno, mese)
    if (incentivi) {
      savedIncentivi = budgetIncentivi.set(anno, mese, incentivi)
      await bumpMetaVersion("budget")
    }
    if (consulenteLabel != null && consulenteLabel !== "") {
      if (typeof budget !== "number") return res.status(400).json({ message: "budget obbligatorio per consulente" })
      budgetPerConsulente.set(anno, mese, consulenteLabel, Math.round(budget))
      persistBudgetMeseSnapshot(anno, mese)
      await bumpMetaVersion("budget")
      return res.json({
        anno,
        mese,
        consulenteLabel,
        budget,
        totaleMese: budgetPerConsulente.getTotaleMese(anno, mese),
        incentivi: savedIncentivi,
      })
    }
    if (typeof budget !== "number") {
      if (incentivi) return res.json({ anno, mese, incentivi: savedIncentivi, totaleMese: budgetPerConsulente.getTotaleMese(anno, mese) })
      return res.status(400).json({ message: "budget obbligatorio" })
    }
    budgetPerConsulente.getConsulentiLabels().forEach((label) => {
      budgetPerConsulente.set(anno, mese, label, Math.round(budget / 3))
    })
    persistBudgetMeseSnapshot(anno, mese)
    await bumpMetaVersion("budget")
    res.json({ anno, mese, budget, totaleMese: budgetPerConsulente.getTotaleMese(anno, mese), incentivi: savedIncentivi })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

function mondayOfIso(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return iso
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0))
  const diff = (d.getUTCDay() + 6) % 7
  return addCalendarDaysIso(iso, -diff)
}

function isWeekdayIso(iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return false
  const dow = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0)).getUTCDay()
  return dow >= 1 && dow <= 5
}

/**
 * Extra vs orario settimanale (Carmen 40h, Serena/Ombretta 30h).
 * Ogni settimana a sé: extra solo se le ore di quella settimana superano 30/40,
 * anche se la settimana è spezzata sul mese (niente extra “a giornata”).
 */
function oreExtraVsSettimanali(
  rows: { giorno: string; oraInizio: string; oraFine: string }[],
  weeklyHours: number,
  fromIso: string,
  toIso: string
): { oreLavorate: number; oreContratto: number; oreExtra: number } {
  const perDay = new Map<string, number>()
  for (const r of rows) {
    if (r.giorno < fromIso || r.giorno > toIso) continue
    perDay.set(r.giorno, (perDay.get(r.giorno) ?? 0) + oreDiff(r.oraInizio, r.oraFine))
  }
  let oreLavorate = 0
  for (const v of perDay.values()) oreLavorate += v
  const weeks = new Map<string, { worked: number; weekdays: number }>()
  for (let d = fromIso; d <= toIso; d = addCalendarDaysIso(d, 1)) {
    const mon = mondayOfIso(d)
    const cur = weeks.get(mon) ?? { worked: 0, weekdays: 0 }
    if (isWeekdayIso(d)) cur.weekdays += 1
    cur.worked += perDay.get(d) ?? 0
    weeks.set(mon, cur)
  }
  let oreContratto = 0
  let oreExtra = 0
  for (const w of weeks.values()) {
    oreContratto += weeklyHours * (w.weekdays / 5)
    oreExtra += Math.max(0, w.worked - weeklyHours)
  }
  return {
    oreLavorate: Math.round(oreLavorate * 100) / 100,
    oreContratto: Math.round(oreContratto * 100) / 100,
    oreExtra: Math.round(oreExtra * 100) / 100,
  }
}

/** Avanzamento incentivi del mese: referral a scaglioni, budget, ore extra, SPA/Reformer/ESTIVO a pezzi (stesso criterio Attivi). */
export async function getBudgetIncentivi(req: Request, res: Response) {
  try {
    const u = getScopedUser(req)
    if (u.role !== "admin" && u.role !== "operatore") {
      return res.status(403).json({ message: "Permessi insufficienti" })
    }
    const now = new Date()
    const yRaw = Number(req.query.anno ?? req.query.year)
    const mRaw = Number(req.query.mese ?? req.query.month)
    const anno = Number.isFinite(yRaw) && yRaw >= 2000 && yRaw <= 2100 ? Math.trunc(yRaw) : now.getFullYear()
    const mese = Number.isFinite(mRaw) && mRaw >= 1 && mRaw <= 12 ? Math.trunc(mRaw) : now.getMonth() + 1
    const targets = budgetIncentivi.get(anno, mese)
    const { fromIso, toInclusive, toExclusive } = meseRangeIso(anno, mese)
    const lastDay = Number(toInclusive.slice(8, 10))
    let labels = [...budgetPerConsulente.getConsulentiLabels()]
    const scoped = u.role === "operatore" ? getOperatoreConsulenteNome(req) : null
    if (scoped) {
      labels = labels.filter((l) => l === scoped)
      if (labels.length === 0) labels = [scoped]
    }
    const perConsulente = await Promise.all(
      labels.map(async (consulente) => {
        const idUtente = await resolveConsultantId(consulente)
        const budgetMese = budgetConsulenteSalvato(anno, mese, budgetLabelForConsulente(consulente) ?? consulente)
        const oreRows = oreLavorateStore
          .list({ consulenteNome: consulente, anno, mese })
          .filter((r) => r.giorno >= fromIso && r.giorno <= toInclusive)
        const [referralN, spa, reformer, estivo, consuntivo] = await Promise.all([
          countReferralMese(consulente, fromIso, toExclusive),
          gestionaleSql.getVenditeIncentivoLinea(fromIso, toInclusive, "spa", idUtente),
          gestionaleSql.getVenditeIncentivoLinea(fromIso, toInclusive, "reformer", idUtente),
          gestionaleSql.getVenditeIncentivoLinea(fromIso, toInclusive, "estivo", idUtente),
          gestionaleSql.isGestionaleConfigured() && idUtente
            ? gestionaleSql.getVenditeProgressivoMese(anno, mese, lastDay, idUtente)
            : Promise.resolve(0),
        ])
        const budgetHit = budgetIncentivi.evalRaggiungimentoBudget(
          consuntivo,
          budgetMese,
          targets.premioBudget90Euro,
          targets.premioBudget100Euro
        )
        const referral = budgetIncentivi.evalReferral(referralN, targets.referral)
        const spaRow = budgetIncentivi.evalVenditaCount(spa.n, targets.spa)
        const reformerRow = budgetIncentivi.evalVenditaCount(reformer.n, targets.reformer)
        const estivoRow = budgetIncentivi.evalVenditaCount(estivo.n, targets.estivo)
        const oreSettimanali = budgetIncentivi.oreSettimanaliDi(consulente)
        const oreCalc = oreExtraVsSettimanali(oreRows, oreSettimanali, fromIso, toInclusive)
        const ore = budgetIncentivi.evalOreExtra({
          ...oreCalc,
          oreSettimanali,
          euroOra: targets.oreExtraEuroOra,
        })
        const premiTotale =
          referral.premioMaturato +
          spaRow.premioMaturato +
          reformerRow.premioMaturato +
          estivoRow.premioMaturato +
          budgetHit.premioMaturato +
          ore.premioMaturato
        return {
          consulente,
          referral,
          spa: spaRow,
          reformer: reformerRow,
          estivo: estivoRow,
          budget: budgetHit,
          oreExtra: ore,
          premiTotale: Math.round(premiTotale * 100) / 100,
        }
      })
    )
    res.json({
      anno,
      mese,
      from: fromIso,
      to: toInclusive,
      targets,
      perConsulente,
    })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Storico vendite e budget per anno: 12 mesi. Totali calcolati in SQL (stesso risultato delle query). */
export async function getVenditeStorico(req: Request, res: Response) {
  try {
    const anno = Number(req.query.anno)
    const consulente = getVenditeConsulenteScope(req)
    if (isNaN(anno) || anno < 2000 || anno > 2100) {
      return res.status(400).json({ message: "Parametro anno obbligatorio e valido (2000-2100)" })
    }
    const MESI_NOMI = ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"]
    const fromSql = gestionaleSql.isGestionaleConfigured()
    const idUtente = await resolveConsultantId(consulente)
    const budgetList = getBudgetListForYear(anno)
    let venditePerMese: { mese: string; anno: number; meseNum: number; vendite: number; budget: number; percentuale: number }[]

    if (fromSql) {
      const venditeSql = await gestionaleSql.getVenditePerMeseAnno(anno, idUtente)
      const mapVendite = new Map(venditeSql.map((x) => [x.mese, x.totale]))
      venditePerMese = budgetList.map((b) => {
        const vendite = mapVendite.get(b.mese) ?? 0
        const pct = b.budget ? Math.round((vendite / b.budget) * 1000) / 10 : 0
        return {
          mese: MESI_NOMI[b.mese - 1],
          anno: b.anno,
          meseNum: b.mese,
          vendite,
          budget: b.budget,
          percentuale: pct,
        }
      })
    } else {
      const { mockAbbonamenti } = await import("../data/mock-gestionale.js")
      const abbonamenti = consulente ? mockAbbonamenti.filter((a) => a.consulenteNome === consulente) : mockAbbonamenti
      venditePerMese = budgetList.map((b) => {
        const vendite = abbonamenti
          .filter((a) => !a.isTesseramento && !isEsclusoVenditeListe(a))
          .filter((a) => {
            const inizio = new Date(a.dataInizio)
            return inizio.getFullYear() === b.anno && inizio.getMonth() + 1 === b.mese
          })
          .reduce((s, a) => s + a.prezzo, 0)
        const pct = b.budget ? Math.round((vendite / b.budget) * 1000) / 10 : 0
        return {
          mese: MESI_NOMI[b.mese - 1],
          anno: b.anno,
          meseNum: b.mese,
          vendite,
          budget: b.budget,
          percentuale: pct,
        }
      })
    }
    res.json({ anno, venditePerMese })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Distribuzione vendite (movimenti) per categoria e durata (abbonamenti venduti).
 *  Periodo: mese scelto. Giorni chiusi in cache permanente; solo il mese in corso si ricalcola. */
function classifyBambiniTipoAbbonamento(categoria: string, abbonamento?: string): string {
  const blob = `${categoria} ${abbonamento ?? ""}`
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
  if (/DANZA/.test(blob) || /\bSTAFF\b/.test(blob)) return "Altro"
  if (/ACQUATIC/.test(blob) && !/\bASI\b/.test(blob)) return "Acquaticità"
  if (/PRIVATE/.test(blob) && !/ADULT/.test(blob)) return "Lezioni private bambini"
  if (/AGONISM/.test(blob) && /CATEGOR/.test(blob) && !/MASTER/.test(blob) && !/ADULT/.test(blob) && !/SENIOR/.test(blob) && !/ABBIGLIAMENTO/.test(blob)) {
    return "Agonismo categorie"
  }
  if (/\bASI\b/.test(blob) || /BADGE|MERCHAND|BRACCIALE/.test(blob)) return "Scuola nuoto"
  if (/\bFIN\b/.test(blob) && /ISCRIZIONE/.test(blob)) return "Scuola nuoto"
  if (/QUOTA ASSOCIATIVA/.test(blob)) return "Scuola nuoto"
  if (/\bBAMBIN/.test(blob)) return "Scuola nuoto"
  if (/SCUOLA/.test(blob) && /NUOT/.test(blob) && !/ADULT/.test(blob) && !/MASTER/.test(blob)) return "Scuola nuoto"
  return "Altro"
}

export async function getVenditeMovimentiCategoriaDurata(req: Request, res: Response) {
  try {
    const consulente = getVenditeConsulenteScope(req)
    const ambito = String(req.query.ambito ?? "adulti").toLowerCase() === "bambini" ? "bambini" : "adulti"

    const oggi = toDateParts(new Date())
    const anno = parseIntParam(req.query.anno, 2000, 2100) ?? oggi.year
    const mese = parseIntParam(req.query.mese, 1, 12) ?? oggi.month
    const last = new Date(anno, mese, 0).getDate()
    const isCurrentMonth = anno === oggi.year && mese === oggi.month
    const giornoCap = parseIntParam(req.query.giorno, 1, 31)
    const from = `${anno}-${pad2(mese)}-01`
    const toDay = isCurrentMonth
      ? Math.min(oggi.day, last)
      : giornoCap != null
        ? Math.min(giornoCap, last)
        : last
    const to = `${anno}-${pad2(mese)}-${pad2(toDay)}`

    let idUtente = await resolveConsultantId(consulente)
    if (!idUtente && ambito === "adulti") {
      const labels = budgetPerConsulente.getConsulentiLabels()
      const idParts = await Promise.all(labels.map((label) => resolveConsultantId(label)))
      idUtente = gestionaleSql.mergeConsultantIdStrings(idParts)
    }
    // Bambini «Tutte»: tutti i venditori tranne Carmen/Serena/Ombretta (esclusione in SQL).

    const scope = cacheScope(req)
    const cacheAsOf = isCurrentMonth ? todayHourCacheKey(getTodayKey()) : to
    const depSig = getFrozenDepSig(cacheAsOf, await getBudgetDepSig())
    const cacheParams = {
      from,
      to,
      ambito,
      consulente: consulente ?? null,
      venditori: ambito === "bambini" ? "bambini-iscr-totale-v2" : "adulti-analisi-cross-v5",
    }
    const cacheArgs = {
      name: "data.andamento-vendite" as const,
      scope,
      params: cacheParams,
      asOf: cacheAsOf,
      depSig,
    }
    const fresh = await cacheGet<Record<string, unknown>>(cacheArgs)
    if (fresh) return res.json(fresh)
    if (!isCurrentMonth) {
      const hist = await cacheGetAllowExpired<Record<string, unknown>>(cacheArgs)
      if (hist) return res.json(hist)
    } else {
      const stale = await cacheGetAllowExpired<Record<string, unknown>>(cacheArgs)
      if (stale) {
        res.json(stale)
        void (async () => {
          try {
            const payload = await computeAndamentoPayload({ from, to, idUtente, ambito })
            await persistTotalsSnapshot({
              name: "data.andamento-vendite",
              scope,
              params: cacheParams,
              asOfKey: getTodayKey(),
              cacheAsOf,
              depSig,
              ttlMs: getCacheTtlMsForAsOf(cacheAsOf, 0),
              value: payload,
            })
          } catch {
            /* best-effort */
          }
        })()
        return
      }
    }

    const payload = await computeAndamentoPayload({ from, to, idUtente, ambito })
    await persistTotalsSnapshot({
      name: "data.andamento-vendite",
      scope,
      params: cacheParams,
      asOfKey: isCurrentMonth ? getTodayKey() : to,
      cacheAsOf,
      depSig,
      ttlMs: getCacheTtlMsForAsOf(cacheAsOf, 0),
      value: payload,
    })
    res.json(payload)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

async function computeAndamentoPayload(args: {
  from: string
  to: string
  idUtente: string | undefined
  ambito: "adulti" | "bambini"
}) {
  const { rows, totalCount, byAbbonamento, totalEuro, crossEuro, crossElencoEuro, crossGiaNelVendutoEuro, crossCount } =
    await gestionaleSql.getVenditeMovimentiCategoriaDurata(
      args.from,
      args.to,
      args.idUtente ?? undefined,
      args.ambito
    )
  let mappedRows = rows
  let mappedAbb = byAbbonamento
  if (args.ambito === "bambini") {
    const agg = new Map<string, { categoria: string; durataMesi: number | null; count: number; totalEuro: number }>()
    for (const r of rows) {
      const tipo = classifyBambiniTipoAbbonamento(r.categoria, r.categoria)
      const prev = agg.get(tipo)
      if (!prev) agg.set(tipo, { categoria: tipo, durataMesi: null, count: r.count, totalEuro: r.totalEuro })
      else {
        prev.count += r.count
        prev.totalEuro += r.totalEuro
      }
    }
    const order = [
      "Scuola nuoto",
      "Acquaticità",
      "Agonismo categorie",
      "Lezioni private bambini",
      "Altro",
    ]
    mappedRows = order.filter((k) => agg.has(k)).map((k) => agg.get(k)!)
    for (const [k, v] of agg) {
      if (!order.includes(k)) mappedRows.push(v)
    }
    mappedAbb = mappedRows.map((r) => ({
      abbonamento: r.categoria,
      count: r.count,
      totalEuro: r.totalEuro,
    }))
  }
  return {
    from: args.from,
    to: args.to,
    ambito: args.ambito,
    consulenti: args.ambito === "bambini" ? await consulentiBambiniLabels() : undefined,
    noteAgonismo:
      args.ambito === "bambini"
        ? "Scuola nuoto, acquaticità e private: numero abbonamenti e colonna Totale (come Analisi abbonamenti). Agonismo categorie: incassi cassa delle rate nel mese."
        : undefined,
    totalCount: mappedRows.reduce((s, r) => s + r.count, 0),
    totalEuro: mappedRows.reduce((s, r) => s + r.totalEuro, 0),
    crossEuro: args.ambito === "bambini" ? 0 : crossEuro,
    crossElencoEuro: args.ambito === "bambini" ? 0 : crossElencoEuro,
    crossGiaNelVendutoEuro: args.ambito === "bambini" ? 0 : crossGiaNelVendutoEuro,
    crossCount: args.ambito === "bambini" ? 0 : crossCount,
    rows: mappedRows,
    byAbbonamento: mappedAbb,
  }
}

const VENDITE_CROSS_SQL_TIMEOUT_MS = gestionaleSql.getVenditeCrossRequestTimeoutMs()

function withVenditeCrossSqlTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) =>
      setTimeout(() => rej(new Error("__FITCENTER_VENDITE_CROSS_SQL_TIMEOUT__")), VENDITE_CROSS_SQL_TIMEOUT_MS)
    ),
  ])
}

/** Elenco cross (cambio tipologia): rate pagate nel mese + rate future; totale incluso in dashboard entrate. */
export async function getVenditeCross(req: Request, res: Response) {
  try {
    if (!gestionaleSql.isGestionaleConfigured()) {
      return res.status(503).json({ message: "Gestionale SQL non configurato" })
    }
    const operatoreNome = getOperatoreConsulenteNome(req)
    const consulente = operatoreNome ?? ((req.query.consulente as string) || undefined)

    const now = new Date()
    const anno = parseIntParam(req.query.anno, 2000, 2100) ?? now.getFullYear()
    const mese = parseIntParam(req.query.mese, 1, 12) ?? now.getMonth() + 1
    const ultimoGiorno = new Date(anno, mese, 0).getDate()
    const from = `${anno}-${String(mese).padStart(2, "0")}-01`
    const to = `${anno}-${String(mese).padStart(2, "0")}-${String(ultimoGiorno).padStart(2, "0")}`

    let idUtente = await resolveConsultantId(consulente)
    if (!idUtente && !operatoreNome) {
      const labels = budgetPerConsulente.getConsulentiLabels()
      const idParts = await Promise.all(labels.map((label) => resolveConsultantId(label)))
      idUtente = gestionaleSql.mergeConsultantIdStrings(idParts)
    }

    const { rows, totale, totaleExtra, totaleGiaNelConsuntivo, extraCount } = await withVenditeCrossSqlTimeout(
      gestionaleSql.getVenditeCrossElenco(from, to, idUtente ?? undefined)
    )
    res.json({
      from,
      to,
      rows,
      totale,
      totaleExtra,
      totaleGiaNelConsuntivo,
      extraCount,
      consulente: consulente ?? null,
    })
  } catch (e) {
    const msg = (e as Error).message
    if (msg === "__FITCENTER_VENDITE_CROSS_SQL_TIMEOUT__") {
      return res.status(504).json({
        message: `Timeout SQL cross dopo ${VENDITE_CROSS_SQL_TIMEOUT_MS} ms — restringi il mese o riprova`,
      })
    }
    res.status(500).json({ message: msg })
  }
}

/** Totale vendite e budget per anno (admin). Vendite da MovimentiVenduto se disponibile. */
export async function getTotaliAnni(req: Request, res: Response) {
  try {
    const depSig = await getBudgetDepSig()
    const scope = cacheScope(req)
    const asOf = "today"
    const cached = await cacheGet<{ totali: { anno: number; vendite: number; budget: number; percentuale: number }[] }>({
      name: "data.totali-anni",
      scope,
      params: {},
      asOf,
      depSig,
    })
    if (cached) return res.json(cached)
    const fromSql = gestionaleSql.isGestionaleConfigured()
    const venditeSqlPerAnno = fromSql ? await gestionaleSql.getVenditeTotaliPerAnno() : []
    const mapVenditeSqlPerAnno = new Map(venditeSqlPerAnno.map((x) => [x.anno, x.totale]))
    let abbonamenti: Abbonamento[] = []
    if (fromSql && venditeSqlPerAnno.length === 0) {
      const rows = await gestionaleSql.queryAbbonamenti()
      abbonamenti = rows.map((r) => rowToAbbonamento(r))
    } else if (!fromSql) {
      const { mockAbbonamenti } = await import("../data/mock-gestionale.js")
      abbonamenti = mockAbbonamenti
    }
    const anniFromVendite = new Set<number>()
    if (venditeSqlPerAnno.length > 0) {
      venditeSqlPerAnno.forEach((x) => anniFromVendite.add(x.anno))
    } else {
      abbonamenti.forEach((a) => anniFromVendite.add(new Date(a.dataInizio).getFullYear()))
    }
    const budgetAll = budgetStore.getAll()
    const anniFromBudget = new Set(budgetAll.map((b) => b.anno))
    const anni = Array.from(new Set([...anniFromVendite, ...anniFromBudget])).sort((a, b) => a - b)
    const totali = anni.map((anno) => {
      const vendite = venditeSqlPerAnno.length > 0
        ? (mapVenditeSqlPerAnno.get(anno) ?? 0)
        : abbonamenti
            .filter((a) => !a.isTesseramento && !isEsclusoVenditeListe(a))
            .filter((a) => new Date(a.dataInizio).getFullYear() === anno)
            .reduce((s, a) => s + a.prezzo, 0)
      const budgetList = getBudgetListForYear(anno)
      const budget = budgetList.reduce((s, b) => s + b.budget, 0)
      const percentuale = budget ? Math.round((vendite / budget) * 1000) / 10 : 0
      return { anno, vendite, budget, percentuale }
    })
    const payload = { totali }
    await cacheSet({
      name: "data.totali-anni",
      scope,
      params: {},
      asOf,
      depSig,
      ttlMs: 10 * 60_000,
      value: payload,
    })
    res.json(payload)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Lead CRM: store locale. Admin e ruolo crm (review Meta) vedono tutto. Operatore: vede il pool della sua fascia (bambini vs generale)
 *  e **sempre** i lead assegnati a lei (nome o username), anche se `categoria` non coincide (errori Zapier / riassegnazione). */
export async function getLeadsFromGestionale(req: Request, res: Response) {
  try {
    const u = getScopedUser(req)
    if (u.role === "admin" || u.role === "crm") {
      res.json(leadsStore.list({}))
      return
    }
    const meNome = (u.consulenteNome ?? u.nome ?? "").trim()
    const meUser = (u.username ?? "").trim().toLowerCase()
    const isBambiniScope = u.leadFilter === "bambini"
    const all = leadsStore.list({})
    const filtered = all.filter((lead) => {
      const assignedNome = String(lead.consulenteNome ?? "").trim()
      const assignedId = String(lead.consulenteId ?? "").trim().toLowerCase()
      const assignedToMe =
        (meNome.length > 0 && assignedNome.length > 0 && assignedNome.toLowerCase() === meNome.toLowerCase()) ||
        (meUser.length > 0 && assignedId.length > 0 && assignedId === meUser)
      if (assignedToMe) return true
      const cat = lead.categoria ?? "generale"
      if (isBambiniScope) return cat === "bambini"
      return cat === "generale"
    })
    res.json(filtered)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/**
 * Presa in carico lead (operatore).
 * Una volta assegnato a una consulente, non può essere riassegnato da altri.
 */
export async function assignLeadToMe(req: Request, res: Response) {
  try {
    const consulenteNome = getOperatoreConsulenteNome(req)
    if (!consulenteNome) return res.status(403).json({ message: "Solo operatore può assegnarsi un lead" })
    const id = String(req.params.id ?? "").trim()
    if (!id) return res.status(400).json({ message: "id lead mancante" })
    const lead = leadsStore.get(id)
    if (!lead) return res.status(404).json({ message: "Lead non trovato" })
    const already = (lead.consulenteNome ?? "").trim()
    if (already && already.toLowerCase() !== consulenteNome.toLowerCase()) {
      return res.status(409).json({ message: `Lead già assegnato a ${already}` })
    }
    const consulenteId = (getScopedUser(req).username ?? "").trim() || undefined
    const updated = leadsStore.update(id, { consulenteNome, ...(consulenteId ? { consulenteId } : {}) })
    if (!updated) return res.status(404).json({ message: "Lead non trovato" })
    res.json(updated)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Debug: mappa consulenti (nome → id) e conteggi, per capire perché i dati sono vuoti. */
export async function getDebugConsulenti(req: Request, res: Response) {
  try {
    const map = await gestionaleSql.getConsultantIdUtenteMap()
    const byId = new Map<string, string>()
    map.forEach((id, nome) => {
      if (!byId.has(id)) byId.set(id, nome)
    })
    const consulenti = Array.from(byId.entries()).map(([id, nome]) => ({ nome, id }))
    let movimentiTotal = 0
    let abbonamentiTotal = 0
    let movimentiConFiltro = 0
    let abbonamentiConFiltro = 0
    let sampleMovimentiKeys: string[] = []
    let sampleAbbonamentiKeys: string[] = []
    let movimentiCarmen = 0
    let abbonamentiCarmen = 0
    if (gestionaleSql.isGestionaleConfigured()) {
      const [allMov, allAbb] = await Promise.all([
        gestionaleSql.queryMovimentiVenduto(),
        gestionaleSql.queryAbbonamenti(),
      ])
      movimentiTotal = allMov.length
      abbonamentiTotal = allAbb.length
      if (allMov.length > 0) sampleMovimentiKeys = Object.keys(allMov[0] as object)
      if (allAbb.length > 0) sampleAbbonamentiKeys = Object.keys(allAbb[0] as object)
      if (consulenti.length > 0) {
        const id = consulenti[0].id
        const [mov, abb] = await Promise.all([
          gestionaleSql.queryMovimentiVenduto(id),
          gestionaleSql.queryAbbonamenti(id),
        ])
        movimentiConFiltro = mov.length
        abbonamentiConFiltro = abb.length
      }
    }
    const idCarmen = map.get("Carmen Severino") ?? map.get("carmen severino")
    if (idCarmen && gestionaleSql.isGestionaleConfigured()) {
      const [movC, abbC] = await Promise.all([
        gestionaleSql.queryMovimentiVenduto(idCarmen),
        gestionaleSql.queryAbbonamenti(idCarmen),
      ])
      movimentiCarmen = movC.length
      abbonamentiCarmen = abbC.length
    }
    res.json({
      consulenti,
      movimentiTotal,
      abbonamentiTotal,
      tableAbbonamenti: gestionaleSql.getAbbonamentiTableName(),
      movimentiConFiltroId: consulenti[0]?.id ?? null,
      movimentiConFiltro,
      abbonamentiConFiltro,
      idCarmen: idCarmen ?? null,
      movimentiCarmen,
      abbonamentiCarmen,
      sampleMovimentiKeys,
      sampleAbbonamentiKeys,
    })
  } catch (e) {
    res.status(500).json({ error: (e as Error).message })
  }
}

/** Verifica connessione SQL: utile per capire se .env e il DB sono ok. */
export async function getSqlStatus(req: Request, res: Response) {
  const configured = gestionaleSql.isGestionaleConfigured()
  if (!configured) {
    return res.json({
      configured: false,
      connected: false,
      message: "SQL non configurato: imposta SQL_CONNECTION_STRING in apps/api/.env",
    })
  }
  try {
    const pool = await gestionaleSql.getPool()
    if (!pool) {
      const err = gestionaleSql.getLastConnectionError()
      return res.json({
        configured: true,
        connected: false,
        message: "Connessione fallita.",
        error: err ?? "Controlla server, database, user, password e rete (porta 1433, firewall).",
      })
    }
    const [clientiRows, abbonamentiRows] = await Promise.all([
      gestionaleSql.queryClienti(),
      gestionaleSql.queryAbbonamenti(),
    ])
    res.json({
      configured: true,
      connected: true,
      clienti: clientiRows.length,
      abbonamenti: abbonamentiRows.length,
    })
  } catch (e) {
    res.status(500).json({
      configured: true,
      connected: false,
      error: (e as Error).message,
    })
  }
}

const MESI_LABEL = ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"]
const GIORNI_SETTIMANA = ["Domenica", "Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato"]

function buildDettaglioBloccoFromMovimenti(
  movimenti: Record<string, unknown>[],
  budgetTotale: number,
  budgetProgressivo: number,
  idUtenteToNome?: Map<string, string>
): DettaglioBlocco {
  const consuntivo = movimenti.reduce((s, r) => s + movimentoAmount(r), 0)
  const scostamento = consuntivo - budgetProgressivo
  const trend = budgetProgressivo > 0 ? Math.round(((consuntivo - budgetProgressivo) / budgetProgressivo) * 10000) / 100 : 0
  const consulentiMap = new Map<string, number>()
  movimenti.forEach((r) => {
    const id = String(r.IDVenditore ?? r.IDUtente ?? r.Id ?? r.id ?? "—")
    const nome = idUtenteToNome?.get(id) ?? id
    consulentiMap.set(nome, (consulentiMap.get(nome) ?? 0) + movimentoAmount(r))
  })
  const nConsulenti = Math.max(consulentiMap.size, 1)
  const budgetPerConsulente = budgetTotale / nConsulenti
  const progressivoPerConsulente = budgetProgressivo / nConsulenti
  const perConsulente: DettaglioConsulente[] = Array.from(consulentiMap.entries()).map(([nome, cons]) => {
    const scost = cons - progressivoPerConsulente
    const tr =
      progressivoPerConsulente > 0
        ? Math.round(((cons - progressivoPerConsulente) / progressivoPerConsulente) * 10000) / 100
        : 0
    return {
      consulente: nome,
      budget: Math.round(budgetPerConsulente * 100) / 100,
      budgetProgressivo: Math.round(progressivoPerConsulente * 100) / 100,
      consuntivo: cons,
      scostamento: Math.round(scost * 100) / 100,
      assenze: 0,
      improduttivi: 0,
      trend: tr,
    }
  })
  if (perConsulente.length === 0) {
    perConsulente.push({
      consulente: "Totale",
      budget: Math.round(budgetPerConsulente * 100) / 100,
      budgetProgressivo: Math.round(progressivoPerConsulente * 100) / 100,
      consuntivo: 0,
      scostamento: Math.round(-progressivoPerConsulente * 100) / 100,
      assenze: 0,
      improduttivi: 0,
      trend: 0,
    })
  }
  return {
    budget: Math.round(budgetTotale * 100) / 100,
    budgetProgressivo: Math.round(budgetProgressivo * 100) / 100,
    consuntivo,
    scostamento: Math.round(scostamento * 100) / 100,
    assenze: 0,
    improduttivi: 0,
    trend,
    perConsulente,
  }
}

/** Blocco dettaglio da totali calcolati in SQL (stesso risultato delle query). */
function buildDettaglioBloccoFromTotale(
  consuntivo: number,
  budgetTotale: number,
  budgetProgressivo: number
): DettaglioBlocco {
  const scostamento = consuntivo - budgetProgressivo
  const trend = budgetProgressivo > 0 ? Math.round(((consuntivo - budgetProgressivo) / budgetProgressivo) * 10000) / 100 : 0
  return {
    budget: Math.round(budgetTotale * 100) / 100,
    budgetProgressivo: Math.round(budgetProgressivo * 100) / 100,
    consuntivo,
    scostamento: Math.round(scostamento * 100) / 100,
    assenze: 0,
    improduttivi: 0,
    trend,
    perConsulente: [
      {
        consulente: "Totale",
        budget: Math.round(budgetTotale * 100) / 100,
        budgetProgressivo: Math.round(budgetProgressivo * 100) / 100,
        consuntivo,
        scostamento: Math.round(scostamento * 100) / 100,
        assenze: 0,
        improduttivi: 0,
        trend,
      },
    ],
  }
}

function applyConsuntivoToBlocco(blocco: DettaglioBlocco, consuntivo: number): DettaglioBlocco {
  const scostamento = consuntivo - blocco.budgetProgressivo
  const trend =
    blocco.budgetProgressivo > 0
      ? Math.round(((consuntivo - blocco.budgetProgressivo) / blocco.budgetProgressivo) * 10000) / 100
      : 0
  const perConsulente = (blocco.perConsulente ?? []).map((r) => ({ ...r }))
  if (perConsulente.length === 1 && perConsulente[0]?.consulente === "Totale") {
    perConsulente[0] = {
      ...perConsulente[0]!,
      consuntivo,
      scostamento: Math.round((consuntivo - perConsulente[0]!.budgetProgressivo) * 100) / 100,
      trend:
        perConsulente[0]!.budgetProgressivo > 0
          ? Math.round(((consuntivo - perConsulente[0]!.budgetProgressivo) / perConsulente[0]!.budgetProgressivo) * 10000) /
            100
          : 0,
    }
  }
  return {
    ...blocco,
    consuntivo,
    scostamento: Math.round(scostamento * 100) / 100,
    trend,
    perConsulente,
  }
}

/** Dettaglio con una riga per consulente (admin: tutte e 3). */
function buildDettaglioBloccoFromPerConsulente(rows: DettaglioConsulente[]): DettaglioBlocco {
  const budget = rows.reduce((s, r) => s + r.budget, 0)
  const budgetProgressivo = rows.reduce((s, r) => s + r.budgetProgressivo, 0)
  const consuntivo = rows.reduce((s, r) => s + r.consuntivo, 0)
  const scostamento = consuntivo - budgetProgressivo
  const trend = budgetProgressivo > 0 ? Math.round(((consuntivo - budgetProgressivo) / budgetProgressivo) * 10000) / 100 : 0
  return {
    budget: Math.round(budget * 100) / 100,
    budgetProgressivo: Math.round(budgetProgressivo * 100) / 100,
    consuntivo,
    scostamento: Math.round(scostamento * 100) / 100,
    assenze: 0,
    improduttivi: 0,
    trend,
    perConsulente: rows,
  }
}

function buildDettaglioBlocco(
  abbonamenti: Abbonamento[],
  budgetTotale: number,
  budgetProgressivo: number
): DettaglioBlocco {
  const consuntivo = abbonamenti.reduce((s, a) => s + a.prezzo, 0)
  const scostamento = consuntivo - budgetProgressivo
  const trend =
    budgetProgressivo > 0 ? Math.round(((consuntivo - budgetProgressivo) / budgetProgressivo) * 10000) / 100 : 0
  const consulentiMap = new Map<string, number>()
  abbonamenti.forEach((a) => {
    const nome = a.consulenteNome ?? "—"
    consulentiMap.set(nome, (consulentiMap.get(nome) ?? 0) + a.prezzo)
  })
  const nConsulenti = Math.max(consulentiMap.size, 1)
  const budgetPerConsulente = budgetTotale / nConsulenti
  const progressivoPerConsulente = budgetProgressivo / nConsulenti
  const perConsulente: DettaglioConsulente[] = Array.from(consulentiMap.entries()).map(
    ([nome, cons]) => {
      const scost = cons - progressivoPerConsulente
      const tr =
        progressivoPerConsulente > 0
          ? Math.round(((cons - progressivoPerConsulente) / progressivoPerConsulente) * 10000) / 100
          : 0
      return {
        consulente: nome,
        budget: Math.round(budgetPerConsulente * 100) / 100,
        budgetProgressivo: Math.round(progressivoPerConsulente * 100) / 100,
        consuntivo: cons,
        scostamento: Math.round(scost * 100) / 100,
        assenze: 0,
        improduttivi: 0,
        trend: tr,
      }
    }
  )
  if (perConsulente.length === 0) {
    perConsulente.push({
      consulente: "Totale",
      budget: Math.round(budgetPerConsulente * 100) / 100,
      budgetProgressivo: Math.round(progressivoPerConsulente * 100) / 100,
      consuntivo: 0,
      scostamento: Math.round(-progressivoPerConsulente * 100) / 100,
      assenze: 0,
      improduttivi: 0,
      trend: 0,
    })
  }
  return {
    budget: Math.round(budgetTotale * 100) / 100,
    budgetProgressivo: Math.round(budgetProgressivo * 100) / 100,
    consuntivo,
    scostamento: Math.round(scostamento * 100) / 100,
    assenze: 0,
    improduttivi: 0,
    trend,
    perConsulente,
  }
}

function dettaglioMeseCacheLookupKeys(asOfKey: string, anno: number, mese: number): string[] {
  if (isPastCalendarMonth(anno, mese)) return [lastDayOfMonthKey(anno, mese)]
  const dateKey = baseAsOfDateKey(asOfKey)
  if (isAsOfToday(asOfKey)) {
    return [...new Set([todayHourCacheKey(asOfKey, 0), todayHourCacheKey(asOfKey, -1), dateKey])]
  }
  return [...new Set([cacheAsOfKeyForTotals(asOfKey), dateKey])]
}

async function readDettaglioMeseCache(
  scope: string,
  asOfKey: string,
  anno: number,
  mese: number,
  giorno: number,
  consulente: string | undefined,
  depSig: string,
  allowExpired: boolean
): Promise<{
  result: DettaglioMeseResponse
  cacheAsOf: string
  cacheParams: { anno: number; mese: number; giorno: number; consulente: string | null; v?: string }
} | null> {
  const { cacheParams } = dettaglioMeseCacheLookup(asOfKey, anno, mese, giorno, consulente)
  const versions = [cacheParams.v ?? DASHBOARD_CACHE_V, ...DASHBOARD_CACHE_V_PREV.filter((v) => v !== cacheParams.v)]
  for (const v of versions) {
    const params = { ...cacheParams, v }
    for (const cacheAsOf of dettaglioMeseCacheLookupKeys(asOfKey, anno, mese)) {
      const args = {
        name: "data.dettaglio-mese" as const,
        scope,
        params,
        asOf: cacheAsOf,
        depSig,
      }
      const hit = allowExpired
        ? await cacheGetAllowExpired<DettaglioMeseResponse>(args)
        : await cacheGet<DettaglioMeseResponse>(args)
      if (hit) return { result: hit, cacheAsOf, cacheParams: params }
    }
  }
  return null
}

function synthesizeTodayDettaglioFromYesterday(
  yesterday: DettaglioMeseResponse,
  anno: number,
  mese: number,
  giorno: number,
  giorniNelMese: number
): DettaglioMeseResponse {
  const dataOra = new Date(anno, mese - 1, giorno)
  const giornoLabel = `${GIORNI_SETTIMANA[dataOra.getDay()].toUpperCase()} ${giorno} ${MESI_LABEL[mese - 1].toUpperCase()} ${anno}`
  const budgetGiorno = giorniNelMese > 0 ? yesterday.dettaglioMese.budget / giorniNelMese : 0
  return {
    anno,
    mese,
    meseLabel: `${MESI_LABEL[mese - 1].toUpperCase()} ${anno}`,
    giorno,
    giornoLabel,
    giorniNelMese,
    dettaglioGiorno: {
      ...yesterday.dettaglioGiorno,
      budget: Math.round(budgetGiorno * 100) / 100,
      budgetProgressivo: Math.round(budgetGiorno * 100) / 100,
      consuntivo: 0,
      scostamento: Math.round(-budgetGiorno * 100) / 100,
      trend: 0,
      perConsulente: (yesterday.dettaglioGiorno.perConsulente ?? []).map((r) => ({
        ...r,
        consuntivo: 0,
        scostamento: Math.round(-(r.budget ?? 0) * 100) / 100,
        trend: 0,
      })),
    },
    dettaglioMese: yesterday.dettaglioMese,
  }
}

// Evita che React Query rimanga in loading infinito quando SQL non risponde.
const DETTAGLIO_SQL_TIMEOUT_MS = Number(process.env.DETTAGLIO_SQL_TIMEOUT_MS ?? 45_000)
function withDettaglioSqlTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error("__FITCENTER_DETTAGLIO_SQL_TIMEOUT__")), DETTAGLIO_SQL_TIMEOUT_MS)
    ),
  ])
}

// Timeout dedicato per report/admin (pagina "consulenti"), perché qui facciamo più query in loop.
const REPORT_CONSULENTI_SQL_TIMEOUT_MS = Number(process.env.REPORT_CONSULENTI_SQL_TIMEOUT_MS ?? 45_000)
function withReportConsulentiSqlTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) =>
      setTimeout(
        () => rej(new Error("__FITCENTER_REPORT_CONSULENTI_SQL_TIMEOUT__")),
        REPORT_CONSULENTI_SQL_TIMEOUT_MS
      )
    ),
  ])
}

async function computeAndCacheDettaglioMese(args: {
  anno: number
  mese: number
  giorno: number
  giorniNelMese: number
  consulente: string | undefined
  asOf: { key: string; date: Date }
  scope: string
  cacheAsOf: string
  cacheParams: { anno: number; mese: number; giorno: number; consulente: string | null }
  depSig: string
}): Promise<DettaglioMeseResponse & { _debug?: { consulente: string | undefined; idUtente: string | undefined }; _warning?: string }> {
  const { anno, mese, giorno, giorniNelMese, consulente, asOf, scope, cacheAsOf, cacheParams, depSig } = args
  let abbonamenti: Abbonamento[] = []
  let budgetMese: number
  let fromSql = gestionaleSql.isGestionaleConfigured()
  let dettaglioMeseWarning: string | undefined
  const idUtente = await resolveConsultantId(consulente)
  const movimenti = fromSql ? [] : ((await gestionaleSql.queryMovimentiVenduto(idUtente)) as Record<string, unknown>[])
  const useMovimenti = movimenti.length > 0

  if (fromSql) {
    budgetMese = consulente
      ? budgetConsulenteSalvato(anno, mese, budgetLabelForConsulente(consulente) ?? consulente)
      : budgetPerConsulente.getTotaleMese(anno, mese) || (budgetStore.get(anno, mese) ?? 0)
  } else {
    const { mockAbbonamenti, mockBudget } = await import("../data/mock-gestionale.js")
    abbonamenti = mockAbbonamenti
    budgetMese = mockBudget.find((b) => b.anno === anno && b.mese === mese)?.budget ?? 60000
    if (consulente) abbonamenti = abbonamenti.filter((a) => a.consulenteNome === consulente)
  }

    let budgetGiorno = budgetMese / giorniNelMese
    let budgetProgressivoMese = (budgetMese * giorno) / giorniNelMese

    let bloccoGiorno!: DettaglioBlocco
    let bloccoMese!: DettaglioBlocco
    if (fromSql) {
      try {
        const sqlBuilt = await withDettaglioSqlTimeout(
          (async () => {
            const labels = budgetPerConsulente.getConsulentiLabels()
            if (!idUtente && labels.length > 0) {
              const idParts = await Promise.all(labels.map((label) => resolveConsultantId(label)))
              const mergedIds = gestionaleSql.mergeConsultantIdStrings(idParts)
              const fromMese = `${anno}-${pad2(mese)}-01`
              const toGiorno = `${anno}-${pad2(mese)}-${pad2(giorno)}`
              let crossElenco: {
                rows: { giaNelVenduto: boolean; dataCross: string; idVenditore: number; totale: number }[]
                totale: number
                totaleExtra: number
                totaleGiaNelConsuntivo: number
                extraCount: number
              } = { rows: [], totale: 0, totaleExtra: 0, totaleGiaNelConsuntivo: 0, extraCount: 0 }
              try {
                if (mergedIds) {
                  crossElenco = await gestionaleSql.getVenditeCrossElenco(fromMese, toGiorno, mergedIds)
                }
              } catch {
                /* extra cross opzionale sulle righe consulente */
              }
              const consulentiRows = await Promise.all(
                labels.map(async (label, i) => {
                  const id = idParts[i]
                  const budgetCons = budgetConsulenteSalvato(anno, mese, label)
                  const budgetGiornoCons = budgetCons / giorniNelMese
                  const budgetProgressivoMeseCons = (budgetCons * giorno) / giorniNelMese
                  const [baseGiorno, baseMese] = await Promise.all([
                    gestionaleSql.getVenditeBaseEuroPeriodo(toGiorno, toGiorno, id),
                    gestionaleSql.getVenditeBaseEuroPeriodo(fromMese, toGiorno, id),
                  ])
                  const extraGiorno = gestionaleSql.crossExtraEuroForConsultant(crossElenco, id, toGiorno)
                  const extraMese = gestionaleSql.crossExtraEuroForConsultant(crossElenco, id)
                  const venditeGiorno = Math.round((baseGiorno + extraGiorno) * 100) / 100
                  const venditeMese = Math.round((baseMese + extraMese) * 100) / 100
                  const scostG = venditeGiorno - budgetGiornoCons
                  const scostM = venditeMese - budgetProgressivoMeseCons
                  const trendG = budgetGiornoCons > 0 ? Math.round((venditeGiorno / budgetGiornoCons) * 10000) / 100 : 0
                  const trendM =
                    budgetProgressivoMeseCons > 0 ? Math.round((venditeMese / budgetProgressivoMeseCons) * 10000) / 100 : 0
                  return {
                    giorno: {
                      consulente: label,
                      budget: Math.round(budgetGiornoCons * 100) / 100,
                      budgetProgressivo: Math.round(budgetGiornoCons * 100) / 100,
                      consuntivo: venditeGiorno,
                      scostamento: Math.round(scostG * 100) / 100,
                      assenze: 0,
                      improduttivi: 0,
                      trend: trendG,
                    } satisfies DettaglioConsulente,
                    mese: {
                      consulente: label,
                      budget: Math.round(budgetCons * 100) / 100,
                      budgetProgressivo: Math.round(budgetProgressivoMeseCons * 100) / 100,
                      consuntivo: venditeMese,
                      scostamento: Math.round(scostM * 100) / 100,
                      assenze: 0,
                      improduttivi: 0,
                      trend: trendM,
                    } satisfies DettaglioConsulente,
                  }
                })
              )
              const perConsulenteGiorno = consulentiRows.map((r) => r.giorno)
              const perConsulenteMese = consulentiRows.map((r) => r.mese)
              let bloccoGiorno = buildDettaglioBloccoFromPerConsulente(perConsulenteGiorno)
              let bloccoMese = buildDettaglioBloccoFromPerConsulente(perConsulenteMese)
              // Riepilogo = stesso totale della card «Entrate mese» (query merged, non somma righe).
              if (mergedIds) {
                const [totGiorno, totMese] = await Promise.all([
                  gestionaleSql.getVenditeTotaleGiorno(anno, mese, giorno, mergedIds),
                  gestionaleSql.getVenditeProgressivoMese(anno, mese, giorno, mergedIds),
                ])
                bloccoGiorno = applyConsuntivoToBlocco(bloccoGiorno, totGiorno)
                bloccoMese = applyConsuntivoToBlocco(bloccoMese, totMese)
              }
              return { bloccoGiorno, bloccoMese }
            }
            const [totaleGiornoSql, totaleMeseSql] = await Promise.all([
              gestionaleSql.getVenditeTotaleGiorno(anno, mese, giorno, idUtente),
              gestionaleSql.getVenditeProgressivoMese(anno, mese, giorno, idUtente),
            ])
            return {
              bloccoGiorno: buildDettaglioBloccoFromTotale(totaleGiornoSql, budgetGiorno, budgetGiorno),
              bloccoMese: buildDettaglioBloccoFromTotale(totaleMeseSql, budgetMese, budgetProgressivoMese),
            }
          })()
        )
        bloccoGiorno = sqlBuilt.bloccoGiorno
        bloccoMese = sqlBuilt.bloccoMese
      } catch (e) {
        if ((e as Error).message === "__FITCENTER_DETTAGLIO_SQL_TIMEOUT__") {
          throw e
        }
        throw e
      }
    }

    if (!fromSql && useMovimenti) {
      const nomeToId = await gestionaleSql.getConsultantIdUtenteMap()
      const idToNome = new Map<string, string>()
      nomeToId.forEach((id, nome) => idToNome.set(id, nome))
      const movArr = movimenti as Record<string, unknown>[]
      const movimentiMese = movArr.filter((r) => {
        const d = movimentoDate(r)
        if (!d || !movimentoCountAsSale(r)) return false
        const p = toDateParts(d)
        return p.year === anno && p.month === mese && p.day <= giorno!
      })
      const movimentiGiorno = movArr.filter((r) => {
        const d = movimentoDate(r)
        if (!d || !movimentoCountAsSale(r)) return false
        const p = toDateParts(d)
        return p.year === anno && p.month === mese && p.day === giorno
      })
      bloccoGiorno = buildDettaglioBloccoFromMovimenti(movimentiGiorno, budgetGiorno, budgetGiorno, idToNome)
      bloccoMese = buildDettaglioBloccoFromMovimenti(movimentiMese, budgetMese, budgetProgressivoMese, idToNome)
    } else if (!fromSql) {
      const fineGiorno = new Date(anno, mese - 1, giorno, 23, 59, 59)
      const venditeAbb = abbonamenti.filter((a) => !a.isTesseramento && !isEsclusoVenditeListe(a))
      const abbonamentiMese = venditeAbb.filter((a) => {
        const d = new Date(a.dataInizio)
        return d.getFullYear() === anno && d.getMonth() + 1 === mese && d <= fineGiorno
      })
      const abbonamentiGiorno = abbonamentiMese.filter((a) => {
        const d = new Date(a.dataInizio)
        return d.getDate() === giorno
      })
      bloccoGiorno = buildDettaglioBlocco(abbonamentiGiorno, budgetGiorno, budgetGiorno)
      bloccoMese = buildDettaglioBlocco(abbonamentiMese, budgetMese, budgetProgressivoMese)
    }

    const dataOra = new Date(anno, mese - 1, giorno)
    const giornoLabel = `${GIORNI_SETTIMANA[dataOra.getDay()].toUpperCase()} ${giorno} ${MESI_LABEL[mese - 1].toUpperCase()} ${anno}`

    const result: DettaglioMeseResponse & {
      _debug?: { consulente: string | undefined; idUtente: string | undefined }
      _warning?: string
    } = {
      anno,
      mese,
      meseLabel: `${MESI_LABEL[mese - 1].toUpperCase()} ${anno}`,
      giorno,
      giornoLabel,
      giorniNelMese,
      dettaglioGiorno: bloccoGiorno,
      dettaglioMese: bloccoMese,
      _debug: { consulente, idUtente: idUtente ?? undefined },
      ...(dettaglioMeseWarning ? { _warning: dettaglioMeseWarning } : {}),
    }
    if (dettaglioMeseWarning) return result

    await persistTotalsSnapshot({
      name: "data.dettaglio-mese",
      scope,
      params: cacheParams,
      asOfKey: asOf.key,
      cacheAsOf,
      depSig,
      ttlMs: getCacheTtlMsForAsOf(cacheAsOf, 0),
      value: result,
    })
    return result
}

export async function getDettaglioMese(req: Request, res: Response) {
  try {
    const anno = Number(req.query.anno)
    const mese = Number(req.query.mese)
    let giorno = req.query.giorno != null ? Number(req.query.giorno) : null
    if (isNaN(anno) || isNaN(mese) || mese < 1 || mese > 12) {
      return res.status(400).json({ message: "anno e mese obbligatori e validi" })
    }
    const operatoreNome = getOperatoreConsulenteNome(req)
    const consulente = operatoreNome ?? ((req.query.consulente as string) || undefined)
    const giorniNelMese = new Date(anno, mese, 0).getDate()
    if (giorno == null || isNaN(giorno)) {
      const oggi = toDateParts(parseAsOf(req).date)
      giorno = oggi.year === anno && oggi.month === mese
        ? Math.min(oggi.day, giorniNelMese)
        : giorniNelMese
    }
    giorno = Math.min(Math.max(1, giorno), giorniNelMese)

    const scope = cacheScope(req)
    const asOf = parseAsOf(req)
    const { cacheAsOf, cacheParams } = dettaglioMeseCacheLookup(asOf.key, anno, mese, giorno, consulente)
    const depSig = getFrozenDepSig(cacheAsOf, await getBudgetDepSig())
    const fresh = await readDettaglioMeseCache(scope, asOf.key, anno, mese, giorno, consulente, depSig, false)
    if (fresh) return res.json(fresh.result)

    const computeArgs = {
      anno,
      mese,
      giorno,
      giorniNelMese,
      consulente,
      asOf,
      scope,
      cacheAsOf,
      cacheParams,
      depSig,
    }
    const inflightKey = `dettaglio-mese:${scope}:${cacheAsOf}:${JSON.stringify(cacheParams)}`
    const stale = await readDettaglioMeseCache(scope, asOf.key, anno, mese, giorno, consulente, depSig, true)
    if (stale) {
      res.json(stale.result)
      void shareInflight(inflightKey, () => computeAndCacheDettaglioMese(computeArgs)).catch(() => {})
      return
    }

    if (isAsOfToday(asOf.key)) {
      const yKey = previousDateKey(asOf.key)
      const yParts = parseYmdKey(yKey)
      if (yParts && yParts.month === mese && yParts.year === anno) {
        const yHit = await readDettaglioMeseCache(scope, yKey, anno, mese, yParts.day, consulente, depSig, true)
        if (yHit) {
          res.json(synthesizeTodayDettaglioFromYesterday(yHit.result, anno, mese, giorno, giorniNelMese))
          void shareInflight(inflightKey, () => computeAndCacheDettaglioMese(computeArgs)).catch(() => {})
          return
        }
      }
    }

    try {
      const result = await shareInflight(inflightKey, () => computeAndCacheDettaglioMese(computeArgs))
      return res.json(result)
    } catch (e) {
      if ((e as Error).message === "__FITCENTER_DETTAGLIO_SQL_TIMEOUT__") {
        const staleAfter = await readDettaglioMeseCache(scope, asOf.key, anno, mese, giorno, consulente, depSig, true)
        if (staleAfter) return res.json(staleAfter.result)
        return res.status(504).json({ message: `Timeout SQL per dettaglio-mese dopo ${DETTAGLIO_SQL_TIMEOUT_MS} ms` })
      }
      throw e
    }
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}


type DettaglioAnnoPayload = { anno: number; annoLabel: string; dettaglio: DettaglioBlocco }

async function computeAndCacheDettaglioAnno(args: {
  anno: number
  asOf: { key: string; date: Date }
  scope: string
  cacheAsOf: string
  cacheKeyParams: { anno: number; v?: string }
  depSig: string
}): Promise<DettaglioAnnoPayload> {
  const { anno, asOf, scope, cacheAsOf, cacheKeyParams, depSig } = args
  const oggi = toDateParts(asOf.date)
  const labels = budgetPerConsulente.getConsulentiLabels()
  const perConsulente = await Promise.all(
    labels.map(async (label) => {
      const id = await resolveConsultantId(label)
      const throughMonth = anno < oggi.year ? 12 : anno === oggi.year ? oggi.month : 0
      const venditePerMese =
        gestionaleSql.isGestionaleConfigured() && throughMonth > 0
          ? await gestionaleSql.getVenditePerMeseAnno(anno, id, { throughMonth })
          : []
      const venditeAnno = venditePerMese.reduce((s, x) => s + x.totale, 0)
      let budgetAnno = 0
      let budgetProgressivoAnno = 0
      for (let m = 1; m <= 12; m++) {
        const b = budgetConsulenteSalvato(anno, m, label)
        budgetAnno += b
        if (anno < oggi.year || (anno === oggi.year && m < oggi.month)) {
          budgetProgressivoAnno += b
        } else if (anno === oggi.year && m === oggi.month) {
          const giorniNelMese = new Date(anno, m, 0).getDate()
          budgetProgressivoAnno += (b * Math.min(oggi.day, giorniNelMese)) / giorniNelMese
        }
      }
      const scost = venditeAnno - budgetProgressivoAnno
      const trend = budgetProgressivoAnno > 0 ? Math.round((venditeAnno / budgetProgressivoAnno) * 10000) / 100 : 0
      return {
        consulente: label,
        budget: Math.round(budgetAnno * 100) / 100,
        budgetProgressivo: Math.round(budgetProgressivoAnno * 100) / 100,
        consuntivo: venditeAnno,
        scostamento: Math.round(scost * 100) / 100,
        assenze: 0,
        improduttivi: 0,
        trend,
      } satisfies DettaglioConsulente
    })
  )

  const dettaglio = buildDettaglioBloccoFromPerConsulente(perConsulente)
  const payload = { anno, annoLabel: String(anno), dettaglio }
  await persistTotalsSnapshot({
    name: "data.dettaglio-anno",
    scope,
    params: cacheKeyParams,
    asOfKey: asOf.key,
    cacheAsOf,
    depSig,
    ttlMs: getCacheTtlMsForAsOf(cacheAsOf, 0),
    value: payload,
  })
  return payload
}

/** Dettaglio anno: totale + per consulente (budget anno, progressivo a oggi, consuntivo, scostamento, assenze, improduttivi, trend). */
export async function getDettaglioAnno(req: Request, res: Response) {
  try {
    const anno = Number(req.query.anno)
    if (Number.isNaN(anno) || anno < 2000 || anno > 2100) {
      return res.status(400).json({ message: "anno obbligatorio e valido (2000-2100)" })
    }
    const scope = cacheScope(req)
    const asOf = parseAsOf(req)
    const cacheAsOf = dettaglioAnnoCacheAsOf(anno, asOf.key)
    const depSig = getFrozenDepSig(cacheAsOf, await getBudgetDepSig())
    const cacheKeyParams = { anno, v: "cross-cons-3" }
    const cacheArgs = {
      name: "data.dettaglio-anno" as const,
      scope,
      params: cacheKeyParams,
      asOf: cacheAsOf,
      depSig,
    }
    const cached = await cacheGet<DettaglioAnnoPayload>(cacheArgs)
    if (cached) return res.json(cached)

    const computeArgs = { anno, asOf, scope, cacheAsOf, cacheKeyParams, depSig }
    const inflightKey = `dettaglio-anno:${scope}:${cacheAsOf}:${anno}`
    if (isAsOfToday(asOf.key)) {
      const stale = await cacheGetAllowExpired<DettaglioAnnoPayload>(cacheArgs)
      if (stale) {
        res.json(stale)
        void shareInflight(inflightKey, () =>
          withDettaglioSqlTimeout(computeAndCacheDettaglioAnno(computeArgs))
        ).catch(() => {})
        return
      }
    }

    try {
      const payload = await shareInflight(inflightKey, () =>
        withDettaglioSqlTimeout(computeAndCacheDettaglioAnno(computeArgs))
      )
      return res.json(payload)
    } catch (e) {
      if ((e as Error).message === "__FITCENTER_DETTAGLIO_SQL_TIMEOUT__") {
        const stale = await cacheGetAllowExpired<DettaglioAnnoPayload>(cacheArgs)
        if (stale) return res.json(stale)
        return res.status(504).json({ message: `Timeout SQL per totali anno dopo ${DETTAGLIO_SQL_TIMEOUT_MS} ms` })
      }
      throw e
    }
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Follow-up rinnovi abbonamenti: stato e note per abbonamento (come CRM vendita). */
export async function getAbbonamentiFollowUp(req: Request, res: Response) {
  try {
    const all = abbonamentiFollowUpStore.store.getAll()
    res.json(all)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function updateAbbonamentiFollowUp(req: Request, res: Response) {
  try {
    const abbonamentoId = String(req.params.abbonamentoId ?? "")
    if (!abbonamentoId) return res.status(400).json({ message: "abbonamentoId mancante" })
    const body = req.body as {
      stato?: string
      note?: string
      clienteId?: string
      consulenteNome?: string
    }
    const stato = body.stato as abbonamentiFollowUpStore.RinnovoStato | undefined
    const entry = abbonamentiFollowUpStore.store.set(abbonamentoId, {
      stato,
      note: body.note,
    })
    let crm: { ok: boolean; idAppuntamento?: number; message?: string } | undefined
    if (stato) {
      const idUtente = Number(String(body.clienteId ?? "").trim())
      const operatoreNome =
        getOperatoreConsulenteNome(req)?.trim() ||
        String(body.consulenteNome ?? "").trim() ||
        undefined
      crm = await insertCrmRinnovo({
        idUtente,
        stato,
        note: entry.note,
        operatoreNome,
      })
    }
    res.json({ ...entry, crm })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Appuntamenti CRM (RVW_CRMUtenti) per dettaglio abbonamento: venditore, cliente nome/cognome, operatore. Solo mese in corso. */
export async function getCrmAppuntamenti(req: Request, res: Response) {
  try {
    if (!gestionaleSql.isGestionaleConfigured()) {
      return res.json([])
    }
    const nomeVenditore = String(req.query.nomeVenditore ?? "").trim()
    const cognome = String(req.query.cognome ?? "").trim()
    const nome = String(req.query.nome ?? "").trim()
    const nomeOperatore = String(req.query.nomeOperatore ?? getOperatoreConsulenteNome(req) ?? "").trim()
    const rows = await gestionaleSql.queryCrmAppuntamenti({
      nomeVenditore,
      cognome,
      nome,
      nomeOperatore,
    })
    res.json(rows)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Appuntamenti CRM per consulente (operatore): range date, default oggi→+14. */
export async function getCrmAppuntamentiOperatore(req: Request, res: Response) {
  try {
    const from = String(req.query.from ?? "").trim()
    const to = String(req.query.to ?? "").trim()
    const today = new Date()
    const defFrom = today.toISOString().slice(0, 10)
    const defTo = new Date(today.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const fromIso = /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : defFrom
    const toIso = /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : defTo

    if (!gestionaleSql.isGestionaleConfigured()) {
      return res.json({ from: fromIso, to: toIso, rows: [] })
    }

    const operatoreNome = getOperatoreConsulenteNome(req)
    const nomeOperatore = String(operatoreNome ?? (req.query.consulente as string) ?? "").trim()
    if (!nomeOperatore) return res.status(400).json({ message: "consulente/nomeOperatore obbligatorio" })

    const soloTelefonate =
      String(req.query.soloTelefonate ?? "").toLowerCase() === "1" ||
      String(req.query.soloTelefonate ?? "").toLowerCase() === "true"
    const includeCompletate =
      String(req.query.includeCompletate ?? "").toLowerCase() === "1" ||
      String(req.query.includeCompletate ?? "").toLowerCase() === "true"
    const rows = soloTelefonate
      ? await gestionaleSql.queryCrmTelefonateOperatore({
          nomeOperatore,
          from: fromIso,
          to: toIso,
          soloDaFare: !includeCompletate,
        })
      : await gestionaleSql.queryCrmAppuntamentiOperatore({ nomeOperatore, from: fromIso, to: toIso })

    if (soloTelefonate && includeCompletate) {
      const synced = syncCrmTelefonateToStore(
        rows.filter((r) => Boolean(r.dataEvasione?.trim())),
        nomeOperatore
      )
      if (synced > 0) await bumpMetaVersion("chiamate")
    }

    res.json({ from: fromIso, to: toIso, rows })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Appuntamenti CRM per cliente (nome+cognome) nel range date. */
export async function getCrmAppuntamentiCliente(req: Request, res: Response) {
  try {
    if (!gestionaleSql.isGestionaleConfigured()) return res.json({ from: "", to: "", rows: [] })
    const cognome = String(req.query.cognome ?? "").trim()
    const nome = String(req.query.nome ?? "").trim()
    if (!cognome || !nome) return res.status(400).json({ message: "nome e cognome obbligatori" })
    const from = String(req.query.from ?? "").trim()
    const to = String(req.query.to ?? "").trim()
    const today = new Date()
    const defFrom = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)).toISOString().slice(0, 10)
    const defTo = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
    const fromIso = /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : defFrom
    const toIso = /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : defTo
    const rows = await gestionaleSql.queryCrmAppuntamentiCliente({ cognome, nome, from: fromIso, to: toIso })
    res.json({ from: fromIso, to: toIso, rows })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Convalida giorno lavorativo (consulente). */
export async function getConvalidazioni(req: Request, res: Response) {
  try {
    const anno = Number(req.query.anno)
    const mese = Number(req.query.mese)
    const u = getScopedUser(req)
    const operatoreNome = getOperatoreConsulenteNome(req)
    // Admin può richiedere qualsiasi consulente via query; non-admin solo se stesso.
    const consulenteNome =
      (u.role === "admin" ? (req.query.consulente as string) : (operatoreNome ?? (req.query.consulente as string)))?.trim()
    if (Number.isNaN(anno) || Number.isNaN(mese)) {
      return res.status(400).json({ message: "anno e mese obbligatori" })
    }
    if (!consulenteNome) return res.status(400).json({ message: "consulente obbligatorio" })
    const convalidati = convalidazioniStore.getGiorniConvalidati(consulenteNome, anno, mese)
    res.json({ anno, mese, consulenteNome, convalidati })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Admin: convalidazioni mese per tutti i consulenti presenti nello store. */
export async function getConvalidazioniAdminAll(req: Request, res: Response) {
  try {
    const u = getScopedUser(req)
    if (u.role !== "admin") return res.status(403).json({ message: "Permessi insufficienti" })
    const anno = Number(req.query.anno)
    const mese = Number(req.query.mese)
    if (Number.isNaN(anno) || Number.isNaN(mese)) {
      return res.status(400).json({ message: "anno e mese obbligatori" })
    }
    const all = convalidazioniStore.getAllByMonth(anno, mese)
    res.json({ anno, mese, all })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function setConvalidazione(req: Request, res: Response) {
  try {
    const body = req.body as { anno: number; mese: number; giorno: number; convalidato: boolean; consulenteNome: string }
    const { anno, mese, giorno, convalidato } = body
    if (anno == null || mese == null || giorno == null || typeof convalidato !== "boolean") {
      return res.status(400).json({ message: "anno, mese, giorno e convalidato obbligatori" })
    }
    const u = getScopedUser(req)
    const operatoreNome = getOperatoreConsulenteNome(req)
    const consulenteNome = (operatoreNome ?? body.consulenteNome)?.trim()
    if (!consulenteNome) return res.status(400).json({ message: "consulenteNome obbligatorio" })
    if (u.role !== "admin" && operatoreNome && consulenteNome !== operatoreNome) {
      return res.status(403).json({ message: "Permessi insufficienti" })
    }
    convalidazioniStore.set(consulenteNome, anno, mese, giorno, convalidato)
    await bumpMetaVersion("convalidazioni")
    res.json({ anno, mese, giorno, convalidato })
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

/** Ore lavorate: lista (consulente, anno, mese) e creazione. Solo operatore per i propri dati; admin può vedere tutti. */
export async function getOreLavorate(req: Request, res: Response) {
  try {
    const operatoreNome = getOperatoreConsulenteNome(req)
    const consulente = (operatoreNome ?? (req.query.consulente as string))?.trim()
    const anno = req.query.anno != null ? Number(req.query.anno) : undefined
    const mese = req.query.mese != null ? Number(req.query.mese) : undefined
    const list = oreLavorateStore.list({
      consulenteNome: consulente || undefined,
      anno: Number.isNaN(anno as number) ? undefined : (anno as number),
      mese: Number.isNaN(mese as number) ? undefined : (mese as number),
    })
    res.json(list)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function postOraLavorata(req: Request, res: Response) {
  try {
    const body = req.body as { consulenteNome: string; giorno: string; oraInizio: string; oraFine: string }
    const { consulenteNome, giorno, oraInizio, oraFine } = body
    const operatoreNome = getOperatoreConsulenteNome(req)
    const nome = (operatoreNome ?? consulenteNome)?.trim()
    if (!nome) return res.status(400).json({ message: "consulenteNome obbligatorio" })
    const u = getScopedUser(req)
    if (u.role !== "admin" && operatoreNome && nome !== operatoreNome) {
      return res.status(403).json({ message: "Permessi insufficienti" })
    }
    if (!giorno || !/^\d{4}-\d{2}-\d{2}$/.test(giorno)) {
      return res.status(400).json({ message: "giorno obbligatorio (YYYY-MM-DD)" })
    }
    if (!oraInizio || !/^\d{1,2}:\d{2}$/.test(oraInizio)) {
      return res.status(400).json({ message: "oraInizio obbligatorio (HH:mm)" })
    }
    if (!oraFine || !/^\d{1,2}:\d{2}$/.test(oraFine)) {
      return res.status(400).json({ message: "oraFine obbligatorio (HH:mm)" })
    }
    if (oraInizio >= oraFine) {
      return res.status(400).json({ message: "oraFine deve essere successiva a oraInizio" })
    }
    const created = oreLavorateStore.create({ consulenteNome: nome, giorno, oraInizio, oraFine })
    const p = parseIsoDatePartsCalendar(giorno)
    if (p) convalidazioniStore.set(nome, p.year, p.month, p.day, true)
    await bumpMetaVersion("convalidazioni")
    res.status(201).json(created)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function deleteOraLavorata(req: Request, res: Response) {
  try {
    const id = String(req.params.id)
    const operatoreNome = getOperatoreConsulenteNome(req)
    const list = oreLavorateStore.list({})
    const row = list.find((r) => r.id === id)
    if (!row) return res.status(404).json({ message: "Ora lavorata non trovata" })
    const u = getScopedUser(req)
    if (u.role !== "admin" && (operatoreNome ?? "") !== (row.consulenteNome ?? "")) {
      return res.status(403).json({ message: "Puoi eliminare solo le tue ore" })
    }
    oreLavorateStore.delete(id)
    const p = parseIsoDatePartsCalendar(row.giorno)
    if (p) {
      const restano = oreLavorateStore
        .list({ consulenteNome: row.consulenteNome })
        .some((r) => r.giorno === row.giorno)
      if (!restano) convalidazioniStore.set(row.consulenteNome, p.year, p.month, p.day, false)
    }
    await bumpMetaVersion("convalidazioni")
    res.status(204).send()
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

type ReportPeriodo = "week" | "month" | "year"
type ReportMovimentoDettaglio = {
  data: string
  cliente: string
  abbonamento: string
  importo: number
}
type ReportCrossDettaglio = {
  data: string
  cliente: string
  abbonamento: string
  totale: number
}
type ReportOreDettaglio = {
  giorno: string
  oraInizio: string
  oraFine: string
  ore: number
  convalidato: boolean
}
type ReportRow = {
  consulenteNome: string
  vendite: number
  /** Iscrizioni distinte con movimento nel periodo (stesso filtro di Andamento vendite). */
  movimentiAndamento: number
  /** Budget mese intero salvato (mese di «to»). */
  budgetMese: number
  /** Budget prorata sul periodo Dal/Al. */
  budget: number
  percentualeBudget: number
  telefonate: number
  clientiNuovi: number
  rinnovi: number
  invitoClienti: number
  /** Passaggi a CROSS (elenco vendite cross). */
  crossAbbonamenti: number
  crossTotaleEuro: number
  oreLavorate: number
  oreAttese: number
  percentualeOre: number
  giorniConvalidati: number
  giorniConvalidatiLista: string
  dettaglioOreLavorate: ReportOreDettaglio[]
  dettaglioClientiNuovi: ReportMovimentoDettaglio[]
  dettaglioRinnovi: ReportMovimentoDettaglio[]
  dettaglioInvito: ReportMovimentoDettaglio[]
  dettaglioCross: ReportCrossDettaglio[]
  totaleEuroClientiNuovi: number
  totaleEuroRinnovi: number
}

function normalizeCategoryToken(s: string | undefined): string {
  return (s ?? "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

function isMacroClienteNuovo(macro: string): boolean {
  const x = normalizeCategoryToken(macro)
  return x === "NUOVI" || x === "GOLD ESTIVO" || x === "GOLD ESITVO" || x === "GOLD PREMIUM"
}

/** YYYY-MM-DD da dataInizio (mappa già normalizza; evita confronti Date/timezone). */
function abbonamentoDataInizioKey(dataInizio: string | undefined): string | null {
  const key = String(dataInizio ?? "").trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null
}

function abbonamentoInRangeCalendar(dataInizio: string | undefined, fromKey: string, toKey: string): boolean {
  const key = abbonamentoDataInizioKey(dataInizio)
  if (key) return key >= fromKey && key <= toKey
  const di = new Date(String(dataInizio ?? "").trim())
  if (Number.isNaN(di.getTime())) return false
  di.setUTCHours(0, 0, 0, 0)
  const k = di.toISOString().slice(0, 10)
  return k >= fromKey && k <= toKey
}

/** Conteggio report: macro da view; se assente, cerca nelle descrizioni categoria/abbonamento. */
function isMacroClienteNuovoAbb(a: Abbonamento): boolean {
  const macro = a.macroCategoriaDescrizione ?? ""
  if (macro.trim()) {
    if (isMacroClienteNuovo(macro)) return true
    const mx = normalizeCategoryToken(macro)
    if (mx.includes("NUOVI") || mx.includes("GOLD ESTIVO") || mx.includes("GOLD ESITVO") || mx.includes("GOLD PREMIUM")) {
      return true
    }
  }
  const blob = normalizeCategoryToken(`${a.categoriaAbbonamentoDescrizione ?? ""} ${a.abbonamentoDescrizione ?? ""}`)
  if (!blob) return false
  return (
    blob.includes("GOLD ESTIVO") ||
    blob.includes("GOLD ESITVO") ||
    blob.includes("GOLD PREMIUM") ||
    (blob.includes("NUOVI") && !blob.includes("RINNOVI"))
  )
}

function isMacroRinnoviAbb(a: Abbonamento): boolean {
  const macro = a.macroCategoriaDescrizione ?? ""
  if (macro.trim()) {
    const mx = normalizeCategoryToken(macro)
    if (mx === "RINNOVI" || mx.includes("RINNOVI")) return true
  }
  const blob = normalizeCategoryToken(`${a.categoriaAbbonamentoDescrizione ?? ""} ${a.abbonamentoDescrizione ?? ""}`)
  return blob.includes("RINNOVI")
}

function isCategoriaInvitoAbb(a: Abbonamento): boolean {
  // Richiesta: Invito clienti = MacroCategoria=INVITO e Categoria=settimanaprovaingressi
  const macro = normalizeCategoryToken(a.macroCategoriaDescrizione ?? "")
  const cat = normalizeCategoryToken(a.categoriaAbbonamentoDescrizione ?? "")
  const macroKey = macro.replace(/[\s_]+/g, "")
  const catKey = cat.replace(/[\s_]+/g, "")
  return macroKey === "INVITO" && catKey === "SETTIMANAPROVAINGRESSI"
}

function toISODate(d: Date): string {
  const x = new Date(d)
  // Evita scivolamenti di 1 giorno tra timezone (il frontend usa ISO date).
  x.setUTCHours(0, 0, 0, 0)
  return x.toISOString().slice(0, 10)
}

function startOfWeekMonday(date: Date): Date {
  const d = new Date(date)
  d.setUTCHours(0, 0, 0, 0)
  const day = d.getUTCDay() // 0=Sun..6=Sat
  const diff = (day + 6) % 7 // days since Monday
  d.setUTCDate(d.getUTCDate() - diff)
  return d
}

function countWeekdaysMonFri(from: Date, to: Date): number {
  const a = new Date(from)
  a.setUTCHours(0, 0, 0, 0)
  const b = new Date(to)
  b.setUTCHours(0, 0, 0, 0)
  let count = 0
  for (let d = new Date(a); d <= b; d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay()
    if (dow >= 1 && dow <= 5) count++
  }
  return count
}

/** Parsing YYYY-MM-DD senza shift fuso: stessi numeri scelti nel date picker. */
function parseIsoDatePartsCalendar(iso: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (!Number.isFinite(year) || month < 1 || month > 12 || day < 1 || day > 31) return null
  return { year, month, day }
}

/** Come `getDettaglioMese`: giorni nel mese con `new Date(anno, mese, 0).getDate()` (locale server). */
function daysInMonthLocal(year: number, month1to12: number): number {
  return new Date(year, month1to12, 0).getDate()
}

/**
 * Budget prorata sul range [fp, tp] inclusivo, stessa formula del dashboard:
 * per ogni mese, `budgetMese * (giorni nell’intersezione / giorni del mese)`.
 */
function budgetProRataCalendarParts(
  fp: { year: number; month: number; day: number },
  tp: { year: number; month: number; day: number },
  consulenteNome: string
): number {
  if (
    fp.year > tp.year ||
    (fp.year === tp.year && fp.month > tp.month) ||
    (fp.year === tp.year && fp.month === tp.month && fp.day > tp.day)
  ) {
    return 0
  }

  let sum = 0
  let y = fp.year
  let m = fp.month

  while (y < tp.year || (y === tp.year && m <= tp.month)) {
    const dim = daysInMonthLocal(y, m)
    const startD = y === fp.year && m === fp.month ? fp.day : 1
    const endD = y === tp.year && m === tp.month ? tp.day : dim
    const sd = Math.max(1, Math.min(startD, dim))
    const ed = Math.max(1, Math.min(endD, dim))
    if (sd <= ed) {
      const giorni = ed - sd + 1
      const budgetMese = budgetConsulenteSalvato(y, m, consulenteNome)
      sum += dim > 0 ? (budgetMese / dim) * giorni : 0
    }
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return sum
}

/**
 * Euro vendite su [fa,ta] usando solo `getVenditeProgressivoMese` (stessa logica SQL del dashboard).
 * Utile se la CTE sulla view fallisce o non è configurata.
 */
async function venditeEuroRangeViaProgressivo(
  fa: { year: number; month: number; day: number },
  ta: { year: number; month: number; day: number },
  idUtente: string
): Promise<number> {
  if (
    fa.year > ta.year ||
    (fa.year === ta.year && fa.month > ta.month) ||
    (fa.year === ta.year && fa.month === ta.month && fa.day > ta.day)
  ) {
    return 0
  }
  let total = 0
  let y = fa.year
  let m = fa.month
  for (;;) {
    if (y > ta.year || (y === ta.year && m > ta.month)) break
    const dim = daysInMonthLocal(y, m)
    const startD = y === fa.year && m === fa.month ? fa.day : 1
    const endD = y === ta.year && m === ta.month ? ta.day : dim
    if (startD <= endD) {
      const thruEnd = await gestionaleSql.getVenditeProgressivoMese(y, m, endD, idUtente)
      const before = startD > 1 ? await gestionaleSql.getVenditeProgressivoMese(y, m, startD - 1, idUtente) : 0
      total += thruEnd - before
    }
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return Math.max(0, Math.round(total * 100) / 100)
}

function oreDiff(oraInizio: string, oraFine: string): number {
  const [h1, m1] = oraInizio.split(":").map((x) => Number(x))
  const [h2, m2] = oraFine.split(":").map((x) => Number(x))
  if ([h1, m1, h2, m2].some((n) => Number.isNaN(n))) return 0
  const mins = (h2 * 60 + m2) - (h1 * 60 + m1)
  return Math.max(0, mins / 60)
}

function fmtGiornoIt(iso: string): string {
  const p = parseIsoDatePartsCalendar(iso)
  if (!p) return iso
  return `${String(p.day).padStart(2, "0")}/${String(p.month).padStart(2, "0")}`
}

/** Giorni con almeno una fascia in Convalide ore lavorate (fonte del riepilogo). */
function giorniDaOreLavorate(oreRows: { giorno: string }[]): { count: number; lista: string } {
  const seen = new Set<string>()
  const giorni: string[] = []
  for (const r of oreRows.slice().sort((a, b) => a.giorno.localeCompare(b.giorno))) {
    if (!r.giorno || seen.has(r.giorno)) continue
    seen.add(r.giorno)
    giorni.push(fmtGiornoIt(r.giorno))
  }
  return { count: giorni.length, lista: giorni.length ? giorni.join(", ") : "—" }
}

/** Report per consulenti: vendite + telefonate + ore lavorate con % ore (ore/attese) su settimana/mese/anno. */
export async function getReportConsulenti(req: Request, res: Response) {
  try {
    const u = getScopedUser(req)
    if (u.role !== "admin" && u.role !== "operatore") {
      return res.status(403).json({ message: "Permessi insufficienti" })
    }

    const periodo = String(req.query.periodo ?? "week") as ReportPeriodo
    const asOfRaw = String(req.query.asOf ?? "")
    const asOf = asOfRaw && /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) ? new Date(`${asOfRaw}T12:00:00Z`) : new Date()
    const fromRaw = String(req.query.from ?? "")
    const toRaw = String(req.query.to ?? "")
    const selectedConsulentiRaw = String(req.query.consulenti ?? "")
    const selectedConsulenti = selectedConsulentiRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)

    const labels = budgetPerConsulente.getConsulentiLabels()
    let labelsFiltered = selectedConsulenti.length > 0 ? labels.filter((l) => selectedConsulenti.includes(l)) : labels
    const scopedConsulente = u.role === "operatore" ? getOperatoreConsulenteNome(req) : null
    if (scopedConsulente) {
      labelsFiltered = labelsFiltered.filter((l) => l === scopedConsulente)
      if (labelsFiltered.length === 0) labelsFiltered = [scopedConsulente]
    }

    let from: Date
    let to: Date
    const hasCustomRange = /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) && /^\d{4}-\d{2}-\d{2}$/.test(toRaw)
    if (hasCustomRange) {
      from = new Date(`${fromRaw}T00:00:00Z`)
      to = new Date(`${toRaw}T23:59:59.999Z`)
      if (from > to) return res.status(400).json({ message: "Intervallo date non valido (from > to)" })
    } else if (periodo === "year") {
      const y = asOf.getUTCFullYear()
      from = new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0))
      to = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999))
    } else if (periodo === "month") {
      const y = asOf.getUTCFullYear()
      const m = asOf.getUTCMonth() // 0..11
      from = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0))
      to = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999))
    } else {
      from = startOfWeekMonday(asOf)
      to = new Date(from)
      to.setUTCDate(to.getUTCDate() + 6)
    }

    const fromIso = toISODate(from)
    const toIso = toISODate(to)
    const oreAttese = countWeekdaysMonFri(from, to) * 8
    const faCal = hasCustomRange ? parseIsoDatePartsCalendar(fromRaw) : null
    const taCal = hasCustomRange ? parseIsoDatePartsCalendar(toRaw) : null

    // Cache persistente (admin): utile per report storici e per precompute one-shot.
    // asOfKey: usiamo "toIso" perché identifica il punto temporale del report.
    const scope = cacheScope(req)
    const depSig = await getDepSig()
    const consulentiKey = labelsFiltered.join("|")
    const cacheKeyParams = { v: 4, from: fromIso, to: toIso, consulenti: consulentiKey || null }
    const cached = await cacheGet<any>({
      name: "data.report-consulenti",
      scope,
      params: cacheKeyParams,
      asOf: toIso,
      depSig,
    })
    if (cached) return res.json(cached)

    const rows: ReportRow[] = []
    let cachedMockAbbonamenti: Abbonamento[] | null = null

    const crossByVenditore = new Map<number, number>()
    if (gestionaleSql.isGestionaleConfigured()) {
      try {
        const cr = await withReportConsulentiSqlTimeout(
          gestionaleSql.getCrossAbbonamentiDaLogByVenditore(fromIso, toIso)
        )
        if (cr.ok) {
          for (const row of cr.rows) {
            crossByVenditore.set(row.idVenditore, row.cnt)
          }
        }
      } catch {
        /* report resta con cross a 0 */
      }
    }

    const ensureMockLoaded = async () => {
      if (cachedMockAbbonamenti) return cachedMockAbbonamenti
      const mod = await import("../data/mock-gestionale.js")
      cachedMockAbbonamenti = mod.mockAbbonamenti
      return cachedMockAbbonamenti
    }

    for (const consulenteNome of labelsFiltered) {
      let idUtente: string | undefined
      try {
        idUtente = await withReportConsulentiSqlTimeout(resolveConsultantId(consulenteNome))
      } catch (e) {
        if ((e as Error).message !== "__FITCENTER_REPORT_CONSULENTI_SQL_TIMEOUT__") throw e
        idUtente = undefined
      }
      let vendite = 0
      let venditeAbbRows: Abbonamento[] = []
      let reportCountRows: Abbonamento[] = []

      // Budget periodo per consulente (prorata calendario = dettaglio mese; Dal/Al = stringe picker senza UTC)
      let budget = 0
      let budgetMese = 0
      if (hasCustomRange) {
        budget = faCal && taCal ? budgetProRataCalendarParts(faCal, taCal, consulenteNome) : 0
        if (taCal) budgetMese = budgetConsulenteSalvato(taCal.year, taCal.month, consulenteNome)
      } else if (periodo === "year") {
        const y = asOf.getUTCFullYear()
        for (let m = 1; m <= 12; m++) budget += budgetConsulenteSalvato(y, m, consulenteNome)
        budgetMese = budgetConsulenteSalvato(asOf.getUTCFullYear(), asOf.getUTCMonth() + 1, consulenteNome)
      } else if (periodo === "month") {
        budget = budgetConsulenteSalvato(asOf.getUTCFullYear(), asOf.getUTCMonth() + 1, consulenteNome)
        budgetMese = budget
      } else {
        budget = budgetProRataCalendarParts(toDateParts(from), toDateParts(to), consulenteNome)
        const tp = toDateParts(to)
        budgetMese = budgetConsulenteSalvato(tp.year, tp.month, consulenteNome)
      }

      if (gestionaleSql.isGestionaleConfigured() && idUtente) {
        try {
          const abbonRows = await withReportConsulentiSqlTimeout(gestionaleSql.queryAbbonamenti(idUtente))
          const abbonamenti = abbonRows
            .map((r) => rowToAbbonamento(r))
            .filter((a) => !a.isTesseramento)
            .filter((a) => abbonamentoInRangeCalendar(a.dataInizio, fromIso, toIso))
          reportCountRows = abbonamenti
          venditeAbbRows = abbonamenti.filter((a) => !isEsclusoVenditeListe(a))
          vendite = venditeAbbRows.reduce((s, a) => s + (a.prezzo ?? 0), 0)
        } catch (e) {
          if ((e as Error).message !== "__FITCENTER_REPORT_CONSULENTI_SQL_TIMEOUT__") throw e
          await ensureMockLoaded()
          const source = cachedMockAbbonamenti ?? ([] as Abbonamento[])
          const abbonamenti = source
            .filter((a) => (a.consulenteNome ?? "") === consulenteNome)
            .filter((a) => !a.isTesseramento)
            .filter((a) => abbonamentoInRangeCalendar(a.dataInizio, fromIso, toIso))
          reportCountRows = abbonamenti
          venditeAbbRows = abbonamenti.filter((a) => !isEsclusoVenditeListe(a))
          vendite = venditeAbbRows.reduce((s, a) => s + (a.prezzo ?? 0), 0)
        }
      } else {
        await ensureMockLoaded()
        const source = cachedMockAbbonamenti ?? ([] as Abbonamento[])
        const abbonamenti = source
          .filter((a) => (a.consulenteNome ?? "") === consulenteNome)
          .filter((a) => !a.isTesseramento)
          .filter((a) => abbonamentoInRangeCalendar(a.dataInizio, fromIso, toIso))
        reportCountRows = abbonamenti
        venditeAbbRows = abbonamenti.filter((a) => !isEsclusoVenditeListe(a))
        vendite = venditeAbbRows.reduce((s, a) => s + (a.prezzo ?? 0), 0)
      }

      let movimentiAndamento = 0
      let venditeDaViewSql = false
      // Dashboard consuntivo = `getVenditeProgressivoMese` → query per-iscrizione (Totale view + Temp_Stampe).
      // `getVenditeTotaleRangeView` somma invece SUM(M.Importo): più alta se ci sono più movimenti sulla stessa iscrizione.
      const venditeByMovimento = process.env.GESTIONALE_VENDITE_BY_MOVIMENTO === "true"
      if (gestionaleSql.isGestionaleConfigured() && idUtente) {
        try {
          const [euro, mov] = await Promise.all([
            venditeByMovimento
              ? withReportConsulentiSqlTimeout(gestionaleSql.getVenditeTotaleRangeView(fromIso, toIso, idUtente))
              : Promise.resolve({ ok: false as const, totaleEuro: 0 }),
            withReportConsulentiSqlTimeout(
              gestionaleSql.getVenditeMovimentiCategoriaDurata(fromIso, toIso, idUtente)
            ),
          ])
          if (euro.ok) {
            vendite = euro.totaleEuro
            venditeDaViewSql = true
          }
          movimentiAndamento = mov.totalCount ?? 0
        } catch {
          /* mantieni vendite da abbonamenti */
        }
      }

      if (gestionaleSql.isGestionaleConfigured() && idUtente && !venditeDaViewSql) {
        try {
          if (hasCustomRange && faCal && taCal) {
            vendite = await withReportConsulentiSqlTimeout(
              venditeEuroRangeViaProgressivo(faCal, taCal, idUtente)
            )
          } else if (periodo === "week") {
            const rf = toDateParts(from)
            const rt = toDateParts(to)
            vendite = await withReportConsulentiSqlTimeout(
              venditeEuroRangeViaProgressivo(
                { year: rf.year, month: rf.month, day: rf.day },
                { year: rt.year, month: rt.month, day: rt.day },
                idUtente
              )
            )
          } else {
            const f = parseIsoDatePartsCalendar(fromIso)
            const t = parseIsoDatePartsCalendar(toIso)
            if (f && t) {
              vendite = await withReportConsulentiSqlTimeout(
                venditeEuroRangeViaProgressivo(f, t, idUtente)
              )
            }
          }
        } catch {
          /* vendite da abbonamenti */
        }
      }

      // Telefonate: sync da gestionale + registro locale.
      if (gestionaleSql.isGestionaleConfigured()) {
        try {
          const crmTel = await gestionaleSql.queryCrmTelefonateOperatore({
            nomeOperatore: consulenteNome,
            from: fromIso,
            to: toIso,
            soloDaFare: false,
          })
          syncCrmTelefonateToStore(crmTel, consulenteNome)
        } catch {
          /* sync best-effort */
        }
      }
      const chiamate = chiamateStore.list({
        consulenteId: consulenteNome,
        da: fromIso,
        a: toIso,
      })
      const telefonate = chiamate.length

      // Ore lavorate: persistite localmente.
      const oreRows = oreLavorateStore.list({ consulenteNome })
        .filter((r) => r.giorno >= fromIso && r.giorno <= toIso)
      const oreLavorate = oreRows.reduce((s, r) => s + oreDiff(r.oraInizio, r.oraFine), 0)
      const percentualeOre = oreAttese > 0 ? Math.round((oreLavorate / oreAttese) * 1000) / 10 : 0
      const { count: giorniConvalidati, lista: giorniConvalidatiLista } = giorniDaOreLavorate(oreRows)
      const dettaglioOreLavorate: ReportOreDettaglio[] = oreRows
        .slice()
        .sort((a, b) => a.giorno.localeCompare(b.giorno) || a.oraInizio.localeCompare(b.oraInizio))
        .map((r) => ({
          giorno: r.giorno,
          oraInizio: r.oraInizio,
          oraFine: r.oraFine,
          ore: Math.round(oreDiff(r.oraInizio, r.oraFine) * 10) / 10,
          convalidato: true,
        }))
      const percentualeBudget = budget > 0 ? Math.round((vendite / budget) * 1000) / 10 : 0

      let clientiNuovi = 0
      let rinnovi = 0
      let invitoClienti = 0
      if (gestionaleSql.isGestionaleConfigured() && idUtente) {
        try {
          const conteggi = await withReportConsulentiSqlTimeout(
            gestionaleSql.getReportConteggiAndamento(fromIso, toIso, idUtente)
          )
          if (conteggi.ok) {
            clientiNuovi = conteggi.clientiNuovi
            rinnovi = conteggi.rinnovi
            invitoClienti = conteggi.invitoClienti
          } else {
            clientiNuovi = reportCountRows.filter((a) => isMacroClienteNuovoAbb(a)).length
            rinnovi = reportCountRows.filter((a) => isMacroRinnoviAbb(a)).length
            invitoClienti = reportCountRows.filter((a) => isCategoriaInvitoAbb(a)).length
          }
        } catch {
          clientiNuovi = reportCountRows.filter((a) => isMacroClienteNuovoAbb(a)).length
          rinnovi = reportCountRows.filter((a) => isMacroRinnoviAbb(a)).length
          invitoClienti = reportCountRows.filter((a) => isCategoriaInvitoAbb(a)).length
        }
      } else {
        clientiNuovi = reportCountRows.filter((a) => isMacroClienteNuovoAbb(a)).length
        rinnovi = reportCountRows.filter((a) => isMacroRinnoviAbb(a)).length
        invitoClienti = reportCountRows.filter((a) => isCategoriaInvitoAbb(a)).length
      }

      let crossAbbonamenti = 0
      let crossTotaleEuro = 0
      const dettaglioCross: ReportCrossDettaglio[] = []
      if (idUtente) {
        try {
          const crossElenco = await withReportConsulentiSqlTimeout(
            gestionaleSql.getVenditeCrossElenco(fromIso, toIso, idUtente)
          )
          crossAbbonamenti = crossElenco.rows.length
          crossTotaleEuro = Math.round(crossElenco.totale * 100) / 100
          for (const cr of crossElenco.rows) {
            dettaglioCross.push({
              data: cr.dataCross,
              cliente: cr.cliente,
              abbonamento: cr.abbonamento,
              totale: Math.round(cr.totale * 100) / 100,
            })
          }
        } catch {
          for (const vid of gestionaleSql.parseConsultantIds(idUtente)) {
            crossAbbonamenti += crossByVenditore.get(vid) ?? 0
          }
        }
      }

      let dettaglioClientiNuovi: ReportMovimentoDettaglio[] = []
      let dettaglioRinnovi: ReportMovimentoDettaglio[] = []
      let dettaglioInvito: ReportMovimentoDettaglio[] = []
      let totaleEuroClientiNuovi = 0
      let totaleEuroRinnovi = 0
      if (gestionaleSql.isGestionaleConfigured() && idUtente) {
        try {
          const [nuovi, rin, inv] = await Promise.all([
            withReportConsulentiSqlTimeout(gestionaleSql.getReportMovimentiElenco(fromIso, toIso, idUtente, "clientiNuovi")),
            withReportConsulentiSqlTimeout(gestionaleSql.getReportMovimentiElenco(fromIso, toIso, idUtente, "rinnovi")),
            withReportConsulentiSqlTimeout(gestionaleSql.getReportInvitoElenco(fromIso, toIso, idUtente)),
          ])
          if (nuovi.ok) {
            dettaglioClientiNuovi = nuovi.rows
            totaleEuroClientiNuovi = nuovi.totaleEuro
            if (clientiNuovi === 0) clientiNuovi = nuovi.rows.length
          }
          if (rin.ok) {
            dettaglioRinnovi = rin.rows
            totaleEuroRinnovi = rin.totaleEuro
            if (rinnovi === 0) rinnovi = rin.rows.length
          }
          if (inv.ok) {
            dettaglioInvito = inv.rows
            if (invitoClienti === 0) invitoClienti = inv.rows.length
          }
        } catch {
          /* mantieni conteggi aggregati */
        }
      }

      rows.push({
        consulenteNome,
        vendite: Math.round(vendite * 100) / 100,
        movimentiAndamento,
        budgetMese: Math.round(budgetMese * 100) / 100,
        budget: Math.round(budget * 100) / 100,
        percentualeBudget,
        telefonate,
        clientiNuovi,
        rinnovi,
        invitoClienti,
        crossAbbonamenti,
        crossTotaleEuro,
        oreLavorate: Math.round(oreLavorate * 10) / 10,
        oreAttese,
        percentualeOre,
        giorniConvalidati,
        giorniConvalidatiLista,
        dettaglioOreLavorate,
        dettaglioClientiNuovi,
        dettaglioRinnovi,
        dettaglioInvito,
        dettaglioCross,
        totaleEuroClientiNuovi,
        totaleEuroRinnovi,
      })
    }

    rows.sort((a, b) => b.vendite - a.vendite)

    const sumV = rows.reduce((s, r) => s + r.vendite, 0)
    const sumB = rows.reduce((s, r) => s + r.budget, 0)
    const sumBMese = rows.reduce((s, r) => s + r.budgetMese, 0)
    const sumMov = rows.reduce((s, r) => s + r.movimentiAndamento, 0)
    const sumTel = rows.reduce((s, r) => s + r.telefonate, 0)
    const sumNuovi = rows.reduce((s, r) => s + r.clientiNuovi, 0)
    const sumRin = rows.reduce((s, r) => s + r.rinnovi, 0)
    const sumInv = rows.reduce((s, r) => s + r.invitoClienti, 0)
    const sumCross = rows.reduce((s, r) => s + r.crossAbbonamenti, 0)
    const sumCrossEuro = rows.reduce((s, r) => s + r.crossTotaleEuro, 0)
    const sumEuroNuovi = rows.reduce((s, r) => s + r.totaleEuroClientiNuovi, 0)
    const sumEuroRin = rows.reduce((s, r) => s + r.totaleEuroRinnovi, 0)
    const sumOre = rows.reduce((s, r) => s + r.oreLavorate, 0)
    const sumConvalidati = rows.reduce((s, r) => s + r.giorniConvalidati, 0)
    const scost = Math.round((sumV - sumB) * 100) / 100
    const pctB = sumB > 0 ? Math.round((sumV / sumB) * 1000) / 10 : 0
    const oreAtteseRiga = rows.length > 0 ? rows[0].oreAttese : 0
    const oreAtteseTotale = oreAtteseRiga * rows.length
    const pctOre =
      rows.length > 0 && oreAtteseTotale > 0
        ? Math.round((sumOre / oreAtteseTotale) * 1000) / 10
        : 0

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
    res.setHeader("Pragma", "no-cache")
    const payload = {
      periodo,
      from: fromIso,
      to: toIso,
      computedAt: new Date().toISOString(),
      rows,
      totals: {
        movimentiAndamento: sumMov,
        vendite: Math.round(sumV * 100) / 100,
        budgetMese: Math.round(sumBMese * 100) / 100,
        budget: Math.round(sumB * 100) / 100,
        scostamento: scost,
        percentualeBudget: pctB,
        telefonate: sumTel,
        clientiNuovi: sumNuovi,
        rinnovi: sumRin,
        invitoClienti: sumInv,
        crossAbbonamenti: sumCross,
        crossTotaleEuro: Math.round(sumCrossEuro * 100) / 100,
        totaleEuroClientiNuovi: Math.round(sumEuroNuovi * 100) / 100,
        totaleEuroRinnovi: Math.round(sumEuroRin * 100) / 100,
        oreLavorate: Math.round(sumOre * 10) / 10,
        oreAttese: oreAtteseTotale,
        percentualeOre: pctOre,
        giorniConvalidati: sumConvalidati,
      },
    }

    await cacheSet({
      name: "data.report-consulenti",
      scope,
      params: cacheKeyParams,
      asOf: toIso,
      depSig,
      ttlMs: getCacheTtlMsForAsOf(toIso, 60_000),
      value: payload,
    })

    res.json(payload)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}

export async function getCassaMovimentiUtenti(req: Request, res: Response) {
  try {
    const rawAsOf = String(req.query.asOf ?? "").trim()
    const asOfIso = rawAsOf && /^\d{4}-\d{2}-\d{2}$/.test(rawAsOf) ? rawAsOf : undefined
    const windowMinutes = parseIntParam(req.query.windowMinutes, 1, 24 * 60)
    const limit = parseIntParam(req.query.limit, 50, 2000) ?? undefined
    const out = await gestionaleSql.queryCassaMovimentiUtenti({
      asOfIso,
      windowMinutes: windowMinutes ?? undefined,
      limit,
    })
    res.json(out)
  } catch (e) {
    res.status(500).json({ message: (e as Error).message })
  }
}
