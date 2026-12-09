import { FIC_DEFAULT_REPARTO, ficStore, maskToken, type FicConfig } from "../store/fattureincloud.js"

const BASE = "https://api-v2.fattureincloud.it"
const TYPES = ["expense", "self_invoice", "invoice", "receipt", "credit_note", "other", "received_self_invoice", "passive_credit_note"] as const

export type FicCompany = {
  id: number
  name: string
  accessToken?: string
}

export type FicDoc = {
  id: number
  type: string
  fornitore: string
  numeroDocumento: string
  dataDocumento: string
  descrizione: string
  totale: number
}

export type FicIssuedDoc = {
  id: number
  type: string
  cliente: string
  numeroDocumento: string
  dataDocumento: string
  descrizione: string
  totale: number
  imponibile: number
  competenzaMese: string
}

export type FicIssuedTipo = "Danza" | "Recupero utenze" | "Affitto spazi" | "Convenzione"

export type FicAmmIssuedTotals = {
  ricaviDanza: number
  nFattureDanza: number
  ricaviAffitti: number
  nFattureAffitti: number
  ricaviConvenzioni: number
  nFattureConvenzioni: number
  recuperiUtenze: number
  recuperiUtenzePerMese: Record<string, number>
}

type FicJson = Record<string, unknown>

function envToken(): string {
  return (process.env.FATTUREINCLOUD_ACCESS_TOKEN ?? "").trim()
}

function envCompanyId(): number {
  const n = Number(process.env.FATTUREINCLOUD_COMPANY_ID ?? "")
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function resolvedConfig(): { cfg: FicConfig | null; fromEnv: boolean } {
  const stored = ficStore.get()
  const token = envToken() || stored?.accessToken || ""
  const companyId = envCompanyId() || stored?.companyId || 0
  if (!token || !companyId) {
    if (token && !companyId) {
      return {
        cfg: {
          accessToken: token,
          companyId: 0,
          companyName: stored?.companyName ?? "",
          defaultRepartoId: stored?.defaultRepartoId || FIC_DEFAULT_REPARTO,
          connectedAt: stored?.connectedAt ?? "",
          lastSyncAt: stored?.lastSyncAt,
        },
        fromEnv: Boolean(envToken()),
      }
    }
    return { cfg: null, fromEnv: Boolean(envToken()) }
  }
  return {
    cfg: {
      accessToken: token,
      companyId,
      companyName: stored?.companyName ?? "",
      defaultRepartoId: stored?.defaultRepartoId || FIC_DEFAULT_REPARTO,
      connectedAt: stored?.connectedAt ?? "",
      lastSyncAt: stored?.lastSyncAt,
    },
    fromEnv: Boolean(envToken()),
  }
}

function errOf(status: number, body: unknown, fallback: string): Error {
  const o = body && typeof body === "object" ? (body as FicJson) : {}
  const nested = o.error && typeof o.error === "object" ? (o.error as FicJson) : o
  const msg = String(nested.message ?? o.message ?? fallback).trim() || fallback
  const e = new Error(
    status === 401 || status === 403
      ? "Token Fatture in Cloud non valido o senza permesso sui documenti richiesti."
      : msg
  )
  ;(e as Error & { status: number }).status = status >= 400 && status < 600 ? status : 502
  return e
}

async function ficFetch(path: string, token: string): Promise<FicJson> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
  })
  let json: unknown = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  if (!res.ok) throw errOf(res.status, json, `Fatture in Cloud HTTP ${res.status}`)
  return (json && typeof json === "object" ? json : {}) as FicJson
}

function walkCompanies(list: unknown, out: FicCompany[]) {
  if (!Array.isArray(list)) return
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue
    const c = raw as FicJson
    const id = Number(c.id)
    if (!Number.isFinite(id) || id <= 0) continue
    const tok = String(c.access_token ?? "").trim()
    out.push({ id, name: String(c.name ?? "").trim(), accessToken: tok || undefined })
    walkCompanies(c.controlled_companies, out)
  }
}

export function flattenCompanies(payload: unknown): FicCompany[] {
  const root = payload && typeof payload === "object" ? (payload as FicJson) : {}
  const data = root.data && typeof root.data === "object" ? (root.data as FicJson) : root
  const out: FicCompany[] = []
  walkCompanies(data.companies, out)
  return out
}

export function pickCompany(companies: FicCompany[], wantedId?: number): FicCompany | null {
  if (!companies.length) return null
  if (wantedId) return companies.find((c) => c.id === wantedId) ?? null
  if (companies.length === 1) return companies[0]!
  const aqua = companies.find((c) => /aqua/i.test(c.name) || /h2\s*sport/i.test(c.name))
  return aqua ?? companies[0] ?? null
}

export async function listCompanies(token: string): Promise<FicCompany[]> {
  const json = await ficFetch("/user/companies", token)
  return flattenCompanies(json)
}

function monthBounds(mese: string): { from: string; to: string } {
  const [ys, ms] = mese.split("-")
  const y = Number(ys)
  const m = Number(ms)
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) {
    throw Object.assign(new Error("Mese non valido"), { status: 400 })
  }
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const mm = String(m).padStart(2, "0")
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, "0")}` }
}

function inMonth(iso: string, from: string, to: string): boolean {
  const d = String(iso ?? "").slice(0, 10)
  return d >= from && d <= to
}

export function shiftIsoDays(iso: string, days: number): string {
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

const MESI_IT: Record<string, string> = {
  GENNAIO: "01",
  GENN: "01",
  FEBBRAIO: "02",
  FEBB: "02",
  MARZO: "03",
  APRILE: "04",
  MAGGIO: "05",
  GIUGNO: "06",
  LUGLIO: "07",
  AGOSTO: "08",
  SETTEMBRE: "09",
  SETT: "09",
  OTTOBRE: "10",
  NOVEMBRE: "11",
  DICEMBRE: "12",
  DIC: "12",
}

function addMonthsYm(ym: string, delta: number): string {
  const y = Number(ym.slice(0, 4))
  const m = Number(ym.slice(5, 7))
  if (!Number.isFinite(y) || !Number.isFinite(m)) return ym
  const d = new Date(Date.UTC(y, m - 1 + delta, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`
}

function meseDaTesto(text: string, dataDocumento: string): string | null {
  const t = normalizedText(text)
  if (!t) return null
  const names = Object.keys(MESI_IT).sort((a, b) => b.length - a.length)
  for (const nome of names) {
    const mm = MESI_IT[nome]
    const re = new RegExp(`\\b${nome}\\s+(20\\d{2})\\b`)
    const m = t.match(re)
    if (m?.[1] && mm) return `${m[1]}-${mm}`
  }
  const periodoNum = t.match(/\b(?:PERIODO|COMPETENZA|COMP)\s+(\d{1,2})\s+(20\d{2})\b/)
  if (periodoNum) {
    const month = Number(periodoNum[1])
    if (month >= 1 && month <= 12) return `${periodoNum[2]}-${String(month).padStart(2, "0")}`
  }
  const docYm = String(dataDocumento ?? "").slice(0, 7)
  const docYear = Number(docYm.slice(0, 4))
  const docMonth = Number(docYm.slice(5, 7))
  if (Number.isFinite(docYear) && Number.isFinite(docMonth)) {
    for (const nome of names) {
      const mm = MESI_IT[nome]
      if (!mm) continue
      const re = new RegExp(`\\b(?:PERIODO|COMPETENZA|MESE|RELATIV[OA]|CANONE|CORRISPETTIV[OI])?\\s*${nome}\\b`)
      if (!re.test(t)) continue
      const month = Number(mm)
      const year = month > docMonth ? docYear - 1 : docYear
      return `${year}-${mm}`
    }
  }
  return null
}

export function meseCompetenzaDaTesto(text: string, dataDocumento: string): string {
  const fallback = String(dataDocumento ?? "").slice(0, 7)
  return meseDaTesto(text, dataDocumento) || fallback
}

/** Fattura danza emessa nei primi 10 giorni del mese, senza periodo in testo, conta il mese precedente. */
const DANZA_INIZIO_MESE_GIORNI = 10

export function meseCompetenzaDanza(text: string, dataDocumento: string): string {
  const fromText = meseDaTesto(text, dataDocumento)
  if (fromText) return fromText
  const iso = String(dataDocumento ?? "").slice(0, 10)
  const ym = iso.slice(0, 7)
  const day = Number(iso.slice(8, 10))
  if (/^\d{4}-\d{2}$/.test(ym) && day >= 1 && day <= DANZA_INIZIO_MESE_GIORNI) return addMonthsYm(ym, -1)
  return ym
}

function ymInPeriodo(ym: string, from: string, to: string): boolean {
  const start = `${ym}-01`
  if (!/^\d{4}-\d{2}-01$/.test(start)) return false
  const [y, m] = ym.split("-").map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const end = `${ym}-${String(last).padStart(2, "0")}`
  return end >= from && start <= to
}

function docDescriptions(o: FicJson): string {
  const items = Array.isArray(o.items_list) ? o.items_list : []
  return [
    o.description,
    ...items.flatMap((item) => {
      if (!item || typeof item !== "object") return []
      const row = item as FicJson
      return [row.name, row.description]
    }),
  ]
    .map((value) => String(value ?? "").trim())
    .filter(Boolean)
    .join(" · ")
}

function normalizedText(value: string): string {
  return value
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
}

function positiveMoney(n: unknown): number {
  const v = Number(n)
  return Number.isFinite(v) ? Math.abs(v) : 0
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100
}

function nearMoney(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.05
}

/**
 * Totale documento (imponibile + IVA), non l'importo in scadenza dopo ritenuta d'acconto.
 * La ritenuta la versiamo noi allo Stato per conto del professionista: è comunque un costo.
 */
export function totaleDocumentoRicevuto(o: FicJson): number {
  const net = positiveMoney(o.amount_net)
  const vat = positiveMoney(o.amount_vat)
  const gross = positiveMoney(o.amount_gross)
  const rit =
    positiveMoney(o.amount_withholding_tax) + positiveMoney(o.amount_other_withholding_tax)
  const netVat = roundMoney(net + vat)

  if (rit > 0.009) {
    const scadenza = roundMoney(netVat - rit)
    if (netVat > 0.009 && (gross <= 0.009 || nearMoney(gross, scadenza) || nearMoney(gross, netVat) || netVat >= gross)) {
      return netVat
    }
    if (gross > 0.009) return roundMoney(gross + rit)
  }

  if (netVat > 0.009 && (gross <= 0.009 || netVat >= gross)) return netVat
  return gross || netVat
}

function mapIssuedDoc(raw: unknown): FicIssuedDoc | null {
  if (!raw || typeof raw !== "object") return null
  const o = raw as FicJson
  const id = Number(o.id)
  if (!Number.isFinite(id) || id <= 0) return null
  const gross = positiveMoney(o.amount_gross)
  const net = positiveMoney(o.amount_net)
  const amountGross = gross || net
  if (amountGross <= 0) return null
  const amountNet = net || amountGross
  const dataDocumento = String(o.date ?? "").slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dataDocumento)) return null
  const entity = o.entity && typeof o.entity === "object" ? (o.entity as FicJson) : {}
  const descrizione = docDescriptions(o)
  const type = String(o.type ?? "invoice")
  const sign = /credit.?note/i.test(type) ? -1 : 1
  const cliente = String(entity.name ?? "").trim()
  const blob = `${cliente} ${descrizione}`
  const competenzaMese = /arte danza/i.test(cliente)
    ? meseCompetenzaDanza(blob, dataDocumento)
    : meseCompetenzaDaTesto(blob, dataDocumento)
  return {
    id,
    type,
    cliente,
    numeroDocumento: String(o.invoice_number ?? o.number ?? "").trim() || `FIC-${id}`,
    dataDocumento,
    descrizione,
    totale: Math.round(amountGross * sign * 100) / 100,
    imponibile: Math.round(amountNet * sign * 100) / 100,
    competenzaMese,
  }
}

function mapDoc(raw: unknown): FicDoc | null {
  if (!raw || typeof raw !== "object") return null
  const o = raw as FicJson
  const id = Number(o.id)
  if (!Number.isFinite(id) || id <= 0) return null
  const amount = totaleDocumentoRicevuto(o)
  if (!Number.isFinite(amount) || amount <= 0) return null
  const dataDocumento = String(o.date ?? "").slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dataDocumento)) return null
  const entity = o.entity && typeof o.entity === "object" ? (o.entity as FicJson) : {}
  const fornitore = String(entity.name ?? "").trim() || "Fornitore sconosciuto"
  const numero = String(o.invoice_number ?? o.number ?? "").trim()
  const type = String(o.type ?? "expense")
  const sign = /credit.?note/i.test(type) ? -1 : 1
  const descrizione = docDescriptions(o) || `Acquisto Fatture in Cloud (${type})`
  return {
    id,
    type,
    fornitore,
    numeroDocumento: numero || `FIC-${id}`,
    dataDocumento,
    descrizione,
    totale: Math.round(amount * sign * 100) / 100,
  }
}

/** Danza: solo imponibile (IVA a debito). Affitti/convenzioni/utenze restano sul totale documento. */
export function importoFatturaAmm(doc: Pick<FicIssuedDoc, "totale" | "imponibile">, tipo: FicIssuedTipo): number {
  if (tipo === "Danza") return doc.imponibile
  return doc.totale
}

export function classificaFatturaEmessa(doc: Pick<FicIssuedDoc, "cliente" | "descrizione">): FicIssuedTipo | null {
  const cliente = normalizedText(doc.cliente)
  const descrizione = normalizedText(doc.descrizione)
  const blob = `${cliente} ${descrizione}`
  if (cliente.includes("CENTRO ARTE DANZA") || cliente.includes("ARTE DANZA")) return "Danza"
  if (cliente.includes("BIG FOOD") && /\b(ENERGIA|ENERGY|GAS|ELETTRIC|UTENZ)\b/.test(descrizione)) return "Recupero utenze"
  if (/\bCONVENZION/.test(blob)) return "Convenzione"
  if (/AFFITT|LOCAZION|NOLEGGIO SPAZ|NOLEGGIO SALA|CANONE LOCAT/.test(blob)) return "Affitto spazi"
  return null
}

async function listType(token: string, companyId: number, type: string, from: string, to: string): Promise<FicDoc[]> {
  const docs: FicDoc[] = []
  const q = `date >= '${from}' AND date <= '${to}'`
  let page = 1
  let lastPage = 1
  let useQ = true
  while (page <= lastPage && page <= 40) {
    const qs = new URLSearchParams({
      type,
      page: String(page),
      per_page: "50",
      fieldset: "detailed",
    })
    if (useQ) qs.set("q", q)
    try {
      const json = await ficFetch(`/c/${companyId}/received_documents?${qs}`, token)
      const rows = Array.isArray(json.data) ? json.data : []
      for (const row of rows) {
        const doc = mapDoc(row)
        if (doc && inMonth(doc.dataDocumento, from, to)) docs.push(doc)
      }
      lastPage = Number(json.last_page) || 1
      page += 1
      } catch (e) {
        const st = (e as { status?: number }).status
        if (useQ && page === 1 && (st === 400 || st === 422)) {
          useQ = false
          lastPage = 1
          continue
        }
        if (page === 1 && (st === 400 || st === 404 || st === 422)) return docs
        throw e
      }
  }
  return docs
}

export async function listAcquistiMese(cfg: FicConfig, mese: string): Promise<FicDoc[]> {
  if (!cfg.companyId) throw Object.assign(new Error("Azienda Fatture in Cloud non selezionata"), { status: 400 })
  const { from, to } = monthBounds(mese)
  // Collaboratrici sportive (Bracali, Mangiavacchi): fattura nei primi giorni del mese dopo.
  const toExt = shiftIsoDays(to, 10)
  const seen = new Set<number>()
  const out: FicDoc[] = []
  for (const type of TYPES) {
    const rows = await listType(cfg.accessToken, cfg.companyId, type, from, toExt)
    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      out.push(row)
    }
  }
  out.sort((a, b) => b.dataDocumento.localeCompare(a.dataDocumento) || a.fornitore.localeCompare(b.fornitore, "it"))
  return out
}

export async function listFattureEmessePeriodo(
  cfg: FicConfig,
  from: string,
  to: string
): Promise<FicIssuedDoc[]> {
  if (!cfg.companyId) throw Object.assign(new Error("Azienda Fatture in Cloud non selezionata"), { status: 400 })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    throw Object.assign(new Error("Intervallo date non valido"), { status: 400 })
  }
  const docs: FicIssuedDoc[] = []
  const q = `date >= '${from}' AND date <= '${to}'`
  const maxPages = 200
  for (const type of ["invoice", "credit_note"]) {
    let page = 1
    let lastPage = 1
    let useQ = true
    while (page <= lastPage && page <= maxPages) {
      const qs = new URLSearchParams({
        type,
        page: String(page),
        per_page: "50",
        fieldset: "detailed",
      })
      if (useQ) qs.set("q", q)
      try {
        const json = await ficFetch(`/c/${cfg.companyId}/issued_documents?${qs}`, cfg.accessToken)
        const rows = Array.isArray(json.data) ? json.data : []
        for (const row of rows) {
          const doc = mapIssuedDoc(row)
          if (doc && inMonth(doc.dataDocumento, from, to)) docs.push(doc)
        }
        lastPage = Number(json.last_page) || 1
        page += 1
      } catch (e) {
        const status = (e as { status?: number }).status
        if (useQ && page === 1 && (status === 400 || status === 422)) {
          useQ = false
          continue
        }
        throw e
      }
    }
    if (page <= lastPage) {
      throw Object.assign(new Error("Troppe fatture emesse nel periodo: restringi l’intervallo di date."), { status: 422 })
    }
  }
  const seen = new Set<string>()
  return docs
    .filter((doc) => {
      const key = `${doc.type}:${doc.id}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => b.dataDocumento.localeCompare(a.dataDocumento) || a.cliente.localeCompare(b.cliente, "it"))
}

export function riepilogoFattureAmm(
  docs: FicIssuedDoc[],
  periodo?: { from: string; to: string }
): FicAmmIssuedTotals {
  let ricaviDanza = 0
  let nFattureDanza = 0
  let ricaviAffitti = 0
  let nFattureAffitti = 0
  let ricaviConvenzioni = 0
  let nFattureConvenzioni = 0
  let recuperiUtenze = 0
  const recuperiUtenzePerMese: Record<string, number> = {}
  for (const doc of docs) {
    const tipo = classificaFatturaEmessa(doc)
    if (!tipo) continue
    const competenza =
      tipo === "Danza"
        ? meseCompetenzaDanza(`${doc.cliente} ${doc.descrizione}`, doc.dataDocumento)
        : doc.competenzaMese || meseCompetenzaDaTesto(`${doc.cliente} ${doc.descrizione}`, doc.dataDocumento)
    if (tipo === "Recupero utenze" || tipo === "Danza") {
      if (periodo && !ymInPeriodo(competenza, periodo.from, periodo.to)) continue
    } else if (periodo && (doc.dataDocumento < periodo.from || doc.dataDocumento > periodo.to)) {
      continue
    }
    const importo = importoFatturaAmm(doc, tipo)
    if (tipo === "Recupero utenze") {
      recuperiUtenze += importo
      recuperiUtenzePerMese[competenza] = (recuperiUtenzePerMese[competenza] ?? 0) + importo
      continue
    }
    if (tipo === "Danza") {
      ricaviDanza += importo
      nFattureDanza += 1
    } else if (tipo === "Affitto spazi") {
      ricaviAffitti += importo
      nFattureAffitti += 1
    } else if (tipo === "Convenzione") {
      ricaviConvenzioni += importo
      nFattureConvenzioni += 1
    }
  }
  const round2 = (n: number) => Math.round(n * 100) / 100
  return {
    ricaviDanza: round2(ricaviDanza),
    nFattureDanza,
    ricaviAffitti: round2(ricaviAffitti),
    nFattureAffitti,
    ricaviConvenzioni: round2(ricaviConvenzioni),
    nFattureConvenzioni,
    recuperiUtenze: round2(recuperiUtenze),
    recuperiUtenzePerMese: Object.fromEntries(
      Object.entries(recuperiUtenzePerMese).map(([mese, importo]) => [mese, round2(importo)])
    ),
  }
}

export function publicStatus() {
  const { cfg, fromEnv } = resolvedConfig()
  if (!cfg?.accessToken) {
    return { connected: false, fromEnv, companyId: null, companyName: "", tokenMasked: "", defaultRepartoId: FIC_DEFAULT_REPARTO, lastSyncAt: null as string | null }
  }
  return {
    connected: Boolean(cfg.companyId),
    fromEnv,
    companyId: cfg.companyId || null,
    companyName: cfg.companyName,
    tokenMasked: maskToken(cfg.accessToken),
    defaultRepartoId: cfg.defaultRepartoId || FIC_DEFAULT_REPARTO,
    lastSyncAt: cfg.lastSyncAt ?? null,
  }
}
