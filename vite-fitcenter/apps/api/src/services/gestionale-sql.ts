/**
 * Lettura dal gestionale (Microsoft SQL Server): solo anagrafici clienti e abbonamenti.
 * Configurare SQL_CONNECTION_STRING nel .env.
 *
 * Modello dati (allineato a export Excel: ID Venditore 336/348 = consulente).
 * - Utenti: IDUtente = chiave (336 Carmen, 348 Serena, ecc.). Cerchiamo le 3 consulenti per Nome+Cognome.
 * - MovimentiVenduto: colonna IDUtente = venditore → filtro WHERE IDUtente = IDUtente consulente.
 * - AbbonamentiIscrizione: colonna IDVenditore = stesso numero (336, 348) → filtro WHERE IDVenditore = IDUtente consulente.
 *
 * Supporta:
 * - Autenticazione Windows (Integrated Security=true): richiede il driver opzionale msnodesqlv8.
 *   L'app deve essere eseguita con un account Windows che abbia accesso in sola lettura al DB.
 * - Autenticazione SQL (User Id=...; Password=...): connessione standard.
 *
 * Dal gestionale si importano SOLO:
 * - Clienti (anagrafiche: nome, cognome, email, telefono, ecc.)
 * - Abbonamenti (tipologia, prezzo, scadenza, collegamento cliente)
 *
 * NON si importano: Lead (arrivano da sito/FB/Google), Budget (assegnato da admin),
 * Piani/Catalogo (non usati dal gestionale).
 */

import sql from "mssql"
import { sqlWhereIncentivoLinea, type IncentivoLineaKind } from "../lib/incentivi-linee.js"

export type { IncentivoLineaKind }

let pool: sql.ConnectionPool | null = null
let poolWrite: sql.ConnectionPool | null = null
let lastConnectionError: string | null = null
let lastPrenotazioniQueryError: string | null = null
let lastPrenotazioniWaitlistError: string | null = null
let lastPrenotazioniWaitlistView: string | null = null
let lastPrenotazioniWaitlistDateCol: string | null = null
let lastPrenotazioniWaitlistOrderCol: string | null = null
let lastPrenotazioniWaitlistBookedCol: string | null = null
let lastLezioniVuoteError: string | null = null
let lastLezioniVuoteCount = 0

function isSafeSqlIdentifierLoose(s: string): boolean {
  // Permettiamo solo caratteri innocui per identificatori (schema.tabella, [dbo].[View], ecc.).
  // Niente apici, punti e virgola, commenti, spazi.
  return /^[A-Za-z0-9_\.\[\]]+$/.test(s)
}

function qualifySqlObject(name: string): { query: string; objectId: string } {
  const raw = (name ?? "").trim()
  const cleaned = raw.replace(/[\[\]]/g, "")
  // Se è già qualificato (schema.obj) lo lasciamo.
  if (cleaned.includes(".")) {
    const q = raw.includes("[") ? raw : raw.split(".").map((p) => `[${p}]`).join(".")
    return { query: q, objectId: cleaned }
  }
  // Default: dbo.<obj>
  const safe = cleaned
  return { query: `[dbo].[${safe}]`, objectId: `dbo.${safe}` }
}

function getConnectionString(): string | undefined {
  return process.env.SQL_CONNECTION_STRING
}

function getConnectionStringWrite(): string | undefined {
  return process.env.SQL_CONNECTION_STRING_WRITE
}

/** Estrae coppie chiave=valore dalla connection string (case-insensitive per chiavi). */
function parseConnectionString(cs: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const part of cs.split(";")) {
    const eq = part.indexOf("=")
    if (eq === -1) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const value = part.slice(eq + 1).trim()
    map.set(key, value)
  }
  return map
}

function isWindowsAuth(cs: string): boolean {
  const p = parseConnectionString(cs)
  const integrated = p.get("integrated security") ?? p.get("trusted_connection")
  return integrated === "true" || integrated === "yes" || integrated === "sspi"
}

function envBool(v: string | undefined, fallback: boolean): boolean {
  if (v == null || v.trim() === "") return fallback
  const s = v.trim().toLowerCase()
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true
  if (s === "false" || s === "0" || s === "no" || s === "off") return false
  return fallback
}

function parseHostPort(raw: string): { server: string; port?: number } {
  let s = raw.trim()
  if (s.toLowerCase().startsWith("tcp:")) s = s.slice(4)
  const comma = s.lastIndexOf(",")
  if (comma > 0 && /^\d+$/.test(s.slice(comma + 1))) {
    return { server: s.slice(0, comma), port: Number(s.slice(comma + 1)) }
  }
  return { server: s }
}

/** Tedious 19+ vuole encrypt/trustServerCertificate boolean, non "true" dalla connection string. */
function tediousConfigFromConnectionString(cs: string): sql.config {
  const withTimeouts = ensureSqlTimeouts(cs)
  const p = parseConnectionString(withTimeouts)
  const host = p.get("server") ?? p.get("data source") ?? p.get("address") ?? ""
  const { server, port } = parseHostPort(host)
  const encrypt = envBool(p.get("encrypt"), true)
  const connectRaw = Number(p.get("connect timeout") ?? 15)
  const requestRaw = Number(p.get("request timeout") ?? 120000)
  const connectTimeout = Number.isFinite(connectRaw) ? (connectRaw < 1000 ? connectRaw * 1000 : connectRaw) : 15000
  const requestTimeout = Number.isFinite(requestRaw) ? requestRaw : 120000
  return {
    server: server || "localhost",
    port: port ?? 1433,
    database: p.get("database") ?? p.get("initial catalog") ?? "",
    user: p.get("user id") ?? p.get("uid") ?? p.get("user") ?? undefined,
    password: p.get("password") ?? p.get("pwd") ?? undefined,
    connectionTimeout: connectTimeout,
    requestTimeout,
    options: {
      encrypt,
      trustServerCertificate: envBool(p.get("trustservercertificate"), encrypt),
      enableArithAbort: true,
    },
  }
}

function ensureSqlTimeouts(cs: string): string {
  // Applica timeouts "nativi" al driver mssql.
  // Se non funzionano, la Promise JS (Promise.race) non basta perché alcune fasi possono bloccare l'event loop.
  const p = parseConnectionString(cs)
  const connectKey = "connect timeout"
  const requestKey = "request timeout"

  // Default: 15s per connettere, 45s per la singola request SQL.
  const connectTimeout = p.get(connectKey)
  const requestTimeout = p.get(requestKey)

  let out = cs
  if (connectTimeout == null) out += ";Connect Timeout=15"
  // Per tedious, Request Timeout in connection string viene interpretato in millisecondi.
  // Default 120s: query cross/dettaglio possono superare 45s su mesi pieni.
  if (requestTimeout == null) out += ";Request Timeout=120000"
  return out
}

/** Timeout singola request SQL (ms). Default pool = 45s; query cross usano valore più alto. */
export function getVenditeCrossRequestTimeoutMs(): number {
  const n = Number(process.env.VENDITE_CROSS_SQL_TIMEOUT_MS ?? 120_000)
  return Number.isFinite(n) && n >= 60_000 ? n : 120_000
}

/** node-mssql supporta `request.timeout` (ms); @types/mssql non lo dichiara. */
type MssqlRequestWithTimeout = sql.Request & { timeout?: number }

function poolRequestWithTimeout(p: sql.ConnectionPool, timeoutMs?: number): sql.Request {
  const req = p.request() as MssqlRequestWithTimeout
  if (timeoutMs != null && timeoutMs > 0) req.timeout = timeoutMs
  return req
}

export function getSqlConnectionInfo(): { server: string | null; database: string | null } {
  const cs = getConnectionString()
  if (!cs) return { server: null, database: null }
  const p = parseConnectionString(cs)
  const server = (p.get("server") ?? p.get("data source") ?? p.get("address") ?? p.get("addr") ?? p.get("network address") ?? "").trim()
  const database = (p.get("database") ?? p.get("initial catalog") ?? "").trim()
  return { server: server || null, database: database || null }
}

export async function getPool(): Promise<sql.ConnectionPool | null> {
  const cs = getConnectionString()
  if (!cs) return null
  if (pool) return pool
  try {
    if (isWindowsAuth(cs)) {
      const params = parseConnectionString(cs)
      const server = params.get("server") ?? params.get("data source") ?? "."
      const database = params.get("database") ?? params.get("initial catalog") ?? ""
      const trustCert = params.get("trustservercertificate")?.toLowerCase() === "true"
      try {
        const sqlWin = await import("mssql/msnodesqlv8")
        // Il modulo msnodesqlv8 non espone ConnectionPool in typing; fallback a connect().
        // Nota: per SQL auth (caso più comune) usiamo ConnectionPool esplicito sotto.
        pool = await (sqlWin.default as any).connect({
          server,
          database,
          options: {
            trustedConnection: true,
            trustServerCertificate: trustCert,
            enableArithAbort: true,
          },
        })
      } catch (e) {
        const msg = (e as NodeJS.ErrnoException)?.message ?? String(e)
        if (msg.includes("Cannot find module") || msg.includes("msnodesqlv8")) {
          throw new Error(
            "Per usare l'autenticazione Windows (Integrated Security) installa il driver opzionale: pnpm add msnodesqlv8 (solo su Windows). " +
              "Oppure usa autenticazione SQL con User Id e Password nella connection string."
          )
        }
        throw e
      }
    } else {
      // Evita pool globale condiviso: usa ConnectionPool esplicito.
      const p = new sql.ConnectionPool(tediousConfigFromConnectionString(cs))
      pool = await p.connect()
    }
    return pool
  } catch (e) {
    lastConnectionError = (e as Error)?.message ?? String(e)
    if (isWindowsAuth(cs)) throw e
    return null
  }
}

export async function getPoolWrite(): Promise<sql.ConnectionPool | null> {
  const cs = getConnectionStringWrite()
  if (!cs) return null
  if (poolWrite) return poolWrite
  try {
    if (isWindowsAuth(cs)) {
      const params = parseConnectionString(cs)
      const server = params.get("server") ?? params.get("data source") ?? "."
      const database = params.get("database") ?? params.get("initial catalog") ?? ""
      const trustCert = params.get("trustservercertificate")?.toLowerCase() === "true"
      const sqlWin = await import("mssql/msnodesqlv8")
      poolWrite = await (sqlWin.default as any).connect({
        server,
        database,
        options: {
          trustedConnection: true,
          trustServerCertificate: trustCert,
          enableArithAbort: true,
        },
      })
    } else {
      const p = new sql.ConnectionPool(tediousConfigFromConnectionString(cs))
      poolWrite = await p.connect()
    }
    return poolWrite
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    // eslint-disable-next-line no-console
    console.warn("[gestionale-sql] connessione write fallita:", msg)
    return null
  }
}

/** Ultimo errore di connessione (per debug in /api/data/sql-status). */
export function getLastConnectionError(): string | null {
  return lastConnectionError
}

export function getLastPrenotazioniQueryError(): string | null {
  return lastPrenotazioniQueryError
}

export function getLastPrenotazioniWaitlistError(): string | null {
  return lastPrenotazioniWaitlistError
}

export function getLastPrenotazioniWaitlistDebug(): {
  view: string | null
  dateCol: string | null
  orderCol: string | null
  bookedCol: string | null
} {
  return {
    view: lastPrenotazioniWaitlistView,
    dateCol: lastPrenotazioniWaitlistDateCol,
    orderCol: lastPrenotazioniWaitlistOrderCol,
    bookedCol: lastPrenotazioniWaitlistBookedCol,
  }
}

export function getLastLezioniVuoteDebug(): { error: string | null; count: number } {
  return { error: lastLezioniVuoteError, count: lastLezioniVuoteCount }
}

const defaultTables = {
  clienti: process.env.GESTIONALE_TABLE_CLIENTI ?? "Utenti",
  movimentiVenduto: process.env.GESTIONALE_TABLE_MOVIMENTI_VENDUTO ?? "MovimentiVenduto",
}

function getPrenotazioniViewName(): string {
  // Default: vista corsi con righe prenotazioni (nome, prenotato il, note, orari).
  const raw = (process.env.GESTIONALE_VIEW_PRENOTAZIONI_UTENTI ?? "RVW_PrenotazioniUtentiAbbonamento").trim()
  if (!raw) return "RVW_PrenotazioniUtentiAbbonamento"
  // Evita injection via env.
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_PrenotazioniUtentiAbbonamento"
  return raw
}

function getPrenotazioniWaitlistViewName(): string {
  const raw = (process.env.GESTIONALE_VIEW_PRENOTAZIONI_LISTA_ATTESA ?? "RVW_PrenotazioniListaAttesaUtenti").trim()
  if (!raw) return "RVW_PrenotazioniListaAttesaUtenti"
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_PrenotazioniListaAttesaUtenti"
  return raw
}

function getCassaMovimentiViewName(): string {
  const raw = (process.env.GESTIONALE_VIEW_CASSA_MOVIMENTI_UTENTI ?? "RVW_CassaMovimentiUtenti").trim()
  if (!raw) return "RVW_CassaMovimentiUtenti"
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_CassaMovimentiUtenti"
  return raw
}

function getRicevuteUtentiViewName(): string {
  const raw = (process.env.GESTIONALE_VIEW_RICEVUTE_UTENTI ?? "RVW_RicevuteUtenti").trim()
  if (!raw) return "RVW_RicevuteUtenti"
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_RicevuteUtenti"
  return raw
}

/** Vista log applicativo (es. RVW_LogUtenti): DataOperazione, AppLogDescrizione, IDUtente, Cognome, Nome. */
function getLogUtentiViewName(): string {
  const raw = (process.env.GESTIONALE_VIEW_LOG_UTENTI ?? "RVW_LogUtenti").trim()
  if (!raw) return "RVW_LogUtenti"
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_LogUtenti"
  return raw
}

/** Vista accessi utenti (es. RVW_AccessiUtenti): Nome utente, data/ora entrata+uscita. */
function getAccessiUtentiViewName(): string {
  const raw = (process.env.GESTIONALE_VIEW_ACCESSI_UTENTI ?? "RVW_AccessiUtenti").trim()
  if (!raw) return "RVW_AccessiUtenti"
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_AccessiUtenti"
  return raw
}

async function resolvePrenotazioniViewName(): Promise<string> {
  const preferred = getPrenotazioniViewName()
  const candidates = [
    preferred,
    "RVW_PrenotazioniUtentiAbbonamento",
    "RVW_PrenotazioniUtenti",
    "RVW_PrenotazioniUtent",
    "SRVW_PrenotazioniUtenti",
  ]
    .map((s) => s.trim())
    .filter((s) => s && isSafeSqlIdentifierLoose(s))

  const p = await getPool()
  if (!p) return preferred

  for (const name of candidates) {
    try {
      // OBJECT_ID funziona con schema qualora passato (dbo.View) o [dbo].[View].
      const q = qualifySqlObject(name)
      const r = await p.request().input("obj", sql.NVarChar, q.objectId).query("SELECT OBJECT_ID(@obj) AS oid")
      const oid = r.recordset?.[0]?.oid
      if (oid != null) return name
    } catch {
      // ignore e prova prossimo
    }
  }
  return preferred
}

async function resolvePrenotazioniWaitlistViewName(): Promise<string> {
  const preferred = getPrenotazioniWaitlistViewName()
  const candidates = [preferred, "RVW_PrenotazioniListaAttesaUtenti", "RVW_PrenotazioniListaAttesaUtent"]
    .map((s) => s.trim())
    .filter((s) => s && isSafeSqlIdentifierLoose(s))

  const p = await getPool()
  if (!p) return preferred
  const pool = p

  async function resolveAnySchemaIfNeeded(name: string): Promise<string> {
    const cleaned = name.replace(/[\[\]]/g, "").trim()
    if (!cleaned || cleaned.includes(".")) return name
    try {
      const r = await pool
        .request()
        .input("n", sql.NVarChar, cleaned)
        .query(
          `SELECT TOP (1)
             QUOTENAME(s.name) + '.' + QUOTENAME(o.name) AS fullName
           FROM sys.objects o
           JOIN sys.schemas s ON s.schema_id = o.schema_id
           WHERE o.type = 'V' AND o.name = @n
           ORDER BY s.name ASC;`
        )
      const fullName = String(r.recordset?.[0]?.fullName ?? "").trim()
      return fullName || name
    } catch {
      return name
    }
  }

  for (const name of candidates) {
    try {
      const resolved = await resolveAnySchemaIfNeeded(name)
      const q = qualifySqlObject(resolved)
      const r = await p.request().input("obj", sql.NVarChar, q.objectId).query("SELECT OBJECT_ID(@obj) AS oid")
      const oid = r.recordset?.[0]?.oid
      if (oid != null) return resolved
    } catch {
      // ignore e prova prossimo
    }
  }
  return preferred
}

async function resolveCassaMovimentiViewName(): Promise<string> {
  const preferred = getCassaMovimentiViewName()
  const candidates = [preferred, "RVW_CassaMovimentiUtenti", "RVW_CassaMovimentiUtent"]
    .map((s) => s.trim())
    .filter((s) => s && isSafeSqlIdentifierLoose(s))

  const p = await getPool()
  if (!p) return preferred
  const pool = p

  async function resolveAnySchemaIfNeeded(name: string): Promise<string> {
    const cleaned = name.replace(/[\[\]]/g, "").trim()
    if (!cleaned || cleaned.includes(".")) return name
    try {
      const r = await pool
        .request()
        .input("n", sql.NVarChar, cleaned)
        .query(
          `SELECT TOP (1)
             QUOTENAME(s.name) + '.' + QUOTENAME(o.name) AS fullName
           FROM sys.objects o
           JOIN sys.schemas s ON s.schema_id = o.schema_id
           WHERE o.type = 'V' AND o.name = @n
           ORDER BY s.name ASC;`
        )
      const fullName = String(r.recordset?.[0]?.fullName ?? "").trim()
      return fullName || name
    } catch {
      return name
    }
  }

  for (const name of candidates) {
    try {
      const resolved = await resolveAnySchemaIfNeeded(name)
      const q = qualifySqlObject(resolved)
      const r = await p.request().input("obj", sql.NVarChar, q.objectId).query("SELECT OBJECT_ID(@obj) AS oid")
      const oid = r.recordset?.[0]?.oid
      if (oid != null) return resolved
    } catch {
      // ignore e prova prossimo
    }
  }
  return preferred
}

export async function getPrenotazioniViewNameResolved(): Promise<string> {
  return resolvePrenotazioniViewName()
}

export async function getCassaMovimentiViewNameResolved(): Promise<string> {
  return resolveCassaMovimentiViewName()
}

async function resolveRicevuteUtentiViewName(): Promise<string> {
  const preferred = getRicevuteUtentiViewName()
  const candidates = [preferred, "RVW_RicevuteUtenti", "RVW_RicevuteUtent"]
    .map((s) => s.trim())
    .filter((s) => s && isSafeSqlIdentifierLoose(s))

  const p = await getPool()
  if (!p) return preferred
  const pool = p

  async function resolveAnySchemaIfNeeded(name: string): Promise<string> {
    const cleaned = name.replace(/[\[\]]/g, "").trim()
    if (!cleaned || cleaned.includes(".")) return name
    try {
      const r = await pool
        .request()
        .input("n", sql.NVarChar, cleaned)
        .query(
          `SELECT TOP (1)
             QUOTENAME(s.name) + '.' + QUOTENAME(o.name) AS fullName
           FROM sys.objects o
           JOIN sys.schemas s ON s.schema_id = o.schema_id
           WHERE o.type = 'V' AND o.name = @n
           ORDER BY s.name ASC;`
        )
      const fullName = String(r.recordset?.[0]?.fullName ?? "").trim()
      return fullName || name
    } catch {
      return name
    }
  }

  for (const name of candidates) {
    try {
      const resolved = await resolveAnySchemaIfNeeded(name)
      const q = qualifySqlObject(resolved)
      const r = await p.request().input("obj", sql.NVarChar, q.objectId).query("SELECT OBJECT_ID(@obj) AS oid")
      const oid = r.recordset?.[0]?.oid
      if (oid != null) return resolved
    } catch {
      // ignore
    }
  }
  return preferred
}

export async function getRicevuteUtentiViewNameResolved(): Promise<string> {
  return resolveRicevuteUtentiViewName()
}

export async function debugPrenotazioniViewInfo(): Promise<{ view: string; dateCol: string | null; cols: string[] }> {
  const view = await resolvePrenotazioniViewName()
  const cols = await prenGetCols(view)
  const dateCol = await pickBestDateColForView(view, [
    "DataInizioPrenotazioneIscrizione",
    "InizioPrenotazioneIscrizione",
    "PrenotazioniListaAttesaDataInizio",
    "DataFinePrenotazioneIscrizione",
    "DataOraInizio",
    "DataInizio",
    "DataLezione",
    "DataCorso",
    "DataAppuntamento",
    "DataOra",
    "Data",
  ])
  return { view, dateCol, cols }
}

export async function getSqlIdentity(): Promise<{ server: string | null; database: string | null }> {
  const p = await getPool()
  if (!p) return { server: null, database: null }
  try {
    // Best-effort: alcune configurazioni/permessi possono fallire su @@SERVERNAME.
    const r = await p.request().query(
      "SELECT CAST(COALESCE(CAST(SERVERPROPERTY('ServerName') AS NVARCHAR(256)), @@SERVERNAME) AS NVARCHAR(256)) AS server, CAST(DB_NAME() AS NVARCHAR(256)) AS database;"
    )
    const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
    const server = row?.server != null ? String(row.server) : null
    const database = row?.database != null ? String(row.database) : null
    return { server, database }
  } catch {
    return { server: null, database: null }
  }
}

export async function debugPrenotazioniCountForDay(args: {
  view: string
  dateCol: string
  giornoIso: string // YYYY-MM-DD
}): Promise<number | null> {
  const p = await getPool()
  if (!p) return null
  try {
    const vq = qualifySqlObject(args.view).query
    const dc = bracketCol(args.dateCol)
    const req = p.request().input("giorno", sql.VarChar(10), args.giornoIso)
    // CAST diretto: se fallisce (tipo colonna non castabile) ritorniamo null.
    const r = await req.query(
      `SELECT COUNT(1) AS c FROM ${vq} WHERE CAST(${dc} AS DATE) = CAST(@giorno AS DATE);`
    )
    const c = Number(r.recordset?.[0]?.c ?? 0)
    return Number.isFinite(c) ? c : 0
  } catch {
    return null
  }
}

export async function debugPrenotazioniCountForDayExpr(args: {
  view: string
  dateCol: string
  giornoIso: string // YYYY-MM-DD
}): Promise<number | null> {
  const p = await getPool()
  if (!p) return null
  try {
    const vq = qualifySqlObject(args.view).query
    const req = p.request().input("giorno", sql.VarChar(10), args.giornoIso)
    const r = await req.query(
      `SELECT COUNT(1) AS c FROM ${vq} WHERE (${sqlDateEqualsFastExpr(args.dateCol, "@giorno")} OR ${sqlDateEqualsExpr(args.dateCol, "@giorno")});`
    )
    const c = Number(r.recordset?.[0]?.c ?? 0)
    return Number.isFinite(c) ? c : 0
  } catch {
    return null
  }
}

/** Nome vista abbonamenti (default come stampe gestionale: RVW_AbbonamentiUtenti). */
export function getAbbonamentiTableName(): string {
  return process.env.GESTIONALE_TABLE_ABBONAMENTI?.trim() || "RVW_AbbonamentiUtenti"
}

/** View venditore da anagrafica (es. RVW_AbbonamentiUtentiCapofamiglia): IDVenditoreAbbonamento, NomeVenditoreAbbonamento, colonna join IDIscrizione. */
function getViewVenditoreAbbonamento(): { view: string; colId: string; colNome: string; colJoin: string } | null {
  const view = process.env.GESTIONALE_VIEW_VENDITORE_ABBONAMENTO?.trim()
  if (!view) return null
  return {
    view,
    colId: process.env.GESTIONALE_VIEW_COL_ID_VENDITORE?.trim() ?? "IDVenditoreAbbonamento",
    colNome: process.env.GESTIONALE_VIEW_COL_NOME_VENDITORE?.trim() ?? "NomeVenditoreAbbonamento",
    colJoin: process.env.GESTIONALE_VIEW_COL_JOIN?.trim() ?? "IDIscrizione",
  }
}

/**
 * Vista vendite / stampe gestionale (Temp_Stampe → SUM Totale per IDVenditoreAbbonamento).
 * Default: RVW_AbbonamentiUtenti. Override opzionale con GESTIONALE_VIEW_VENDITORE_ABBONAMENTO (es. Capofamiglia).
 */
function getViewVenditeGestionale(): { view: string; colId: string; colNome: string; colJoin: string } {
  const fromEnv = getViewVenditoreAbbonamento()
  if (fromEnv) return fromEnv
  const view =
    process.env.GESTIONALE_VIEW_ABBONAMENTI_VENDITE?.trim() ||
    process.env.GESTIONALE_TABLE_ABBONAMENTI?.trim() ||
    "RVW_AbbonamentiUtenti"
  return {
    view,
    colId: process.env.GESTIONALE_VIEW_COL_ID_VENDITORE?.trim() ?? "IDVenditoreAbbonamento",
    colNome: process.env.GESTIONALE_VIEW_COL_NOME_VENDITORE?.trim() ?? "NomeVenditoreAbbonamento",
    colJoin: process.env.GESTIONALE_VIEW_COL_JOIN?.trim() ?? "IDIscrizione",
  }
}

/** Coppie (Nome, Cognome) delle 3 consulenti per risalire a IDUtente dalla tabella Utenti. */
const CONSULENTI_NOME_COGNOME: { nome: string; cognome: string; label: string }[] = [
  { nome: "Carmen", cognome: "Severino", label: "Carmen Severino" },
  { nome: "Ombretta", cognome: "Zenoni", label: "Ombretta Zenoni" },
  { nome: "Serena", cognome: "Del Prete", label: "Serena Del Prete" },
]

let cacheConsultantIdMap: Map<string, string> | null = null

/**
 * Risolve il nome consulente in id (IDUtente da Utenti). Stesso id usato per venduto e abbonamenti.
 */
export async function getConsultantIdUtente(consulenteNome: string): Promise<string | null> {
  const map = await getConsultantIdUtenteMap()
  const trimmed = consulenteNome.trim()
  const fromMap = map.get(trimmed) ?? map.get(trimmed.toLowerCase()) ?? null
  if (fromMap) return fromMap
  return getVenditoreIdByNome(trimmed)
}

const ADULTI_VENDITORI_NORM = new Set([
  "carmen",
  "serena",
  "ombretta",
  "carmen severino",
  "serena del prete",
  "ombretta zenoni",
])

type VenditoreNomeId = { nome: string; id: string }
let cacheVenditoriList: VenditoreNomeId[] | null = null

/** Qualsiasi venditore in vista (Irene, Elisa, Victoria, Alba, …), non solo Carmen/Serena/Ombretta. */
export async function getVenditoreIdByNome(consulenteNome: string): Promise<string | null> {
  const wanted = norm(consulenteNome)
  if (!wanted) return null
  const list = await getAllVenditoriList()
  const idsFor = (pred: (n: string) => boolean) =>
    [...new Set(list.filter((v) => pred(norm(v.nome))).map((v) => v.id).filter(Boolean))]
  const exact = idsFor((n) => n === wanted)
  if (exact.length) return exact.join(",")
  const first = wanted.split(" ")[0] ?? ""
  if (first.length < 3) return null
  const fuzzy = idsFor((n) => n === first || n.startsWith(`${first} `))
  return fuzzy.length ? fuzzy.join(",") : null
}

/** Nomi venditori pagina bambini: tutti tranne Carmen, Serena, Ombretta. */
export async function getConsulentiNomiBambini(): Promise<string[]> {
  const list = await getAllVenditoriList()
  const names: string[] = []
  const seen = new Set<string>()
  for (const v of list) {
    const n = norm(v.nome)
    const first = n.split(" ")[0] ?? ""
    if (ADULTI_VENDITORI_NORM.has(n) || ADULTI_VENDITORI_NORM.has(first)) continue
    if (!n || seen.has(n)) continue
    seen.add(n)
    names.push(v.nome.trim())
  }
  names.sort((a, b) => a.localeCompare(b, "it"))
  return names
}

async function getIdVenditoriAdulti(): Promise<number[]> {
  const map = await getConsultantIdUtenteMap()
  const merged = mergeConsultantIdStrings([
    map.get("Carmen Severino") ?? map.get("carmen severino"),
    map.get("Serena Del Prete") ?? map.get("serena del prete"),
    map.get("Ombretta Zenoni") ?? map.get("ombretta zenoni"),
    process.env.CONSULENTE_ID_CARMEN ?? "336,278",
    process.env.CONSULENTE_ID_SERENA ?? "348",
    process.env.CONSULENTE_ID_OMBRETTA ?? "312,352,73",
  ])
  return merged ? parseConsultantIds(merged) : []
}

async function getAllVenditoriList(): Promise<VenditoreNomeId[]> {
  if (cacheVenditoriList) return cacheVenditoriList
  const result: VenditoreNomeId[] = []
  const p = await getPool()
  if (!p) {
    cacheVenditoriList = result
    return result
  }
  const viewCfg = getViewVenditeGestionale()
  try {
    const r = await p.request().query(
      `SELECT DISTINCT [${viewCfg.colId}] AS IdVend, [${viewCfg.colNome}] AS NomeVend
       FROM [${viewCfg.view}]
       WHERE [${viewCfg.colId}] IS NOT NULL AND [${viewCfg.colNome}] IS NOT NULL`
    )
    for (const row of (r.recordset ?? []) as Record<string, unknown>[]) {
      const id = String(row.IdVend ?? "").trim()
      const nome = String(row.NomeVend ?? "").trim()
      if (!id || !nome) continue
      result.push({ nome, id })
    }
  } catch {
    /* view assente o colonne diverse */
  }
  cacheVenditoriList = result
  return result
}

/** Normalizza per match: lowercase, trim, spazi multipli → uno. */
function norm(s: string): string {
  return (s || "").trim().toLowerCase().replace(/\s+/g, " ")
}

/** Verifica se nomeOperatore (dal DB) corrisponde alla consulente (nome/cognome). */
function matchOperatore(nomeOperatore: string, consulente: { nome: string; cognome: string; label: string }): boolean {
  const op = norm(nomeOperatore)
  if (!op) return false
  const n = norm(consulente.nome)
  const c = norm(consulente.cognome)
  const label = norm(consulente.label)
  if (op === label) return true
  if (op.includes(n) && op.includes(c)) return true
  if (op.includes(n) && c.length >= 3 && op.includes(c.slice(0, Math.min(8, c.length)))) return true
  if (label.length >= 4 && op.includes(label.slice(0, 6))) return true
  if (op.length >= 4 && label.includes(op.slice(0, 6))) return true
  return false
}

/**
 * Mappa nome consulente → ID venditore.
 * Se configurata, usa la view RVW_AbbonamentiUtentiCapofamiglia (venditore assegnato in anagrafica clienti).
 * Altrimenti usa AbbonamentiIscrizione (IDVenditore, NomeOperatore).
 */
export async function getConsultantIdUtenteMap(): Promise<Map<string, string>> {
  if (cacheConsultantIdMap) return cacheConsultantIdMap
  const p = await getPool()
  const result = new Map<string, string>()
  if (!p) return applyConsultantFallback(result)

  const viewCfg = getViewVenditoreAbbonamento()
  if (viewCfg) {
    try {
      const r = await p.request().query(
        `SELECT DISTINCT [${viewCfg.colId}], [${viewCfg.colNome}] FROM [${viewCfg.view}] WHERE [${viewCfg.colId}] IS NOT NULL AND [${viewCfg.colNome}] IS NOT NULL`
      )
      const rows = (r.recordset ?? []) as Record<string, unknown>[]
      const labelNorm = (s: string) => norm(s)
      for (const cons of CONSULENTI_NOME_COGNOME) {
        const consLabelNorm = labelNorm(cons.label)
        const exactMatch = rows.filter((row) => labelNorm(String(row[viewCfg.colNome] ?? "")) === consLabelNorm)
        const fuzzyMatch = rows.filter((row) => matchOperatore(String(row[viewCfg.colNome] ?? ""), cons))
        const useAllMatches = cons.label === "Ombretta Zenoni"
        const source = useAllMatches ? fuzzyMatch : exactMatch.length > 0 ? exactMatch : fuzzyMatch
        const ids = [...new Set(source.map((row) => String(row[viewCfg.colId] ?? "").trim()).filter(Boolean))]
        if (ids.length > 0) {
          const idStr = ids.join(",")
          result.set(cons.label, idStr)
          result.set(cons.label.toLowerCase(), idStr)
        }
      }
    } catch {
      // ignore
    }
  }

  if (result.size === 0) {
    try {
      const tblA = getAbbonamentiTableName()
      const r = await p.request().query(
        `SELECT DISTINCT IDVenditore, NomeOperatore FROM [${tblA}] WHERE IDVenditore IS NOT NULL AND NomeOperatore IS NOT NULL`
      )
      const rows = (r.recordset ?? []) as Record<string, unknown>[]
      for (const cons of CONSULENTI_NOME_COGNOME) {
        const found = rows.find((row) => matchOperatore(String(row.NomeOperatore ?? row.Nome ?? ""), cons))
        if (found) {
          const id = String(found.IDVenditore ?? "")
          if (id) {
            result.set(cons.label, id)
            result.set(cons.label.toLowerCase(), id)
          }
        }
      }
    } catch {
      // ignore
    }
  }

  if (result.size === 0) {
    try {
      const conditions = CONSULENTI_NOME_COGNOME.map((_, i) => `(Nome = @nome${i} AND Cognome = @cognome${i})`).join(" OR ")
      const req = p.request()
      CONSULENTI_NOME_COGNOME.forEach((c, i) => {
        req.input(`nome${i}`, sql.NVarChar, c.nome)
        req.input(`cognome${i}`, sql.NVarChar, c.cognome)
      })
      const r = await req.query(`SELECT IDUtente, Nome, Cognome FROM [${defaultTables.clienti}] WHERE ${conditions}`)
      const rows = (r.recordset ?? []) as Record<string, unknown>[]
      rows.forEach((row) => {
        const id = String(row.IDUtente ?? row.Id ?? row.id ?? "")
        const nome = String(row.Nome ?? row.nome ?? "")
        const cognome = String(row.Cognome ?? row.cognome ?? "")
        const label = `${nome} ${cognome}`.trim()
        if (id && label) {
          result.set(label, id)
          result.set(label.toLowerCase(), id)
        }
      })
    } catch {
      // ignore
    }
  }

  return applyConsultantFallback(result)
}

/**
 * Completa la mappa con fallback da env. Ombretta: 312,352,73 (dati sotto più nomi in view).
 */
function applyConsultantFallback(result: Map<string, string>): Map<string, string> {
  const carmen = process.env.CONSULENTE_ID_CARMEN ?? "336,278"
  const serena = process.env.CONSULENTE_ID_SERENA ?? "348"
  const ombretta = process.env.CONSULENTE_ID_OMBRETTA ?? "312,352,73"
  if (!result.has("Carmen Severino")) {
    result.set("Carmen Severino", carmen)
    result.set("carmen severino", carmen)
  }
  if (!result.has("Serena Del Prete")) {
    result.set("Serena Del Prete", serena)
    result.set("serena del prete", serena)
  }
  if (!result.has("Ombretta Zenoni")) {
    result.set("Ombretta Zenoni", ombretta)
    result.set("ombretta zenoni", ombretta)
  }
  cacheConsultantIdMap = result
  return result
}

/** Query flessibili: se le tabelle non esistono, ritorniamo array vuoti (il frontend userà i mock). */
export async function queryClienti(): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  try {
    const r = await p.request().query(
      `SELECT * FROM [${defaultTables.clienti}] ORDER BY Cognome, Nome`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

export type ClienteSearchHit = {
  id: string
  cognome: string
  nome: string
  email?: string
  telefono?: string
  tessera?: string
}

/** Ricerca anagrafica per inserimento ingresso manuale in pagina Corsi. */
export async function queryClientiSearch(qRaw: string): Promise<ClienteSearchHit[]> {
  const p = await getPool()
  if (!p) return []
  const q = qRaw.replace(/[%_\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
  if (q.length < 2) return []
  const tbl = defaultTables.clienti
  if (!isSafeSqlIdentifierLoose(tbl)) return []
  const qObj = qualifySqlObject(tbl).query
  try {
    const like = `%${q}%`
    const r = await p
      .request()
      .input("q", sql.NVarChar(120), like)
      .query(
        `SELECT TOP 25
           u.[IDUtente] AS id,
           u.[Cognome] AS cognome,
           u.[Nome] AS nome,
           u.[Email] AS email,
           COALESCE(u.[SMS], u.[Telefono_1]) AS telefono
         FROM ${qObj} u
         WHERE
           u.[Cognome] LIKE @q
           OR u.[Nome] LIKE @q
           OR (LTRIM(RTRIM(COALESCE(u.[Cognome], '') + N' ' + COALESCE(u.[Nome], '')))) LIKE @q
           OR (LTRIM(RTRIM(COALESCE(u.[Nome], '') + N' ' + COALESCE(u.[Cognome], '')))) LIKE @q
           OR u.[Email] LIKE @q
         ORDER BY u.[Cognome], u.[Nome]`
      )
    const out: ClienteSearchHit[] = []
    for (const row of (r.recordset ?? []) as Record<string, unknown>[]) {
      const id = String(row.id ?? "").trim()
      const cognome = String(row.cognome ?? "").trim()
      const nome = String(row.nome ?? "").trim()
      if (!id && !cognome && !nome) continue
      const hit: ClienteSearchHit = { id, cognome, nome }
      const email = String(row.email ?? "").trim()
      const telefono = String(row.telefono ?? "").trim()
      const tessera = String(row.tessera ?? "").trim()
      if (email) hit.email = email
      if (telefono) hit.telefono = telefono
      if (tessera) hit.tessera = tessera
      out.push(hit)
    }
    return out
  } catch (e) {
    console.warn("[corsi] ricerca clienti:", (e as Error)?.message ?? e)
    return []
  }
}

export type LpAbbonamentoHit = {
  idUtente: string
  cognome: string
  nome: string
  telefono?: string
  idIscrizione: string
  descrizione: string
  categoria: string
  macro: string
  durata: string
  dataInizio: string
  dataFine: string
}

function digitsLast9(raw: string): string {
  const d = String(raw ?? "").replace(/\D/g, "")
  if (d.startsWith("39") && d.length >= 11) return d.slice(-9)
  return d.length >= 9 ? d.slice(-9) : d
}

/** Date gestionale in YYYY-MM-DD (niente toString() tipo "Thu Oct 02"). */
function sqlValueToYmd(v: unknown): string {
  if (v == null || v === "") return ""
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear()
    const mo = String(v.getMonth() + 1).padStart(2, "0")
    const dd = String(v.getDate()).padStart(2, "0")
    return `${y}-${mo}-${dd}`
  }
  const s = String(v).trim()
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s)
  if (iso) return iso[1]!
  const it = /^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})/.exec(s)
  if (it) return `${it[3]}-${it[2]!.padStart(2, "0")}-${it[1]!.padStart(2, "0")}`
  if (typeof v === "number" && Number.isFinite(v)) {
    const d = new Date(v)
    if (!Number.isNaN(d.getTime())) return sqlValueToYmd(d)
  }
  return ""
}

/** Abbonamenti del cliente (telefono o nominativo) per controllo lezioni private. */
export async function queryAbbonamentiPerClienteLp(args: {
  telefono?: string
  nome?: string
}): Promise<LpAbbonamentoHit[]> {
  const p = await getPool()
  if (!p) return []
  const tblU = defaultTables.clienti
  const tblA = getAbbonamentiTableName()
  if (!isSafeSqlIdentifierLoose(tblU) || !isSafeSqlIdentifierLoose(tblA)) return []
  const tel9 = digitsLast9(args.telefono ?? "")
  const nome = String(args.nome ?? "").replace(/[%_\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
  if (tel9.length < 8 && nome.length < 3) return []
  const uObj = qualifySqlObject(tblU).query
  const aObj = qualifySqlObject(tblA).query
  const telExpr = `RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(ISNULL({col}, N''), N' ', N''), N'-', N''), N'+', N''), N'.', N''), N'/','') , 9)`
  const mapRows = (recordset: Record<string, unknown>[] | undefined): LpAbbonamentoHit[] => {
    const out: LpAbbonamentoHit[] = []
    for (const row of recordset ?? []) {
      const raw = (...keys: string[]) => {
        for (const k of keys) {
          if (Object.prototype.hasOwnProperty.call(row, k) && row[k] != null && row[k] !== "") return row[k]
        }
        const low = new Map(Object.keys(row).map((k) => [k.toLowerCase(), k]))
        for (const k of keys) {
          const actual = low.get(k.toLowerCase())
          if (actual && row[actual] != null && row[actual] !== "") return row[actual]
        }
        return undefined
      }
      const get = (...keys: string[]) => {
        const v = raw(...keys)
        if (v == null) return ""
        return String(v).trim()
      }
      out.push({
        idUtente: get("idUtente", "IDUtente"),
        cognome: get("cognome", "Cognome"),
        nome: get("nome", "Nome"),
        telefono: get("telefono", "SMS") || undefined,
        idIscrizione: get("IDIscrizione", "IdIscrizione"),
        descrizione: get("AbbonamentoDescrizione", "DescrizioneAbbonamento", "Descrizione"),
        categoria: get("CategoriaAbbonamentoDescrizione", "CategoriaDescrizione"),
        macro: get("MacroCategoriaAbbonamentoDescrizione", "MacroCategoriaDescrizione"),
        durata: get("AbbonamentoDurataDescrizione", "DurataDescrizione", "Durata"),
        dataInizio: sqlValueToYmd(raw("LpDataInizio", "DataInizio", "DataOperazione")),
        dataFine: sqlValueToYmd(raw("LpDataFine", "DataFine", "DataScadenza", "FineValidita", "DataA")),
      })
    }
    return out
  }
  const run = async (mode: "tel" | "nome"): Promise<LpAbbonamentoHit[]> => {
    const req = p.request()
    const where: string[] = []
    if (mode === "tel") {
      req.input("tel9", sql.NVarChar(16), tel9)
      where.push(
        `(${telExpr.replace("{col}", "u.[SMS]")} = @tel9 OR ${telExpr.replace("{col}", "u.[Telefono_1]")} = @tel9)`,
      )
    } else {
      req.input("nome", sql.NVarChar(120), `%${nome}%`)
      where.push(
        `(LTRIM(RTRIM(COALESCE(u.[Cognome], N'') + N' ' + COALESCE(u.[Nome], N''))) LIKE @nome
          OR LTRIM(RTRIM(COALESCE(u.[Nome], N'') + N' ' + COALESCE(u.[Cognome], N''))) LIKE @nome)`,
      )
    }
    const r = await req.query(`
      SELECT TOP 80
        u.[IDUtente] AS idUtente,
        u.[Cognome] AS cognome,
        u.[Nome] AS nome,
        COALESCE(u.[SMS], u.[Telefono_1]) AS telefono,
        CONVERT(varchar(10), a.[DataInizio], 23) AS LpDataInizio,
        CONVERT(varchar(10), a.[DataFine], 23) AS LpDataFine,
        a.*
      FROM ${uObj} u
      INNER JOIN ${aObj} a ON a.[IDUtente] = u.[IDUtente]
      WHERE (${where.join(" OR ")})
      ORDER BY a.[IDIscrizione] DESC
    `)
    return mapRows((r.recordset ?? []) as Record<string, unknown>[])
  }
  try {
    if (tel9.length >= 8) {
      const byTel = await run("tel")
      if (byTel.length) return byTel
    }
    if (nome.length >= 3) return await run("nome")
    return []
  } catch (e) {
    console.warn("[lp] abbonamenti cliente:", (e as Error)?.message ?? e)
    return []
  }
}

/** Colonna FK sul cliente verso chi ha presentato (default IDPresentatore). Override: GESTIONALE_UTENTI_COL_ID_PRESENTATORE. */
function referralPresenterColumn(): string {
  const raw = process.env.GESTIONALE_UTENTI_COL_ID_PRESENTATORE?.trim()
  const col = (raw || "IDPresentatore").replace(/[^\p{L}\p{N}_]/gu, "")
  return col || "IDPresentatore"
}

/** Data presentazione referral sul cliente (tabella Utenti). Solo informativa in elenco; il periodo filtra sulla data vendita abbonamento. */
function referralPresentationDateColumnLogical(): string {
  const raw = process.env.GESTIONALE_UTENTI_COL_DATA_PRESENTAZIONE?.trim()
  const col = (raw || "DataPresentazione").replace(/[^\p{L}\p{N}_]/gu, "")
  return col || "DataPresentazione"
}

/** Priorità colonne importo/totale riga — script referral-debug-mese.sql e API devono restare allineati. */
const REFERRAL_IMPORTO_COL_PRIORITY = [
  "ImportoPagato",
  "Pagato",
  "Versato",
  "Incassato",
  "Acconto",
  "Importo",
  "Totale",
  "AbbonamentiIscrizioneTotale",
  "AbbonamentiIscrizionetotale",
  "IscrizioneTotale",
  "TotaleIscrizione",
  "TotaleAbbonamento",
] as const

function bracketSqlAliasColumn(alias: string, colName: string): string {
  const safe = colName.replace(/\]/g, "]]")
  return `${alias}.[${safe}]`
}

function pickAbbColumnActual(cols: Set<string>, logical: string): string | null {
  for (const c of cols) {
    if (c === logical) return c
  }
  const low = logical.toLowerCase()
  for (const c of cols) {
    if (c.toLowerCase() === low) return c
  }
  return null
}

async function fetchSqlColumnSetForObject(pool: sql.ConnectionPool, tableSpec: string): Promise<Set<string>> {
  try {
    const { objectId } = qualifySqlObject(tableSpec)
    const lit = objectId.replace(/'/g, "''")
    const r = await pool.request().query(`
      SELECT c.name AS n FROM sys.columns c WHERE c.object_id = OBJECT_ID(N'${lit}')
    `)
    const set = new Set<string>()
    for (const row of r.recordset ?? []) {
      const n = (row as { n?: unknown }).n
      if (n != null && String(n).trim() !== "") set.add(String(n))
    }
    return set
  } catch {
    return new Set()
  }
}

/** COALESCE solo sulle colonne presenti sulla tabella abbonamenti (evita errore 207 come nello script SSMS). */
function sqlReferralPagatoExprDynamic(alias: string, cols: Set<string>): string {
  const parts: string[] = []
  for (const logical of REFERRAL_IMPORTO_COL_PRIORITY) {
    const ac = pickAbbColumnActual(cols, logical)
    if (ac) parts.push(bracketSqlAliasColumn(alias, ac))
  }
  if (parts.length === 0) return `CAST(0 AS FLOAT)`
  return `COALESCE(${parts.join(", ")}, CAST(0 AS FLOAT))`
}

function referralAbbDescPredActual(cols: Set<string>): string | null {
  return (
    pickAbbColumnActual(cols, "AbbonamentoDescrizione") ??
    pickAbbColumnActual(cols, "DescrizioneAbbonamento") ??
    pickAbbColumnActual(cols, "Descrizione")
  )
}

function sqlReferralExcludeDanza(alias: string, cols: Set<string>): string[] {
  const chunks: string[] = []
  const seen = new Set<string>()
  const textCols = [
    "MacroCategoriaAbbonamentoDescrizione",
    "MacroCategoriaDescrizione",
    "CategoriaAbbonamentoDescrizione",
    "CategoriaDescrizione",
    "AbbonamentoDescrizione",
    "DescrizioneAbbonamento",
    "Descrizione",
    "AbbonamentoDurataDescrizione",
  ]
  for (const logical of textCols) {
    const ac = pickAbbColumnActual(cols, logical)
    if (!ac || seen.has(ac)) continue
    seen.add(ac)
    const p = `UPPER(ISNULL(CAST(${bracketSqlAliasColumn(alias, ac)} AS NVARCHAR(400)), N''))`
    chunks.push(`${p} NOT LIKE N'%DANZA%'`)
  }
  const opCols = [
    "NomeOperatoreAbbonamento",
    "NomeOperatore",
    "OperatoreNome",
    "NomeOperatoreIscrizione",
    "AbbonamentiNomeOperatore",
    "Operatore",
  ]
  for (const logical of opCols) {
    const ac = pickAbbColumnActual(cols, logical)
    if (!ac || seen.has(ac)) continue
    seen.add(ac)
    const p = `UPPER(ISNULL(CAST(${bracketSqlAliasColumn(alias, ac)} AS NVARCHAR(400)), N''))`
    chunks.push(`${p} NOT LIKE N'%ARTE DANZA%'`)
    chunks.push(`${p} NOT LIKE N'%CENTRO ARTE%'`)
    break
  }
  return chunks
}

/** Esclusioni «full»: solo predicati sulle colonne che esistono (allineato a referral-debug-mese.sql). */
function sqlReferralExcludeFullDynamic(alias: string, cols: Set<string>): string {
  const x = alias
  const chunks: string[] = ["1 = 1", ...sqlReferralExcludeDanza(x, cols)]
  const cat = pickAbbColumnActual(cols, "IDCategoria")
  if (cat) chunks.push(`ISNULL(${bracketSqlAliasColumn(x, cat)}, 0) <> 19`)
  const dur = pickAbbColumnActual(cols, "AbbonamentoDurataDescrizione")
  if (dur) {
    const d = `UPPER(ISNULL(${bracketSqlAliasColumn(x, dur)}, N''))`
    chunks.push(`${d} <> N'TESSERAMENTO GARE'`)
    chunks.push(`${d} NOT LIKE N'%SETTIMANA PROVA%'`)
    chunks.push(`${d} NOT LIKE N'%INVITO%PROVE%'`)
  }
  const cabb = pickAbbColumnActual(cols, "CategoriaAbbonamentoDescrizione")
  if (cabb) {
    const c = `UPPER(ISNULL(${bracketSqlAliasColumn(x, cabb)}, N''))`
    chunks.push(`${c} NOT LIKE N'%TESSERAMENTI%'`)
    chunks.push(`${c} NOT LIKE N'%INVITO%'`)
    chunks.push(`${c} NOT LIKE N'%PROVA%'`)
  }
  const macro = pickAbbColumnActual(cols, "MacroCategoriaAbbonamentoDescrizione")
  if (macro) {
    const m = bracketSqlAliasColumn(x, macro)
    chunks.push(`UPPER(LTRIM(RTRIM(ISNULL(${m}, N'')))) <> N'VARIE'`)
    chunks.push(
      `NOT (UPPER(ISNULL(${m}, N'')) LIKE N'%ASI%' AND UPPER(ISNULL(${m}, N'')) LIKE N'%ISCRIZIONE%')`
    )
  }
  const pred = referralAbbDescPredActual(cols)
  if (pred) {
    const p = `CAST(${bracketSqlAliasColumn(x, pred)} AS NVARCHAR(400))`
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%TESSERAMENTI%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%ATTIVAZIONE%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%PROVA%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%INVITO%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%PHON ATTIVA%'`)
    chunks.push(`NOT (UPPER(ISNULL(${p}, N'')) LIKE N'%ASI%' AND UPPER(ISNULL(${p}, N'')) LIKE N'%ISC%')`)
  }
  return `(${chunks.join(" AND ")})`
}

/** Esclusioni ridotte (IDCategoria + descrizione piano se c’è). */
function sqlReferralExcludeMinDynamic(alias: string, cols: Set<string>): string {
  const x = alias
  const chunks: string[] = ["1 = 1", ...sqlReferralExcludeDanza(x, cols)]
  const cat = pickAbbColumnActual(cols, "IDCategoria")
  if (cat) chunks.push(`ISNULL(${bracketSqlAliasColumn(x, cat)}, 0) <> 19`)
  const cabb = pickAbbColumnActual(cols, "CategoriaAbbonamentoDescrizione")
  if (cabb) {
    const c = `UPPER(ISNULL(${bracketSqlAliasColumn(x, cabb)}, N''))`
    chunks.push(`${c} NOT LIKE N'%INVITO%'`)
    chunks.push(`${c} NOT LIKE N'%PROVA%'`)
  }
  const dur = pickAbbColumnActual(cols, "AbbonamentoDurataDescrizione")
  if (dur) {
    const d = `UPPER(ISNULL(${bracketSqlAliasColumn(x, dur)}, N''))`
    chunks.push(`${d} NOT LIKE N'%SETTIMANA PROVA%'`)
  }
  const pred = referralAbbDescPredActual(cols)
  if (pred) {
    const p = `CAST(${bracketSqlAliasColumn(x, pred)} AS NVARCHAR(400))`
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%TESSERAMENTI%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%ATTIVAZIONE%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%PROVA%'`)
    chunks.push(`UPPER(ISNULL(${p}, N'')) NOT LIKE N'%INVITO%'`)
    chunks.push(`NOT (UPPER(ISNULL(${p}, N'')) LIKE N'%ASI%' AND UPPER(ISNULL(${p}, N'')) LIKE N'%ISC%')`)
  }
  return `(${chunks.join(" AND ")})`
}

function sqlReferralAbbDescrSelectDynamic(alias: string, cols: Set<string>): string {
  const x = alias
  const abb = pickAbbColumnActual(cols, "AbbonamentoDescrizione")
  const desAbb = pickAbbColumnActual(cols, "DescrizioneAbbonamento")
  const desc = pickAbbColumnActual(cols, "Descrizione")
  if (abb && desAbb) {
    return `COALESCE(CAST(${bracketSqlAliasColumn(x, abb)} AS NVARCHAR(400)), CAST(${bracketSqlAliasColumn(x, desAbb)} AS NVARCHAR(400)), CAST(N'' AS NVARCHAR(400)))`
  }
  if (abb) return `ISNULL(CAST(${bracketSqlAliasColumn(x, abb)} AS NVARCHAR(400)), N'')`
  if (desAbb) return `ISNULL(CAST(${bracketSqlAliasColumn(x, desAbb)} AS NVARCHAR(400)), N'')`
  if (desc) return `ISNULL(CAST(${bracketSqlAliasColumn(x, desc)} AS NVARCHAR(400)), N'')`
  return `CAST(N'' AS NVARCHAR(400))`
}

function firstOfMonthsAgoIso(fromIso: string, monthsAgo: number): string {
  const y = Number(fromIso.slice(0, 4))
  const m = Number(fromIso.slice(5, 7))
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1) return fromIso
  const d = new Date(Date.UTC(y, m - 1 - monthsAgo, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`
}

/** INVITO + SETTIMANA PROVA INGRESSI (abbonamento invito 7 giorni). */
function sqlInvito7ggPred(alias: string, cols: Set<string>): string {
  const chunks: string[] = []
  const cat = pickAbbColumnActual(cols, "CategoriaAbbonamentoDescrizione")
  if (cat) {
    const c = `REPLACE(REPLACE(UPPER(LTRIM(RTRIM(ISNULL(${bracketSqlAliasColumn(alias, cat)}, N'')))), N' ', N''), N'_', N'')`
    chunks.push(`${c} = N'INVITO'`)
  }
  const dur = pickAbbColumnActual(cols, "AbbonamentoDurataDescrizione")
  if (dur) {
    chunks.push(`UPPER(ISNULL(${bracketSqlAliasColumn(alias, dur)}, N'')) LIKE N'%SETTIMANA PROVA%'`)
  }
  if (chunks.length === 0) return "1 = 0"
  return chunks.join(" AND ")
}

function sqlExistsInvito7gg(tblA: string, userIdExpr: string, abbCols: Set<string>): string {
  const dateExpr = sqlReferralAbbSaleDateExpr("p", abbCols)
  return `EXISTS (
    SELECT 1 FROM [${tblA}] p
    WHERE p.[IDUtente] = ${userIdExpr}
      AND ${dateExpr} >= CAST(@prevFrom AS DATE)
      AND ${dateExpr} < CAST(@to AS DATE)
      AND ${sqlInvito7ggPred("p", abbCols)}
  )`
}

/** Data vendita riga: quando la consulente registra l’operazione (non DataInizio). */
function sqlReferralAbbSaleDateExpr(alias: string, cols: Set<string>): string {
  const parts: string[] = []
  for (const logical of ["DataOperazione", "DataRegistrazione", "DataInizio"] as const) {
    const ac = pickAbbColumnActual(cols, logical)
    if (ac) parts.push(`CAST(${bracketSqlAliasColumn(alias, ac)} AS DATE)`)
  }
  if (parts.length === 0) return `CAST(NULL AS DATE)`
  return parts.length === 1 ? parts[0]! : `COALESCE(${parts.join(", ")})`
}

/**
 * Abbonamento utile precedente (non invito-prove, non tesseramento).
 * Vale solo se è ancora in corso o scaduto da meno di 12 mesi: un rientro dopo anni non è un rinnovo.
 */
function sqlExistsPriorUsefulAbb(
  tblA: string,
  userIdExpr: string,
  currentSaleDateExpr: string,
  currentIdIscrizioneExpr: string,
  abbCols: Set<string>,
  excludePrev: string
): string {
  const salePrev = sqlReferralAbbSaleDateExpr("prev", abbCols)
  const pagPrev = sqlReferralPagatoExprDynamic("prev", abbCols)
  const fineCol = pickAbbColumnActual(abbCols, "DataFine")
  const recent =
    fineCol != null
      ? `AND (
        CAST(${bracketSqlAliasColumn("prev", fineCol)} AS DATE) IS NULL
        OR CAST(${bracketSqlAliasColumn("prev", fineCol)} AS DATE) >= DATEADD(month, -12, ${currentSaleDateExpr})
      )`
      : ""
  return `EXISTS (
    SELECT 1 FROM [${tblA}] prev
    WHERE prev.[IDUtente] = ${userIdExpr}
      AND prev.[IDIscrizione] <> ${currentIdIscrizioneExpr}
      AND ${salePrev} IS NOT NULL
      AND ${currentSaleDateExpr} IS NOT NULL
      AND ${salePrev} < ${currentSaleDateExpr}
      AND (${pagPrev}) > 0
      AND ${excludePrev}
      ${recent}
  )`
}

/**
 * Referral: sempre con socio presentatore (IDPresentatore). Il mese è la data in cui
 * la consulente registra la vendita (DataOperazione / DataRegistrazione), anche se
 * l’abbonamento inizia il mese dopo. La cartella RINNOVI in gestionale è solo sugli annuali:
 * un semestrale, un pacchetto ingressi o un cambio piano finiscono spesso in NUOVI anche se
 * sono un rinnovo. Per questo si guarda se c’è già un abbonamento utile in corso o scaduto da
 * meno di 12 mesi (invito-prove e tesseramenti non contano). Senza presentatore non è un referral.
 * `venditoreUtenteIds` vuoto: nessun filtro venditore. Con ID: filtro su colonna venditore.
 */
export async function queryReferralPresentati(
  venditoreUtenteIds: number[],
  fromIso: string,
  toIso: string
): Promise<Record<string, unknown>[]> {
  const ids = venditoreUtenteIds.filter((n) => Number.isFinite(n))
  const noVendorFilter = ids.length === 0
  const p = await getPool()
  if (!p) return []
  const tblU = defaultTables.clienti
  const tblA = getAbbonamentiTableName()
  const colPres = referralPresenterColumn()
  const params = ids.map((_, i) => `@r${i}`).join(", ")

  const abbCols = await fetchSqlColumnSetForObject(p, tblA)
  const utentiCols = await fetchSqlColumnSetForObject(p, tblU)
  const presDateActual = pickAbbColumnActual(utentiCols, referralPresentationDateColumnLogical())
  const pag = (alias: string) => sqlReferralPagatoExprDynamic(alias, abbCols)
  const excludeFullDyn = sqlReferralExcludeFullDynamic("x", abbCols)
  const excludeMinDyn = sqlReferralExcludeMinDynamic("x", abbCols)
  const excludeFullPrev = sqlReferralExcludeFullDynamic("prev", abbCols)
  const excludeMinPrev = sqlReferralExcludeMinDynamic("prev", abbCols)
  const abbDescrSel = sqlReferralAbbDescrSelectDynamic("x", abbCols)
  const presDateSql = presDateActual ? bracketSqlAliasColumn("u", presDateActual) : null
  const refDataPresSelect =
    presDateSql != null ? `CAST(${presDateSql} AS DATE) AS ReferralDataPresentazione` : `CAST(NULL AS DATE) AS ReferralDataPresentazione`
  const prevFrom = firstOfMonthsAgoIso(fromIso, 3)
  const existsInvito = sqlExistsInvito7gg(tblA, "u.[IDUtente]", abbCols)
  const macroCol = pickAbbColumnActual(abbCols, "MacroCategoriaAbbonamentoDescrizione")
  const macroSel = macroCol
    ? `CAST(${bracketSqlAliasColumn("x", macroCol)} AS NVARCHAR(200))`
    : `CAST(NULL AS NVARCHAR(200))`
  const catCol = pickAbbColumnActual(abbCols, "CategoriaAbbonamentoDescrizione")
  const catSel = catCol
    ? `CAST(${bracketSqlAliasColumn("x", catCol)} AS NVARCHAR(200))`
    : `CAST(NULL AS NVARCHAR(200))`
  const hasPresenter = `(u.[${colPres}] IS NOT NULL AND ISNULL(u.[${colPres}], 0) <> 0)`
  const qualifyReferral = (excludePrev: string) => {
    const existsPrior = sqlExistsPriorUsefulAbb(
      tblA,
      "u.[IDUtente]",
      "a.[DataVendita]",
      "a.[IDIscrizione]",
      abbCols,
      excludePrev
    )
    // Semestrale/pacchetto in NUOVI resta un rinnovo se c’è già un utile entro 12 mesi.
    return `(${hasPresenter} AND NOT ${existsPrior})`
  }

  const mkReq = () => {
    let req = p
      .request()
      .input("from", sql.VarChar(10), fromIso)
      .input("to", sql.VarChar(10), toIso)
      .input("prevFrom", sql.VarChar(10), prevFrom)
    if (!noVendorFilter) {
      ids.forEach((id, i) => {
        req = req.input(`r${i}`, sql.Int, id)
      })
    }
    return req
  }

  const colsToTry = ["IDVenditore", "Abbonanditore"]
  const envCol = process.env.GESTIONALE_ABBONAMENTI_COL_VENDITORE?.trim()
  if (envCol && !colsToTry.includes(envCol)) colsToTry.unshift(envCol)

  const abbMonthWhere = (alias: string, vendCol: string | null, excludeSql: string) => {
    const x = alias
    const vendLine =
      vendCol != null && !noVendorFilter ? `${x}.[${vendCol}] IN (${params}) AND ` : ""
    const saleDate = sqlReferralAbbSaleDateExpr(x, abbCols)
    // Periodo = data registrazione vendita (OPEN inserito a dicembre con inizio gennaio conta a dicembre).
    const abbInPeriod = `${saleDate} >= CAST(@from AS DATE)
    AND ${saleDate} < CAST(@to AS DATE)
    AND `
    return `
    ${x}.[IDUtente] = u.[IDUtente]
    AND ${vendLine}${abbInPeriod}(${pag(x)}) > 0
    AND ${excludeSql}`
  }

  const sqlRichFull = (vendCol: string | null, excludeSql: string, excludePrev: string) => `
SELECT
  u.[IDUtente] AS ClienteIDUtente,
  u.[Cognome] AS ClienteCognome,
  u.[Nome] AS ClienteNome,
  u.[Email] AS ClienteEmail,
  u.[SMS] AS ClienteSms,
  ${refDataPresSelect},
  u.[${colPres}] AS ReferralIDSocioPresentatore,
  pres.[IDUtente] AS SocioPresentatoreIDUtente,
  pres.[Cognome] AS SocioPresentatoreCognome,
  pres.[Nome] AS SocioPresentatoreNome,
  a.[IDIscrizione] AS ReferralIDIscrizione,
  a.[DataVendita] AS ReferralDataVendita,
  a.[DataInizio] AS ReferralDataInizio,
  a.[DataFine] AS ReferralDataFine,
  a.[PagatoEff] AS ReferralImportoPagato,
  a.[AbbDescrCombined] AS ReferralAbbDescrizione,
  a.[ReferralMacro] AS ReferralMacro,
  a.[ReferralCategoria] AS ReferralCategoria,
  CASE WHEN ${existsInvito} THEN 1 ELSE 0 END AS ReferralHasInvito,
  t.TotaleMese AS ReferralTotaleMese
FROM [${tblU}] u
LEFT JOIN [${tblU}] pres ON pres.[IDUtente] = u.[${colPres}]
OUTER APPLY (
  SELECT COALESCE(SUM(${pag("x")}), 0) AS TotaleMese
  FROM [${tblA}] x
  WHERE ${abbMonthWhere("x", vendCol, excludeSql)}
) t
CROSS APPLY (
  SELECT TOP 1
    x.[IDIscrizione],
    ${sqlReferralAbbSaleDateExpr("x", abbCols)} AS DataVendita,
    x.[DataInizio],
    x.[DataFine],
    ${pag("x")} AS PagatoEff,
    (${abbDescrSel}) AS AbbDescrCombined,
    ${macroSel} AS ReferralMacro,
    ${catSel} AS ReferralCategoria
  FROM [${tblA}] x
  WHERE ${abbMonthWhere("x", vendCol, excludeSql)}
  ORDER BY ${pag("x")} DESC, ${sqlReferralAbbSaleDateExpr("x", abbCols)} DESC
) a
WHERE ${qualifyReferral(excludePrev)}
ORDER BY u.[Cognome], u.[Nome]`

  const sqlMinimal = (vendCol: string | null, excludeSql: string, excludePrev: string) => `
SELECT
  u.[IDUtente] AS ClienteIDUtente,
  u.[Cognome] AS ClienteCognome,
  u.[Nome] AS ClienteNome,
  u.[Email] AS ClienteEmail,
  u.[SMS] AS ClienteSms,
  ${refDataPresSelect},
  u.[${colPres}] AS ReferralIDSocioPresentatore,
  pres.[IDUtente] AS SocioPresentatoreIDUtente,
  pres.[Cognome] AS SocioPresentatoreCognome,
  pres.[Nome] AS SocioPresentatoreNome,
  a.[IDIscrizione] AS ReferralIDIscrizione,
  a.[DataVendita] AS ReferralDataVendita,
  a.[DataInizio] AS ReferralDataInizio,
  a.[DataFine] AS ReferralDataFine,
  a.[PagatoEff] AS ReferralImportoPagato,
  a.[AbbDescrCombined] AS ReferralAbbDescrizione,
  a.[ReferralMacro] AS ReferralMacro,
  a.[ReferralCategoria] AS ReferralCategoria,
  CASE WHEN ${existsInvito} THEN 1 ELSE 0 END AS ReferralHasInvito,
  t.TotaleMese AS ReferralTotaleMese
FROM [${tblU}] u
LEFT JOIN [${tblU}] pres ON pres.[IDUtente] = u.[${colPres}]
OUTER APPLY (
  SELECT COALESCE(SUM(${pag("x")}), 0) AS TotaleMese
  FROM [${tblA}] x
  WHERE ${abbMonthWhere("x", vendCol, excludeSql)}
) t
CROSS APPLY (
  SELECT TOP 1
    x.[IDIscrizione],
    ${sqlReferralAbbSaleDateExpr("x", abbCols)} AS DataVendita,
    x.[DataInizio],
    x.[DataFine],
    ${pag("x")} AS PagatoEff,
    (${abbDescrSel}) AS AbbDescrCombined,
    ${macroSel} AS ReferralMacro,
    ${catSel} AS ReferralCategoria
  FROM [${tblA}] x
  WHERE ${abbMonthWhere("x", vendCol, excludeSql)}
  ORDER BY ${pag("x")} DESC, ${sqlReferralAbbSaleDateExpr("x", abbCols)} DESC
) a
WHERE ${qualifyReferral(excludePrev)}
ORDER BY u.[Cognome], u.[Nome]`

  const variants: { sql: (v: string | null, ex: string, exPrev: string) => string; exclude: string; excludePrev: string }[] = [
    { sql: sqlRichFull, exclude: excludeFullDyn, excludePrev: excludeFullPrev },
    { sql: sqlMinimal, exclude: excludeFullDyn, excludePrev: excludeFullPrev },
    { sql: sqlMinimal, exclude: excludeMinDyn, excludePrev: excludeMinPrev },
  ]

  if (noVendorFilter) {
    for (const { sql: buildSql, exclude, excludePrev } of variants) {
      try {
        const r = await mkReq().query(buildSql(null, exclude, excludePrev))
        return (r.recordset ?? []) as Record<string, unknown>[]
      } catch {
        // prova variante successiva
      }
    }
    return []
  }

  for (const vendCol of colsToTry) {
    for (const { sql: buildSql, exclude, excludePrev } of variants) {
      try {
        const r = await mkReq().query(buildSql(vendCol, exclude, excludePrev))
        return (r.recordset ?? []) as Record<string, unknown>[]
      } catch {
        // prova variante successiva
      }
    }
  }
  return []
}

/** Somma incassi (Importo) per IDIscrizione nel range [from,to]. */
export async function queryMovimentiVendutoSumByIscrizione(from: string, to: string): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const tbl = defaultTables.movimentiVenduto
  try {
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    const tipoWhere = sqlWhereTipoOperazioneMovimentoVendita("M")
    const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
    const dateExpr = (col: string) =>
      dateShiftH
        ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
        : `CAST(${col} AS DATE)`
    const r = await req.query(
      `SELECT M.[${COL_ISCRIZIONE}] AS IDIscrizione, COALESCE(SUM(M.[${COL_IMPORTO}]), 0) AS Totale
       FROM [${tbl}] M
       WHERE M.[${COL_IMPORTO}] <> 0
         AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
         AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
         ${tipoWhere}
       GROUP BY M.[${COL_ISCRIZIONE}]
       ORDER BY M.[${COL_ISCRIZIONE}]`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

/** Chiave IDIscrizione numerica coerente con `campus.ts` / pagamenti. */
function normCampusIscrizioneKeyForMap(v: unknown): string {
  const s = String(v ?? "").trim()
  if (!s) return ""
  const n = Number(s.replace(",", "."))
  if (Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER && Number.isInteger(n)) return String(n)
  if (Number.isFinite(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER) return String(Math.trunc(n))
  return s
}

/**
 * Come `queryMovimentiVendutoSumByIscrizione` ma solo per l’elenco di IDIscrizione (es. Campus).
 * Stessa logica della colonna «Importo» in «Abbonamenti venduti» / movimenti vendita.
 */
export async function queryMovimentiVendutoSumByIscrizioneIds(
  from: string,
  to: string,
  idIscrizioni: string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const p = await getPool()
  if (!p || idIscrizioni.length === 0) return out
  const tbl = defaultTables.movimentiVenduto
  const tipoWhere = sqlWhereTipoOperazioneMovimentoVendita("M")
  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`
  const nums = [...new Set(idIscrizioni.map((s) => Number(String(s).replace(",", "."))).filter((n) => Number.isFinite(n) && n > 0 && n <= 2147483647))]
  const CHUNK = 400
  for (let off = 0; off < nums.length; off += CHUNK) {
    const slice = nums.slice(off, off + CHUNK)
    if (slice.length === 0) continue
    try {
      let req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
      slice.forEach((n, j) => {
        req = req.input(`mvid${off + j}`, sql.Int, Math.trunc(n))
      })
      // Una riga per ogni ID richiesto (Totale 0 se nessun movimento nel range): evita fallback RVW
      // che gonfia il «Venduto» rispetto alla griglia «Abbonamenti venduti» (solo operazioni nel periodo).
      const valueTuples = slice.map((_, j) => `(@mvid${off + j})`).join(", ")
      const r = await req.query(
        `SELECT v.[${COL_ISCRIZIONE}] AS IDIscrizione, COALESCE(SUM(M.[${COL_IMPORTO}]), 0) AS Totale
         FROM (VALUES ${valueTuples}) AS v([${COL_ISCRIZIONE}])
         LEFT JOIN [${tbl}] M ON M.[${COL_ISCRIZIONE}] = v.[${COL_ISCRIZIONE}]
           AND M.[${COL_IMPORTO}] <> 0
           AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
           AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
           ${tipoWhere}
         GROUP BY v.[${COL_ISCRIZIONE}]`
      )
      for (const row of (r.recordset ?? []) as Record<string, unknown>[]) {
        const id = normCampusIscrizioneKeyForMap((row as any).IDIscrizione ?? (row as any).idIscrizione)
        const tot = Number((row as any).Totale ?? (row as any).totale ?? 0) || 0
        if (id) out.set(id, tot)
      }
    } catch {
      // chunk fallito: continua con i successivi
    }
  }
  return out
}

/** Espressione data per filtro range: prima colonne «pagato», poi operazione (COALESCE evita righe escluse se DataPagato è NULL). */
function cassaDateExprForRange(colsLower: string[], bracket: (c: string) => string): string | null {
  const set = new Set(colsLower)
  const dateOrder = [
    "DataPagato",
    "DataPagamento",
    "CassaMovimentiDataPagato",
    "CassaMovimentiDataPagamento",
    "CassaMovimentiDataOperazione",
    "DataOperazione",
    "DataMovimento",
    "CassaMovimentiData",
    "Data",
  ]
  const found = dateOrder.filter((c) => set.has(c.toLowerCase()))
  if (found.length === 0) {
    const one = pickBestDateCol(colsLower, dateOrder)
    if (!one) return null
    return `CAST(TRY_CONVERT(datetime, ${bracket(one)}) AS DATE)`
  }
  if (found.length === 1) {
    const c = found[0]!
    return `CAST(TRY_CONVERT(datetime, ${bracket(c)}) AS DATE)`
  }
  const inner = found.map((c) => `TRY_CONVERT(datetime, ${bracket(c)})`).join(", ")
  return `CAST(COALESCE(${inner}) AS DATE)`
}

/** Somma incassi (Importo) per IDIscrizione dalla view CassaMovimenti (range date). */
export async function queryCassaMovimentiSumByIscrizione(from: string, to: string): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const view = await resolveCassaMovimentiViewName()
  const vq = qualifySqlObject(view).query
  try {
    const colsLower = await prenGetCols(view) // lower-case
    const dateExpr = cassaDateExprForRange(colsLower, bracketCol)
    const importoCol =
      pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "Importo", "Totale", "Ammontare", "Prezzo"]) ?? null
    // IDIscrizione può essere testo o numerico a seconda della view.
    const idIscrizioneColText =
      pickBestTextCol(colsLower, [
        "IDIscrizione",
        "IdIscrizione",
        "IscrizioneId",
        "Iscrizione",
        "IDIscr",
        "IdIscr",
        "AbbonamentiIDIscrizione",
        "AbbonamentiIdIscrizione",
        "AbbonamentiIscrizioneId",
        "IscrizioneID",
        "IdAbbonamentoIscrizione",
        "IDAbbonamentoIscrizione",
      ]) ?? null
    const idIscrizioneColNum =
      pickBestNumberCol(colsLower, [
        "IDIscrizione",
        "IdIscrizione",
        "IscrizioneId",
        "Iscrizione",
        "IDIscr",
        "IdIscr",
        "AbbonamentiIDIscrizione",
        "AbbonamentiIdIscrizione",
        "AbbonamentiIscrizioneId",
        "IscrizioneID",
        "IdAbbonamentoIscrizione",
        "IDAbbonamentoIscrizione",
      ]) ?? null
    const idIscrizioneCol = idIscrizioneColText ?? idIscrizioneColNum
    const tipoServizioCol =
      pickBestTextCol(colsLower, [
        "TipoServizioDescrizione",
        "TipoServizio",
        "TipoServizioDesc",
        "TipoServizioDescr",
        "ServizioDescrizione",
        "TipoDescrizione",
      ]) ?? null

    if (!dateExpr || !importoCol || !idIscrizioneCol) return []

    const buildWhere = (withTipoServizio: boolean): string => {
      const whereParts: string[] = []
      whereParts.push(`TRY_CONVERT(float, ${bracketCol(importoCol)}) > 0`)
      whereParts.push(`COALESCE(LTRIM(RTRIM(CAST(${bracketCol(idIscrizioneCol)} AS NVARCHAR(64)))), N'') <> N''`)
      if (withTipoServizio && tipoServizioCol) {
        whereParts.push(
          `LOWER(LTRIM(RTRIM(CAST(${bracketCol(tipoServizioCol)} AS NVARCHAR(128))))) IN ('abbonamenti','corsi','campus','campus sportivi')`
        )
      }
      whereParts.push(`${dateExpr} >= CAST(@from AS DATE) AND ${dateExpr} <= CAST(@to AS DATE)`)
      return `WHERE ${whereParts.join(" AND ")}`
    }

    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    const sqlBody = (where: string) =>
      `SELECT CAST(${bracketCol(idIscrizioneCol)} AS NVARCHAR(64)) AS IDIscrizione, COALESCE(SUM(TRY_CONVERT(float, ${bracketCol(importoCol)})), 0) AS Totale
       FROM ${vq}
       ${where}
       GROUP BY CAST(${bracketCol(idIscrizioneCol)} AS NVARCHAR(64))
       ORDER BY CAST(${bracketCol(idIscrizioneCol)} AS NVARCHAR(64));`

    let r = await req.query(sqlBody(buildWhere(true)))
    let rows = (r.recordset ?? []) as Record<string, unknown>[]
    if (rows.length === 0 && tipoServizioCol) {
      r = await req.query(sqlBody(buildWhere(false)))
      rows = (r.recordset ?? []) as Record<string, unknown>[]
    }
    return rows
  } catch {
    return []
  }
}

function getAbbonamentiPagamentiViewName(): string {
  const raw = (process.env.GESTIONALE_VIEW_ABBONAMENTI_PAGAMENTI ?? "RVW_AbbonamentiPagamentiUtenti").trim()
  if (!raw) return "RVW_AbbonamentiPagamentiUtenti"
  if (!isSafeSqlIdentifierLoose(raw)) return "RVW_AbbonamentiPagamentiUtenti"
  return raw
}
/**
 * Totale contrattuale (Totale/Importo/Prezzo) e pagato in cassa (CassaMovimentiImporto) per IDIscrizione.
 * Usato quando il "Totale" dell'abbonamento non coincide con quanto gi� pagato (es. acconto + resto in rate).
 */
export async function queryAbbonamentiPagamentiTotaleCassaByIscrizione(
  iscrizioneIds: string[]
): Promise<Record<string, unknown>[]> {
  const ids = (iscrizioneIds ?? []).map(String).map((s) => s.trim()).filter(Boolean)
  if (ids.length === 0) return []
  const p = await getPool()
  if (!p) return []
  const view = getAbbonamentiPagamentiViewName()
  const { query: vq } = qualifySqlObject(view)
  try {
    const colsLower = await prenGetCols(view)
    const idCol =
      pickBestTextCol(colsLower, ["IDIscrizione", "IdIscrizione", "ID Iscrizione", "AbbonamentiIDIscrizione"]) ??
      pickBestNumberCol(colsLower, ["IDIscrizione", "IdIscrizione", "AbbonamentiIDIscrizione"]) ??
      null
    const totaleCol =
      pickBestNumberCol(colsLower, ["Totale", "Importo", "Prezzo", "Ammontare"]) ??
      pickBestTextCol(colsLower, ["Totale", "Importo", "Prezzo", "Ammontare"]) ??
      null
    const cassaCol =
      pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "Cassa Movimenti Importo", "Cassamovimentiimporto", "CassaImporto"]) ??
      pickBestTextCol(colsLower, ["CassaMovimentiImporto", "Cassa Movimenti Importo", "Cassamovimentiimporto", "CassaImporto"]) ??
      null
    if (!idCol || (!totaleCol && !cassaCol)) return []
    const req = p.request()
    const params = ids.slice(0, 1500).map((id, i) => {
      req.input(`id${i}`, sql.VarChar(64), id)
      return `@id${i}`
    })
    const inList = params.join(", ")
    const idExpr = `CAST(${bracketCol(idCol)} AS NVARCHAR(64))`
    const totExpr = totaleCol ? `MAX(TRY_CONVERT(float, ${bracketCol(totaleCol)}))` : "NULL"
    const casExpr = cassaCol ? `MAX(TRY_CONVERT(float, ${bracketCol(cassaCol)}))` : "NULL"
    const r = await req.query(
      `SELECT ${idExpr} AS IDIscrizione,
              COALESCE(${totExpr}, 0) AS Totale,
              COALESCE(${casExpr}, 0) AS CassaMovimentiImporto
       FROM ${vq}
       WHERE ${idExpr} IN (${inList})
       GROUP BY ${idExpr}
       ORDER BY ${idExpr};`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

/**
 * Campus — Pagato: da RVW_AbbonamentiPagamentiUtenti, filtro categoria campus,
 * somma CassaMovimentiImporto per IDIscrizione nel range date (stessa logica richiesta gestionale).
 */
export async function queryAbbonamentiPagamentiSumCassaCampusByIscrizione(
  from: string,
  to: string
): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const view = getAbbonamentiPagamentiViewName()
  const { query: vq } = qualifySqlObject(view)
  try {
    const colsLower = await prenGetCols(view)
    const idCol =
      pickBestTextCol(colsLower, ["IDIscrizione", "IdIscrizione", "ID Iscrizione", "AbbonamentiIDIscrizione"]) ??
      pickBestNumberCol(colsLower, ["IDIscrizione", "IdIscrizione", "AbbonamentiIDIscrizione"]) ??
      null
    const cassaCol =
      pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "Cassa Movimenti Importo", "Cassamovimentiimporto", "CassaImporto"]) ??
      pickBestTextCol(colsLower, ["CassaMovimentiImporto", "Cassa Movimenti Importo", "Cassamovimentiimporto", "CassaImporto"]) ??
      null
    const macroCol =
      pickBestTextCol(colsLower, ["MacroCategoriaAbbonamentoDescrizione", "MacroCategoriaDescrizione"]) ?? null
    const catCol =
      pickBestTextCol(colsLower, ["CategoriaAbbonamentoDescrizione", "CategoriaDescrizione", "NomeCategoria"]) ?? null
    const dateCol =
      pickBestDateCol(colsLower, [
        "DataPagato",
        "DataPagamento",
        "AbbonamentiPagamentiDataPagato",
        "CassaMovimentiDataPagato",
        "DataRata",
        "Data Rata",
        "AbbonamentiPagamentiDataRata",
        "DataOperazione",
        "Data",
      ]) ?? null

    if (!idCol || !cassaCol || !dateCol) return []

    const campusWhere: string[] = []
    if (macroCol) {
      campusWhere.push(
        `LOWER(LTRIM(RTRIM(CAST(${bracketCol(macroCol)} AS NVARCHAR(256))))) LIKE N'%corsi%'`
      )
    }
    if (catCol) {
      campusWhere.push(
        `LOWER(LTRIM(RTRIM(CAST(${bracketCol(catCol)} AS NVARCHAR(256))))) LIKE N'%campus%sportivi%'`
      )
    }
    if (campusWhere.length === 0) {
      const abbDesc =
        pickBestTextCol(colsLower, [
          "AbbonamentoDescrizione",
          "Abbonamento",
          "DescrizioneAbbonamento",
          "NomeAbbonamento",
        ]) ?? null
      if (!abbDesc) return []
      campusWhere.push(
        `LOWER(LTRIM(RTRIM(CAST(${bracketCol(abbDesc)} AS NVARCHAR(512))))) LIKE N'%campus%sportivi%'`
      )
    }

    const idExpr = `CAST(${bracketCol(idCol)} AS NVARCHAR(64))`
    const cassaExpr = `TRY_CONVERT(float, ${bracketCol(cassaCol)})`
    const datePred = `CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) >= CAST(@from AS DATE) AND CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) <= CAST(@to AS DATE)`

    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    const r = await req.query(
      `SELECT ${idExpr} AS IDIscrizione,
              COALESCE(SUM(${cassaExpr}), 0) AS Totale
       FROM ${vq}
       WHERE COALESCE(LTRIM(RTRIM(${idExpr})), N'') <> N''
         AND ${cassaExpr} IS NOT NULL
         AND ${cassaExpr} <> 0
         AND ${datePred}
         AND ${campusWhere.join(" AND ")}
       GROUP BY ${idExpr}
       ORDER BY ${idExpr}`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

/**
 * Agonismo categorie: non è nel venduto (contratto a rate) ma nei pagamenti/cassa del mese.
 * Replica la tab Pagamenti del gestionale (AGONISMO CATEGORIE, no Master / abbigliamento).
 */
export async function getAgonismoCategorieRateNelPeriodo(
  from: string,
  to: string,
  opts: { includeIds?: number[]; excludeIds?: number[] } = {}
): Promise<{ count: number; totalEuro: number }> {
  const empty = { count: 0, totalEuro: 0 }
  const p = await getPool()
  if (!p) return empty
  const view = getAbbonamentiPagamentiViewName()
  const { query: vq } = qualifySqlObject(view)
  try {
    const colsLower = await prenGetCols(view)
    const dateCol =
      pickPaidDateColStrict(colsLower) ??
      pickBestDateCol(colsLower, [
        "DataPagamento",
        "DataPagato",
        "CassaMovimentiDataPagato",
        "CassaMovimentiDataOperazione",
        "DataRata",
        "AbbonamentiPagamentiDataRata",
        "DataOperazione",
      ])
    const importoCol =
      pickBestNumberCol(colsLower, [
        "CassaMovimentiImporto",
        "Cassa Movimenti Importo",
        "Pagamento",
        "ImportoPagato",
        "Importo",
      ]) ?? pickBestTextCol(colsLower, ["CassaMovimentiImporto", "Pagamento", "Importo"])
    const abbCol =
      pickBestTextCol(colsLower, [
        "AbbonamentoDescrizione",
        "Abbonamento",
        "DescrizioneAbbonamento",
        "NomeAbbonamento",
      ]) ?? null
    const catCol =
      pickBestTextCol(colsLower, ["CategoriaAbbonamentoDescrizione", "CategoriaDescrizione", "NomeCategoria"]) ?? null
    if (!dateCol || !importoCol || (!abbCol && !catCol)) return empty

    const abb = abbCol
      ? `UPPER(LTRIM(RTRIM(COALESCE(CAST(${bracketCol(abbCol)} AS NVARCHAR(512)), N''))))`
      : `N''`
    const cat = catCol
      ? `UPPER(LTRIM(RTRIM(COALESCE(CAST(${bracketCol(catCol)} AS NVARCHAR(256)), N''))))`
      : `N''`
    const isAgonismoCat = `(
      (${abb} LIKE N'%AGONISM%' AND ${abb} LIKE N'%CATEGOR%')
      OR (${cat} LIKE N'%AGONISM%' AND ${cat} LIKE N'%CATEGOR%')
      OR ${cat} LIKE N'%AGONISMO CATEGOR%'
    )
    AND ${abb} NOT LIKE N'%MASTER%' AND ${cat} NOT LIKE N'%MASTER%'
    AND ${abb} NOT LIKE N'%ABBIGLIAMENTO%' AND ${cat} NOT LIKE N'%ABBIGLIAMENTO%'`

    const vendCol =
      pickBestNumberCol(colsLower, ["IDVenditoreAbbonamento", "IDVenditore", "IdVenditore"]) ??
      pickBestTextCol(colsLower, ["IDVenditoreAbbonamento", "IDVenditore", "IdVenditore"])
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    let vendFilter = ""
    const includeIds = opts.includeIds ?? []
    const excludeIds = opts.excludeIds ?? []
    if (vendCol && includeIds.length > 0) {
      includeIds.forEach((id, i) => req.input(`id${i}`, sql.Int, id))
      vendFilter = ` AND TRY_CONVERT(int, ${bracketCol(vendCol)}) IN (${includeIds.map((_, i) => `@id${i}`).join(", ")})`
    } else if (vendCol && excludeIds.length > 0) {
      excludeIds.forEach((id, i) => req.input(`ex${i}`, sql.Int, id))
      vendFilter = ` AND (
        TRY_CONVERT(int, ${bracketCol(vendCol)}) IS NULL
        OR TRY_CONVERT(int, ${bracketCol(vendCol)}) NOT IN (${excludeIds.map((_, i) => `@ex${i}`).join(", ")})
      )`
    }

    const imp = `TRY_CONVERT(float, ${bracketCol(importoCol)})`
    const datePred = `CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) >= CAST(@from AS DATE)
         AND CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) <= CAST(@to AS DATE)`
    const r = await req.query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(${imp}), 0) AS totale
       FROM ${vq}
       WHERE ${datePred}
         AND COALESCE(${imp}, 0) <> 0
         AND ${isAgonismoCat}
         ${vendFilter}`
    )
    const row = r.recordset?.[0] as { n?: number; totale?: number } | undefined
    return {
      count: Number(row?.n ?? 0) || 0,
      totalEuro: Number(row?.totale ?? 0) || 0,
    }
  } catch {
    return empty
  }
}

/** Somma incassi (Importo) per IDUtente/clienteId dalla view CassaMovimenti (range date). */
export async function queryCassaMovimentiSumByClienteId(from: string, to: string): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const view = await resolveCassaMovimentiViewName()
  const vq = qualifySqlObject(view).query
  try {
    const colsLower = await prenGetCols(view) // lower-case
    const dateCol =
      pickBestDateCol(colsLower, [
        "CassaMovimentiDataOperazione",
        "DataOperazione",
        "DataMovimento",
        "CassaMovimentiData",
        "Data",
        "DataPagamento",
      ]) ?? null
    const importoCol =
      pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "Importo", "Totale", "Ammontare", "Prezzo"]) ?? null
    const clienteIdColText =
      pickBestTextCol(colsLower, ["IDUtente", "IdUtente", "idUtente", "ClienteId", "IdCliente", "IDCliente", "UtenteId"]) ?? null
    const clienteIdColNum =
      pickBestNumberCol(colsLower, ["IDUtente", "IdUtente", "idUtente", "ClienteId", "IdCliente", "IDCliente", "UtenteId"]) ?? null
    const clienteIdCol = clienteIdColText ?? clienteIdColNum
    const tipoServizioCol =
      pickBestTextCol(colsLower, [
        "TipoServizioDescrizione",
        "TipoServizio",
        "TipoServizioDesc",
        "TipoServizioDescr",
        "ServizioDescrizione",
        "TipoDescrizione",
      ]) ?? null

    if (!dateCol || !importoCol || !clienteIdCol) return []

    const whereParts: string[] = []
    whereParts.push(`TRY_CONVERT(float, ${bracketCol(importoCol)}) > 0`)
    whereParts.push(`COALESCE(LTRIM(RTRIM(CAST(${bracketCol(clienteIdCol)} AS NVARCHAR(64)))), N'') <> N''`)
    if (tipoServizioCol) {
      whereParts.push(
        `LOWER(LTRIM(RTRIM(CAST(${bracketCol(tipoServizioCol)} AS NVARCHAR(128))))) IN ('abbonamenti','corsi')`
      )
    }
    whereParts.push(
      `CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) >= CAST(@from AS DATE) AND CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) <= CAST(@to AS DATE)`
    )
    const where = `WHERE ${whereParts.join(" AND ")}`

    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    const r = await req.query(
      `SELECT CAST(${bracketCol(clienteIdCol)} AS NVARCHAR(64)) AS IDUtente, COALESCE(SUM(TRY_CONVERT(float, ${bracketCol(importoCol)})), 0) AS Totale
       FROM ${vq}
       ${where}
       GROUP BY CAST(${bracketCol(clienteIdCol)} AS NVARCHAR(64))
       ORDER BY CAST(${bracketCol(clienteIdCol)} AS NVARCHAR(64));`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

function idParamType(id: string): { type: typeof sql.Int | typeof sql.VarChar; value: number | string } {
  const n = parseInt(id, 10)
  if (String(n) === id && !Number.isNaN(n)) return { type: sql.Int, value: n }
  return { type: sql.VarChar, value: id }
}

/** Se idConsultant è "312,352,73" restituisce [312,352,73]; altrimenti [id] singolo. */
export function parseConsultantIds(idConsultant: string): number[] {
  const parts = idConsultant.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => !Number.isNaN(n))
  if (parts.length > 0) return parts
  const single = parseInt(idConsultant.trim(), 10)
  return Number.isNaN(single) ? [] : [single]
}

/** Unisce gli ID delle consulenti (es. risoluzione per Carmen + Serena + Ombretta) in una stringa per una sola query SQL. */
export function mergeConsultantIdStrings(parts: (string | undefined)[]): string | undefined {
  const set = new Set<number>()
  for (const s of parts) {
    if (!s?.trim()) continue
    for (const n of parseConsultantIds(s)) set.add(n)
  }
  if (set.size === 0) return undefined
  return [...set].sort((a, b) => a - b).join(",")
}

/** Opzioni per query abbonamenti: inScadenza = 30 o 60 restituisce solo abbonamenti con DataFine tra oggi e oggi+N. */
export type QueryAbbonamentiOptions = { inScadenza?: number; leftJoinVenditore?: boolean; dataFineEq?: string }

/**
 * Età da tabella utenti: SOLO se imposti GESTIONALE_UTENTI_COL_ETA al nome reale della colonna.
 * Default: nessun campo aggiunto (evita "Invalid column name 'Eta'" se Utenti non ha Eta).
 * Se l'età è nella view abbonamenti (a.*), rowToAbbonamento la legge da lì senza questa opzione.
 */
function sqlUtenteEtaFragment(): string {
  const raw = process.env.GESTIONALE_UTENTI_COL_ETA?.trim()
  if (!raw) return ""
  const col = raw.replace(/[^\p{L}\p{N}_]/gu, "")
  if (!col) return ""
  return `, u.[${col}] AS ClienteEtaJoin`
}

/** Abbonamenti con JOIN Utenti. Filtro: prova IDVenditore, Abbonanditore e confronto come stringa. */
export async function queryAbbonamenti(
  idConsultant?: string,
  options?: QueryAbbonamentiOptions
): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const tblA = getAbbonamentiTableName()
  const tblU = defaultTables.clienti
  const inScadenza = options?.inScadenza
  const dataFineEq = String(options?.dataFineEq ?? "").trim()
  const dataFineOk = /^\d{4}-\d{2}-\d{2}$/.test(dataFineEq) ? dataFineEq : ""
  let dateFilter =
    inScadenza != null && inScadenza > 0
      ? ` AND CAST(a.DataFine AS DATE) >= CAST(GETDATE() AS DATE) AND CAST(a.DataFine AS DATE) <= CAST(DATEADD(day, ${Math.min(365, inScadenza)}, GETDATE()) AS DATE)`
      : ""
  if (dataFineOk) {
    dateFilter += ` AND CAST(a.DataFine AS DATE) = CAST('${dataFineOk}' AS DATE)`
  }
  const etaFrag = sqlUtenteEtaFragment()

  const runWithCol = async (col: string) => {
    let req = p.request()
    if (idConsultant) {
      const { type, value } = idParamType(idConsultant)
      req = req.input("id", type, value)
    }
    const where = (idConsultant ? ` WHERE a.[${col}] = @id` : " WHERE 1=1") + dateFilter
    const r = await req.query(
      `SELECT a.*, u.Cognome AS ClienteCognome, u.Nome AS ClienteNome, u.Email AS ClienteEmail, u.SMS AS ClienteSms, u.Sesso AS ClienteSesso${etaFrag}
       FROM [${tblA}] a
       LEFT JOIN [${tblU}] u ON u.IDUtente = a.IDUtente
       ${where}
       ORDER BY a.IDIscrizione DESC`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  }
  if (!idConsultant) {
    const viewCfg = getViewVenditoreAbbonamento()
    const where = "WHERE 1=1" + dateFilter
    // Se configurata la view venditore, esponi anche il nome consulente per la lista admin (tutti).
    if (viewCfg) {
      try {
        const joinVenditore = options?.leftJoinVenditore ? "LEFT JOIN" : "INNER JOIN"
        const r = await p.request().query(
          `SELECT a.*, u.Cognome AS ClienteCognome, u.Nome AS ClienteNome, u.Email AS ClienteEmail, u.SMS AS ClienteSms, u.Sesso AS ClienteSesso${etaFrag}, R.[${viewCfg.colNome}] AS ConsulenteNome
           FROM [${tblA}] a
           ${joinVenditore} [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = a.IDIscrizione
           LEFT JOIN [${tblU}] u ON u.IDUtente = a.IDUtente
           ${where}
           ORDER BY a.IDIscrizione DESC`
        )
        return (r.recordset ?? []) as Record<string, unknown>[]
      } catch {
        // fallback sotto
      }
    }
    const r = await p.request().query(
      `SELECT a.*, u.Cognome AS ClienteCognome, u.Nome AS ClienteNome, u.Email AS ClienteEmail, u.SMS AS ClienteSms, u.Sesso AS ClienteSesso${etaFrag}
       FROM [${tblA}] a
       LEFT JOIN [${tblU}] u ON u.IDUtente = a.IDUtente
       ${where}
       ORDER BY a.IDIscrizione DESC`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  }

  const viewCfg = getViewVenditoreAbbonamento()
  if (viewCfg) {
    const ids = parseConsultantIds(idConsultant)
    if (ids.length > 0) {
      try {
        const idParams = ids.map((_, i) => `@id${i}`).join(", ")
        const idWhere = ids.length === 1 ? `R.[${viewCfg.colId}] = @id0` : `R.[${viewCfg.colId}] IN (${idParams})`
        let req = p.request()
        ids.forEach((id, i) => { req = req.input(`id${i}`, sql.Int, id) })
        const r = await req.query(
          `SELECT a.*, u.Cognome AS ClienteCognome, u.Nome AS ClienteNome, u.Email AS ClienteEmail, u.SMS AS ClienteSms, u.Sesso AS ClienteSesso${etaFrag}, R.[${viewCfg.colNome}] AS ConsulenteNome
           FROM [${tblA}] a
           INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = a.IDIscrizione
           LEFT JOIN [${tblU}] u ON u.IDUtente = a.IDUtente
           WHERE ${idWhere}${dateFilter}
           ORDER BY a.IDIscrizione DESC`
        )
        return (r.recordset ?? []) as Record<string, unknown>[]
      } catch {
        return []
      }
    }
  }

  const colsToTry = ["IDVenditore", "Abbonanditore"]
  const envCol = process.env.GESTIONALE_ABBONAMENTI_COL_VENDITORE
  if (envCol && !colsToTry.includes(envCol)) colsToTry.unshift(envCol)

  for (const col of colsToTry) {
    try {
      const rows = await runWithCol(col)
      if (rows.length > 0) return rows
    } catch {
      // colonna inesistente, prova la prossima
    }
  }
  try {
    const idStr = String(idConsultant)
    const req = p.request().input("id", sql.VarChar, idStr)
    const r = await req.query(
      `SELECT a.*, u.Cognome AS ClienteCognome, u.Nome AS ClienteNome, u.Email AS ClienteEmail, u.SMS AS ClienteSms, u.Sesso AS ClienteSesso${etaFrag}
       FROM [${tblA}] a
       LEFT JOIN [${tblU}] u ON u.IDUtente = a.IDUtente
       WHERE (CAST(a.IDVenditore AS NVARCHAR(50)) = @id OR CAST(a.Abbonanditore AS NVARCHAR(50)) = @id)${dateFilter}
       ORDER BY a.IDIscrizione DESC`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

/**
 * Abbonamenti con DataFine >= asOf, senza join Utenti e senza storico già scaduto.
 * Serve il KPI dashboard «Abbonamenti attivi» (tesseramenti/staff/PT e range date restano in JS).
 */
export async function queryAbbonamentiPerKpiAttivi(
  idConsultant: string | undefined,
  asOfKey: string
): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const asOf = String(asOfKey ?? "").trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return []
  const tblA = getAbbonamentiTableName()
  const dateFilter = ` AND a.[DataFine] >= CAST(@asOf AS DATE)`
  const newReq = () => p.request().input("asOf", sql.VarChar(10), asOf)

  const runWithCol = async (col: string) => {
    let req = newReq()
    if (idConsultant) {
      const { type, value } = idParamType(idConsultant)
      req = req.input("id", type, value)
    }
    const where = (idConsultant ? ` WHERE a.[${col}] = @id` : " WHERE 1=1") + dateFilter
    const r = await req.query(`SELECT a.* FROM [${tblA}] a ${where}`)
    return (r.recordset ?? []) as Record<string, unknown>[]
  }

  if (!idConsultant) {
    const r = await newReq().query(`SELECT a.* FROM [${tblA}] a WHERE 1=1${dateFilter}`)
    return (r.recordset ?? []) as Record<string, unknown>[]
  }

  const viewCfg = getViewVenditoreAbbonamento()
  if (viewCfg) {
    const ids = parseConsultantIds(idConsultant)
    if (ids.length > 0) {
      try {
        const idParams = ids.map((_, i) => `@id${i}`).join(", ")
        const idWhere = ids.length === 1 ? `R.[${viewCfg.colId}] = @id0` : `R.[${viewCfg.colId}] IN (${idParams})`
        let req = newReq()
        ids.forEach((id, i) => {
          req = req.input(`id${i}`, sql.Int, id)
        })
        const r = await req.query(
          `SELECT a.*, R.[${viewCfg.colNome}] AS ConsulenteNome
           FROM [${tblA}] a
           INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = a.IDIscrizione
           WHERE ${idWhere}${dateFilter}`
        )
        return (r.recordset ?? []) as Record<string, unknown>[]
      } catch {
        return []
      }
    }
  }

  const colsToTry = ["IDVenditore", "Abbonanditore"]
  const envCol = process.env.GESTIONALE_ABBONAMENTI_COL_VENDITORE
  if (envCol && !colsToTry.includes(envCol)) colsToTry.unshift(envCol)

  for (const col of colsToTry) {
    try {
      const rows = await runWithCol(col)
      if (rows.length > 0) return rows
    } catch {
      // colonna inesistente, prova la prossima
    }
  }
  try {
    const req = newReq().input("id", sql.VarChar, String(idConsultant))
    const r = await req.query(
      `SELECT a.* FROM [${tblA}] a
       WHERE (CAST(a.IDVenditore AS NVARCHAR(50)) = @id OR CAST(a.Abbonanditore AS NVARCHAR(50)) = @id)${dateFilter}`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch {
    return []
  }
}

export type CatalogoProdottoAbb = { macro: string; categoria: string; piano: string }

function sqlLikeSafe(raw: string): string {
  return String(raw ?? "")
    .replace(/[%_[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
}

/**
 * Catalogo gruppi/prodotti degli scaduti (DataFine prima di asOf), non i soli attivi.
 * I filtri della pagina devono elencare GOLD/GYM/OPEN storici, non solo il listino in vigore.
 */
export async function queryAbbonamentiCatalogoProdotti(asOfKey: string): Promise<CatalogoProdottoAbb[]> {
  const p = await getPool()
  if (!p) return []
  const asOf = String(asOfKey ?? "").trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return []
  const tblA = getAbbonamentiTableName()
  try {
    const r = await p.request().input("asOf", sql.VarChar(10), asOf).query(
      `SELECT DISTINCT
         LTRIM(RTRIM(COALESCE(a.[MacroCategoriaAbbonamentoDescrizione], N''))) AS macro,
         LTRIM(RTRIM(COALESCE(a.[CategoriaAbbonamentoDescrizione], N''))) AS categoria,
         LTRIM(RTRIM(COALESCE(a.[AbbonamentoDescrizione], N''))) AS piano
       FROM [${tblA}] a
       WHERE a.[DataFine] < CAST(@asOf AS DATE)
         AND a.[DataFine] >= DATEADD(year, -1, CAST(@asOf AS DATE))
         AND UPPER(LTRIM(RTRIM(COALESCE(a.[MacroCategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%STAFF%'
         AND UPPER(LTRIM(RTRIM(COALESCE(a.[CategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%STAFF%'
         AND UPPER(LTRIM(RTRIM(COALESCE(a.[AbbonamentoDescrizione], N'')))) NOT LIKE N'%STAFF%'
         AND UPPER(LTRIM(RTRIM(COALESCE(a.[CategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%DANZA%'
         AND UPPER(LTRIM(RTRIM(COALESCE(a.[MacroCategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%DANZA%'
         AND UPPER(LTRIM(RTRIM(COALESCE(a.[AbbonamentoDescrizione], N'')))) NOT LIKE N'%DANZA%'`
    )
    const out: CatalogoProdottoAbb[] = []
    const seen = new Set<string>()
    for (const row of r.recordset ?? []) {
      const macro = String((row as { macro?: unknown }).macro ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
      const categoria = String((row as { categoria?: unknown }).categoria ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
      const piano = String((row as { piano?: unknown }).piano ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
      if (!piano && !categoria) continue
      const key = `${macro}|||${categoria}|||${piano}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ macro, categoria, piano: piano || categoria })
    }
    return out.sort((a, b) => a.piano.localeCompare(b.piano, "it"))
  } catch {
    return []
  }
}

export type QueryScadutiExOpts = {
  ambito?: "adulti" | "bambini"
  q?: string
  gruppi?: string[]
  piani?: string[]
  idConsultant?: string
}

/**
 * Ex / scaduti in SQL (ricerca 6 − 7): DataFine prima di asOf (max 12 mesi),
 * e il cliente non ha un abbonamento ancora valido (esclusi tesseramenti/VARIE).
 * Il venditore in anagrafica (IDVenditoreAbbonamento) è la consulente.
 */
export async function queryAbbonamentiScadutiEx(
  asOfKey: string,
  opts?: QueryScadutiExOpts
): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const asOf = String(asOfKey ?? "").trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return []
  const tblA = getAbbonamentiTableName()
  const tblU = defaultTables.clienti
  const etaFrag = sqlUtenteEtaFragment()
  const ambito = opts?.ambito === "bambini" ? "bambini" : opts?.ambito === "adulti" ? "adulti" : undefined
  const ambitoSql = ambito === "bambini" ? whereBambiniListinoScaduti("a") : ambito === "adulti" ? whereAdultiListinoScaduti("a") : ""
  const ambitoSqlValidi = ambito === "bambini" ? whereBambiniListinoScaduti("v") : ambito === "adulti" ? whereAdultiListinoScaduti("v") : ""
  const qSafe = sqlLikeSafe(opts?.q ?? "")
  const gruppi = (opts?.gruppi ?? []).map((x) => sqlLikeSafe(x)).filter(Boolean).slice(0, 200)
  const piani = (opts?.piani ?? []).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 400)

  let extra = `
    AND a.[DataFine] < CAST(@asOf AS DATE)
    AND a.[DataFine] >= DATEADD(year, -1, CAST(@asOf AS DATE))
    AND NOT EXISTS (
      SELECT 1
      FROM [${tblA}] v
      WHERE v.[IDUtente] = a.[IDUtente]
        AND v.[IDUtente] IS NOT NULL
        AND v.[DataInizio] <= CAST(@asOf AS DATE)
        AND v.[DataFine] >= CAST(@asOf AS DATE)
        AND COALESCE(v.[IDMacroCategoria], 0) <> 5
        AND UPPER(LTRIM(RTRIM(COALESCE(v.[CategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%TESSERAMENT%'
        AND UPPER(LTRIM(RTRIM(COALESCE(v.[AbbonamentoDescrizione], N'')))) NOT LIKE N'%TESSERAMENT%'
        ${ambitoSqlValidi}
    )
    AND UPPER(LTRIM(RTRIM(COALESCE(a.[MacroCategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%STAFF%'
    AND UPPER(LTRIM(RTRIM(COALESCE(a.[CategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%STAFF%'
    AND UPPER(LTRIM(RTRIM(COALESCE(a.[AbbonamentoDescrizione], N'')))) NOT LIKE N'%STAFF%'
    AND UPPER(LTRIM(RTRIM(COALESCE(a.[MacroCategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%DANZA%'
    AND UPPER(LTRIM(RTRIM(COALESCE(a.[CategoriaAbbonamentoDescrizione], N'')))) NOT LIKE N'%DANZA%'
    AND UPPER(LTRIM(RTRIM(COALESCE(a.[AbbonamentoDescrizione], N'')))) NOT LIKE N'%DANZA%'
    ${ambitoSql}
  `

  let req = p.request().input("asOf", sql.VarChar(10), asOf)
  const vendorIds = opts?.idConsultant ? parseConsultantIds(opts.idConsultant) : []
  if (vendorIds.length) {
    vendorIds.forEach((id, i) => {
      req = req.input(`vid${i}`, sql.Int, id)
    })
    const inList = vendorIds.map((_, i) => `@vid${i}`).join(", ")
    const viewCfg = getViewVenditeGestionale()
    const colVenditore = String(viewCfg.colId || "IDVenditoreAbbonamento").replace(/[^\w]/g, "") || "IDVenditoreAbbonamento"
    extra += ` AND a.[${colVenditore}] IN (${inList})`
  }
  if (qSafe) {
    req = req.input("q", sql.NVarChar(80), `%${qSafe}%`)
    extra += `
      AND (
        a.[AbbonamentoDescrizione] LIKE @q
        OR a.[CategoriaAbbonamentoDescrizione] LIKE @q
        OR a.[MacroCategoriaAbbonamentoDescrizione] LIKE @q
        OR u.[Cognome] LIKE @q
        OR u.[Nome] LIKE @q
      )`
  }
  if (gruppi.length) {
    const ors: string[] = []
    gruppi.forEach((g, i) => {
      req = req.input(`gruppo${i}`, sql.NVarChar(80), g)
      ors.push(`(
        LTRIM(RTRIM(COALESCE(a.[CategoriaAbbonamentoDescrizione], N''))) = @gruppo${i}
        OR LTRIM(RTRIM(COALESCE(a.[MacroCategoriaAbbonamentoDescrizione], N''))) = @gruppo${i}
        OR a.[CategoriaAbbonamentoDescrizione] LIKE N'%' + @gruppo${i} + N'%'
        OR a.[MacroCategoriaAbbonamentoDescrizione] LIKE N'%' + @gruppo${i} + N'%'
      )`)
    })
    extra += ` AND (${ors.join(" OR ")})`
  }
  if (piani.length) {
    const ors: string[] = []
    piani.forEach((piano, i) => {
      req = req.input(`piano${i}`, sql.NVarChar(120), piano)
      ors.push(`LTRIM(RTRIM(COALESCE(a.[AbbonamentoDescrizione], N''))) = @piano${i}`)
    })
    extra += ` AND (${ors.join(" OR ")})`
  }

  try {
    const r = await req.query(
      `SELECT a.*, u.Cognome AS ClienteCognome, u.Nome AS ClienteNome, u.Email AS ClienteEmail, u.SMS AS ClienteSms, u.Sesso AS ClienteSesso${etaFrag}
       FROM [${tblA}] a
       LEFT JOIN [${tblU}] u ON u.IDUtente = a.IDUtente
       WHERE 1=1
       ${extra}
       ORDER BY a.[DataFine] DESC, a.[IDIscrizione] DESC`
    )
    return (r.recordset ?? []) as Record<string, unknown>[]
  } catch (e) {
    console.error("[queryAbbonamentiScadutiEx]", e)
    throw e
  }
}

/** Vendite dalla tabella MovimentiVenduto. Con view venditore: join su IDIscrizione, filtro per venditore anagrafica. */
export async function queryMovimentiVenduto(idConsultant?: string): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  if (!idConsultant) {
    const r = await p.request().query(`SELECT * FROM [${defaultTables.movimentiVenduto}]`)
    return (r.recordset ?? []) as Record<string, unknown>[]
  }
  const viewCfg = getViewVenditoreAbbonamento()
  if (viewCfg) {
    const ids = parseConsultantIds(idConsultant)
    if (ids.length > 0) {
      try {
        const idParams = ids.map((_, i) => `@id${i}`).join(", ")
        const idWhere = ids.length === 1 ? `R.[${viewCfg.colId}] = @id0` : `R.[${viewCfg.colId}] IN (${idParams})`
        let req = p.request()
        ids.forEach((id, i) => { req = req.input(`id${i}`, sql.Int, id) })
        const r = await req.query(
          `SELECT M.* FROM [${defaultTables.movimentiVenduto}] M
           INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = M.[IDIscrizione]
           WHERE ${idWhere}`
        )
        return (r.recordset ?? []) as Record<string, unknown>[]
      } catch {
        return []
      }
    }
  }
  const envCol = process.env.GESTIONALE_MOVIMENTI_COL_VENDITORE?.trim()
  const colsToTry = envCol ? [envCol, "IDVenditore"] : ["IDVenditore"]
  const { type, value } = idParamType(idConsultant)
  for (const col of colsToTry) {
    try {
      const req = p.request().input("id", type, value)
      const r = await req.query(`SELECT * FROM [${defaultTables.movimentiVenduto}] WHERE [${col}] = @id`)
      return (r.recordset ?? []) as Record<string, unknown>[]
    } catch {
      // skip
    }
  }
  return []
}

/** Nome view CRM appuntamenti (env o default [dbo].[RVW_CRMUtenti]). */
function getCrmUtentiViewName(): string {
  return process.env.GESTIONALE_VIEW_CRM_UTENTI?.trim() || "[dbo].[RVW_CRMUtenti]"
}

/**
 * Appuntamenti CRM dal gestionale (RVW_CRMUtenti):
 * AppuntamentiCategoriaDescrizione, EsitoDescrizione, CRMDescrizione, AutoreNomeOperatore.
 */
export interface CrmAppuntamentoRow {
  dataAppuntamento: string
  tipoDescrizione: string
  esitoDescrizione: string
  crmDescrizione: string
  /** AppuntamentiCategoriaDescrizione (es. 3. Telefonica). */
  attivitaDescrizione?: string
  /** DestinatarioNomeOperatore nel gestionale (consulente assegnata). */
  consulenteNome?: string
  dataEvasione?: string
  crmId?: string
  nome?: string
  cognome?: string
  telefono?: string
}

let crmColsCache: { view: string; cols: Set<string> } | null = null
async function crmHasCol(view: string, col: string): Promise<boolean> {
  const clean = view.replace(/[\[\]]/g, "")
  if (crmColsCache?.view === clean) return crmColsCache.cols.has(col.toLowerCase())
  try {
    const p = await getPool()
    if (!p) return false
    const r = await p.request().input("obj", sql.NVarChar, clean).query(
      `SELECT LOWER(c.name) AS name
       FROM sys.columns c
       WHERE c.object_id = OBJECT_ID(@obj);`
    )
    const cols = new Set<string>(((r.recordset ?? []) as any[]).map((x) => String(x.name ?? "").toLowerCase()).filter(Boolean))
    crmColsCache = { view: clean, cols }
    return cols.has(col.toLowerCase())
  } catch {
    return false
  }
}

let prenColsCache: { view: string; cols: Set<string> } | null = null
async function prenHasCol(view: string, col: string): Promise<boolean> {
  const clean = qualifySqlObject(view).objectId
  if (prenColsCache?.view === clean) return prenColsCache.cols.has(col.toLowerCase())
  try {
    const p = await getPool()
    if (!p) return false
    const r = await p.request().input("obj", sql.NVarChar, clean).query(
      `SELECT LOWER(c.name) AS name
       FROM sys.columns c
       WHERE c.object_id = OBJECT_ID(@obj);`
    )
    const cols = new Set<string>(((r.recordset ?? []) as any[]).map((x) => String(x.name ?? "").toLowerCase()).filter(Boolean))
    prenColsCache = { view: clean, cols }
    return cols.has(col.toLowerCase())
  } catch {
    return false
  }
}

async function pickFirstPrenCol(view: string, candidates: string[]): Promise<string | null> {
  for (const c of candidates) {
    if (await prenHasCol(view, c)) return c
  }
  return null
}

async function prenGetCols(view: string): Promise<string[]> {
  const clean = qualifySqlObject(view).objectId
  if (prenColsCache?.view === clean) return Array.from(prenColsCache.cols.values())
  try {
    const p = await getPool()
    if (!p) return []
    const r = await p.request().input("obj", sql.NVarChar, clean).query(
      `SELECT LOWER(c.name) AS name
       FROM sys.columns c
       WHERE c.object_id = OBJECT_ID(@obj);`
    )
    const cols = new Set<string>(((r.recordset ?? []) as any[]).map((x) => String(x.name ?? "").toLowerCase()).filter(Boolean))
    prenColsCache = { view: clean, cols }
    return Array.from(cols.values())
  } catch {
    return []
  }
}

function pickBestDateCol(colsLower: string[], candidates: string[]): string | null {
  const set = new Set(colsLower)
  // 1) match esatto sui candidates
  for (const c of candidates) {
    if (set.has(c.toLowerCase())) return c
  }
  // 2) fallback: prima colonna che contiene "data" o "giorno"
  const fuzzy = colsLower.find((x) => x.includes("data") || x.includes("giorno"))
  return fuzzy ? fuzzy : null
}

/** Solo colonne «data pagato» (no DataRata / scadenza — evita rate da pagare nei cross). */
function pickPaidDateColStrict(colsLower: string[]): string | null {
  return pickBestDateCol(colsLower, [
    "DataPagato",
    "Data Pagato",
    "DataPagamento",
    "AbbonamentiPagamentiDataPagato",
    "CassaMovimentiDataPagato",
  ])
}

function pickBestNumberCol(colsLower: string[], candidates: string[]): string | null {
  const set = new Set(colsLower)
  for (const c of candidates) {
    if (set.has(c.toLowerCase())) return c
  }
  const fuzzy = colsLower.find((x) => x.includes("importo") || x.includes("totale") || x.includes("ammontare"))
  return fuzzy ?? null
}

function pickBestTextCol(colsLower: string[], candidates: string[]): string | null {
  const set = new Set(colsLower)
  for (const c of candidates) {
    if (set.has(c.toLowerCase())) return c
  }
  const fuzzy = colsLower.find((x) => x.includes("causale") || x.includes("descrizione") || x.includes("note"))
  return fuzzy ?? null
}

function sqlDateEqualsExpr(col: string, param: string): string {
  // Supporta:
  // - datetime/date nativi: CAST(col AS DATE)
  // - varchar in formato ISO: 2026-04-09 (style 23)
  // - varchar in formato IT: 09/04/2026 (style 103)
  // - stringhe con testo + data (es. "giovedì 09/04/2026"): estraiamo la prima occorrenza dd/MM/yyyy
  const c = bracketCol(col)
  const s = `CAST(${c} AS NVARCHAR(256))`
  const p = `CAST(${param} AS DATE)`
  return `
    COALESCE(
      TRY_CONVERT(date, ${c}),
      TRY_CONVERT(date, ${s}, 23),
      TRY_CONVERT(date, ${s}, 103),
      TRY_CONVERT(date, LEFT(${s}, 10), 23),
      TRY_CONVERT(date, LEFT(${s}, 10), 103),
      TRY_CONVERT(
        date,
        SUBSTRING(${s}, NULLIF(PATINDEX('%[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]%', ${s}), 0), 10),
        103
      )
    ) = ${p}
  `
}

function sqlDateEqualsFastExpr(col: string, param: string): string {
  // Percorso veloce: per datetime e date funziona sempre; per stringhe invalide torna NULL senza errori.
  const c = bracketCol(col)
  const p = `CAST(${param} AS DATE)`
  return `TRY_CONVERT(date, ${c}) = ${p}`
}

function sqlDateBetweenFastExpr(col: string, fromParam: string, toParam: string): string {
  const c = bracketCol(col)
  const f = `CAST(${fromParam} AS DATE)`
  const t = `CAST(${toParam} AS DATE)`
  return `TRY_CONVERT(date, ${c}) >= ${f} AND TRY_CONVERT(date, ${c}) <= ${t}`
}

function sqlDateBetweenExpr(col: string, fromParam: string, toParam: string): string {
  const c = bracketCol(col)
  const s = `CAST(${c} AS NVARCHAR(256))`
  const f = `CAST(${fromParam} AS DATE)`
  const t = `CAST(${toParam} AS DATE)`
  const parsed = `
    COALESCE(
      TRY_CONVERT(date, ${c}),
      TRY_CONVERT(date, ${s}, 23),
      TRY_CONVERT(date, ${s}, 103),
      TRY_CONVERT(date, LEFT(${s}, 10), 23),
      TRY_CONVERT(date, LEFT(${s}, 10), 103),
      TRY_CONVERT(
        date,
        SUBSTRING(${s}, NULLIF(PATINDEX('%[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]%', ${s}), 0), 10),
        103
      )
    )
  `
  return `(${parsed}) >= ${f} AND (${parsed}) <= ${t}`
}

function bracketCol(col: string): string {
  // col viene da sys.columns -> preveniamo edge-case con ]
  return `[${col.replace(/]/g, "]]")}]`
}

async function pickBestDateColForView(view: string, candidates: string[]): Promise<string | null> {
  const envForced = (process.env.GESTIONALE_PRENOTAZIONI_COL_DATA ?? "").trim()
  const cols = await prenGetCols(view) // lower-case
  const set = new Set(cols)
  if (envForced && set.has(envForced.toLowerCase())) return envForced

  const isBad = (c: string) => {
    const x = c.toLowerCase()
    if (x.includes("nascita") || x.includes("birth")) return true
    if (x.includes("dataprenot") || x.includes("prenotato")) return true
    if (x.includes("created") || x.includes("creato") || x.includes("creazione") || x.includes("datacreaz")) return true
    if (x.includes("modifica") || x.includes("modified") || x.includes("update") || x.includes("datamodif")) return true
    // Evita colonne che sembrano di sospensioni/periodi abbonamento (non data lezione).
    if (x.includes("sospensione")) return true
    return false
  }
  const boost = (c: string) => {
    const x = c.toLowerCase()
    if (x.includes("datainizioprenotazioneiscrizione")) return 6
    if (x.includes("dataorainizio") || x.includes("orainizio")) return 5
    if (x.includes("datainizio") || x.includes("inizio")) return 4
    if (x.includes("dataorafine") || x.includes("orafine") || x.includes("fine")) return 3
    if (x.includes("lezione") || x.includes("corso") || x.includes("appuntamento")) return 2
    if (x === "data" || x.startsWith("data")) return 1
    return 0
  }

  const existing = candidates
    .map((c) => c.trim())
    .filter(Boolean)
    .filter((c) => set.has(c.toLowerCase()))
    .filter((c) => !isBad(c))

  // Fallback fuzzy: includi colonne che contengono "data" o "ora"
  const fuzzy = cols.filter((c) => (c.includes("data") || c.includes("ora")) && !existing.includes(c) && !isBad(c))
  const toTry = [...new Set([...existing, ...fuzzy])]
    .sort((a, b) => boost(b) - boost(a))
    .slice(0, 12) // evita troppi roundtrip

  const p = await getPool()
  if (!p) return existing[0] ?? fuzzy[0] ?? null

  // Score: quante righe su TOP(50) sono convertibili a date?
  // Usiamo la stessa COALESCE di `sqlDateEqualsExpr` ma senza parametro.
  let best: { col: string; ok: number } | null = null
  for (const col of toTry) {
    try {
      const c = bracketCol(col)
      const vq = qualifySqlObject(view).query
      const r = await p.request().query(
        `SELECT TOP (1)
           SUM(CASE WHEN ${`
             COALESCE(
               TRY_CONVERT(date, ${c}),
               TRY_CONVERT(date, ${c}, 23),
               TRY_CONVERT(date, ${c}, 103),
               TRY_CONVERT(date, LEFT(${c}, 10), 23),
               TRY_CONVERT(date, LEFT(${c}, 10), 103),
               TRY_CONVERT(date, SUBSTRING(${c}, NULLIF(PATINDEX('%[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]%', ${c}), 0), 10), 103)
             )
           `} IS NOT NULL THEN 1 ELSE 0 END) AS ok
         FROM (SELECT TOP (50) ${c} AS v FROM ${vq} WHERE ${c} IS NOT NULL) t;`
      )
      const ok = Number(r.recordset?.[0]?.ok ?? 0) || 0
      if (!best || ok > best.ok) best = { col, ok }
    } catch {
      // ignore
    }
  }

  // Se nessuna colonna è convertibile, prova l'exact "data*" anche se score 0.
  if (!best || best.ok <= 0) {
    const prefer = cols.find((c) => c.startsWith("data") && !isBad(c))
    return prefer ?? existing[0] ?? null
  }
  return best.col
}

export type CassaMovimentoUtenteRow = {
  movimentoId?: string | null
  clienteId: string | null
  nome: string | null
  cognome: string | null
  email: string | null
  sms: string | null
  codiceFiscale?: string | null
  paganteNome?: string | null
  paganteCodiceFiscale?: string | null
  asiTesseraCustom2?: string | null
  tipoServizioDescrizione?: string | null
  causale: string | null
  iscrizioneTotale?: number | null
  importo: number
  dataOperazioneIso: string | null
  // Campi anagrafici utili per precompilare il PDF (best-effort: possono mancare)
  sesso?: string | null
  luogoNascita?: string | null
  dataNascita?: string | null
  professione?: string | null
  indirizzoVia?: string | null
  indirizzoNumero?: string | null
  indirizzoCap?: string | null
  indirizzoCitta?: string | null
  indirizzoProvincia?: string | null
  telefono1?: string | null
  telefono2?: string | null
  documento?: string | null
  primaIscrizione?: string | null
}

export type CassaMovimentiUtentiGroup = {
  key: string
  clienteId: string | null
  nome: string | null
  cognome: string | null
  email: string | null
  sms: string | null
  totalImporto: number
  rows: CassaMovimentoUtenteRow[]
  anagrafica: Omit<CassaMovimentoUtenteRow, "causale" | "importo" | "dataOperazioneIso">
}

export type RicevutaUtenteRiga = {
  rigaId: string | null
  descrizione: string | null
  qta: number
  prezzoUnitario: number
  iva: number | null
  totaleRiga: number
  tipoRiga: string | null
}

export type RicevutaUtenteGroup = {
  ricevutaId: string
  numeroRicevuta: string | null
  dataRicevutaIso: string | null
  cliente: string | null
  cognome: string | null
  nome: string | null
  email: string | null
  sms: string | null
  idUtente: string | null
  idCassaMovimento: string | null
  categoriaDescrizione: string | null
  senzaNominativo: boolean
  tipoPagamento: string | null
  tipoRicevuta: string | null
  annullata: boolean
  noteGenerali: string | null
  operatore: string | null
  azienda: {
    nome: string | null
    indirizzoVia: string | null
    indirizzoCap: string | null
    indirizzoCitta: string | null
    indirizzoPv: string | null
    telefono: string | null
    email: string | null
    piva: string | null
  }
  righe: RicevutaUtenteRiga[]
  totale: number
}

function safeStr(v: unknown): string | null {
  const s = v == null ? "" : String(v)
  const t = s.trim()
  return t ? t : null
}

function rowGet(row: Record<string, unknown>, candidates: string[]): unknown {
  const keys = Object.keys(row)
  const byLower = new Map(keys.map((k) => [k.toLowerCase(), k]))
  for (const c of candidates) {
    const hit = byLower.get(c.toLowerCase())
    if (!hit) continue
    const v = row[hit]
    if (v != null && String(v).trim() !== "") return v
  }
  return undefined
}

function rowGetByPickedCol(row: Record<string, unknown>, pickedCol: string | null): unknown {
  // pickBest*Col può restituire un candidate con casing diverso dal recordset.
  // Usiamo rowGet case-insensitive per risolvere la chiave reale.
  if (!pickedCol) return undefined
  return rowGet(row, [pickedCol])
}

function safeNum(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function toIsoMaybe(v: unknown): string | null {
  if (v == null) return null
  const d = new Date(v as any)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function toIsoDateOnlyMaybe(v: unknown): string | null {
  const iso = toIsoMaybe(v)
  return iso ? iso.slice(0, 10) : null
}

export async function queryCassaMovimentiUtenti(args: {
  asOfIso?: string // YYYY-MM-DD (default: oggi)
  windowMinutes?: number // se impostato, prende solo gli ultimi N minuti
  limit?: number
}): Promise<{
  view: string | null
  dateCol: string | null
  importoCol: string | null
  causaleCol: string | null
  fromIso: string
  toIso: string
  groups: CassaMovimentiUtentiGroup[]
}> {
  const p = await getPool()
  if (!p) {
    return {
      view: null,
      dateCol: null,
      importoCol: null,
      causaleCol: null,
      fromIso: new Date().toISOString(),
      toIso: new Date().toISOString(),
      groups: [],
    }
  }

  const view = await resolveCassaMovimentiViewName()
  const vq = qualifySqlObject(view).query
  const colsLower = await prenGetCols(view) // lower-case

  const tipoServizioCol =
    pickBestTextCol(colsLower, [
      "TipoServizioDescrizione",
      "TipoServizio",
      "TipoServizioDesc",
      "TipoServizioDescr",
      "ServizioDescrizione",
      "TipoDescrizione",
    ]) ?? null
  const dateCol =
    pickBestDateCol(colsLower, [
      "CassaMovimentiDataOperazione",
      "DataOperazione",
      "DataMovimento",
      "CassaMovimentiData",
      "Data",
    ]) ?? null
  const importoCol =
    pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "Importo", "Totale", "Ammontare", "Prezzo"]) ?? null
  const iscrizioneTotaleCol =
    pickBestNumberCol(colsLower, [
      "AbbonamentiIscrizionetotale",
      "AbbonamentiIscrizioneTotale",
      "IscrizioneTotale",
      "TotaleIscrizione",
      "TotaleAbbonamento",
    ]) ?? null
  const causaleCol = pickBestTextCol(colsLower, ["CassaMovimentiCausale", "Causale", "Descrizione", "Note"]) ?? null
  const movimentoIdCol =
    pickBestTextCol(colsLower, [
      "IDCassaMovimenti",
      "IdCassaMovimenti",
      "CassaMovimentiId",
      "IdMovimento",
      "IDMovimento",
      "MovimentoId",
    ]) ?? null

  const useLocal = process.env.GESTIONALE_DATE_LOCALE === "true"
  const now = new Date()
  const parts =
    args.asOfIso && /^\d{4}-\d{2}-\d{2}$/.test(args.asOfIso)
      ? (() => {
          const [y, m, d] = args.asOfIso.split("-").map(Number)
          return { year: y, month: m - 1, day: d }
        })()
      : useLocal
        ? { year: now.getFullYear(), month: now.getMonth(), day: now.getDate() }
        : { year: now.getUTCFullYear(), month: now.getUTCMonth(), day: now.getUTCDate() }
  const start = useLocal
    ? new Date(parts.year, parts.month, parts.day, 0, 0, 0, 0)
    : new Date(Date.UTC(parts.year, parts.month, parts.day, 0, 0, 0))
  const end = useLocal
    ? new Date(parts.year, parts.month, parts.day + 1, 0, 0, 0, 0)
    : new Date(Date.UTC(parts.year, parts.month, parts.day + 1, 0, 0, 0))
  const windowMinutes = args.windowMinutes != null ? Math.max(1, Math.min(24 * 60, Math.floor(args.windowMinutes))) : null
  // Finestra rolling: filtra quali clienti compaiono in lista, non quali righe SQL (stessa cassa = stesso giorno).
  const windowFrom = windowMinutes ? new Date(Date.now() - windowMinutes * 60 * 1000) : null
  const windowTo = windowMinutes ? new Date() : null
  const from = start
  const to = end

  const whereParts: string[] = []
  if (importoCol) {
    whereParts.push(`TRY_CONVERT(float, ${bracketCol(importoCol)}) > 0`)
  }
  if (tipoServizioCol) {
    // Abbonamenti, corsi e campus (campus spesso sotto tipo «Abbonamenti» ma a volte «Campus»)
    whereParts.push(`LOWER(LTRIM(RTRIM(CAST(${bracketCol(tipoServizioCol)} AS NVARCHAR(128))))) IN ('abbonamenti','corsi','campus')`)
  }
  if (dateCol) {
    // best-effort: supporta date/datetime e stringhe comuni (vedi helper usato per prenotazioni)
    whereParts.push(`(${sqlDateEqualsExpr(dateCol, "@giorno")} OR (TRY_CONVERT(datetime, ${bracketCol(dateCol)}) >= @from AND TRY_CONVERT(datetime, ${bracketCol(dateCol)}) < @to))`)
  }
  const where = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : ""
  const top = Math.max(50, Math.min(2000, Math.floor(args.limit ?? 800)))

  const req = p.request()
  req.input("giorno", sql.VarChar(10), `${parts.year}-${String(parts.month + 1).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`)
  req.input("from", sql.DateTime, from)
  req.input("to", sql.DateTime, to)

  const orderBy = dateCol
    ? `ORDER BY TRY_CONVERT(datetime, ${bracketCol(dateCol)}) DESC`
    : ""
  const r = await req.query(`SELECT TOP (${top}) * FROM ${vq} ${where} ${orderBy};`)
  const recordset = (r.recordset ?? []) as Record<string, unknown>[]

  const rowsRaw: CassaMovimentoUtenteRow[] = recordset.map((row) => {
    const clienteId = safeStr(rowGet(row, ["IDUtente", "IdUtente", "idUtente", "ClienteId", "IdCliente", "IDCliente"]))
    const nome = safeStr(rowGet(row, ["Nome", "nome"]))
    const cognome = safeStr(rowGet(row, ["Cognome", "cognome"]))
    const email = safeStr(rowGet(row, ["Email", "email", "E_mail", "E-mail", "Mail", "mail"]))
    const sms = safeStr(rowGet(row, ["SMS", "sms", "Cellulare", "cellulare", "Telefono", "telefono", "Telefono_1", "Telefono1"]))
    const codiceFiscale = safeStr(rowGet(row, ["CodiceFiscale", "Cod_Fisc", "CodFiscale", "CF", "C_F"]))
    const paganteNome = safeStr(rowGet(row, ["PaganteNome", "Pagante", "Pagante_Nome"]))
    const paganteCodiceFiscale = safeStr(rowGet(row, ["PaganteCodiceFiscale", "PaganteCF", "Pagante_CodiceFiscale", "PaganteCod_Fisc"]))
    const asiTesseraCustom2 = safeStr(
      rowGet(row, [
        "Custom2",
        "custom2",
        "AsiTessera",
        "ASI_Tessera",
        "Asi_Tessera",
        "TesseraASI",
        "Tessera_Asi",
        "Asi",
        "ASI",
      ])
    )
    const movimentoId = movimentoIdCol ? safeStr(rowGetByPickedCol(row, movimentoIdCol)) : safeStr(rowGet(row, ["IDCassaMovimenti", "IdMovimento", "IDMovimento", "Id"]))
    const causale = causaleCol ? safeStr(rowGetByPickedCol(row, causaleCol)) : safeStr(rowGet(row, ["CassaMovimentiCausale", "Causale", "Descrizione", "Note"]))
    const importo = importoCol ? safeNum(rowGetByPickedCol(row, importoCol)) : safeNum(rowGet(row, ["CassaMovimentiImporto", "Importo", "Totale", "Ammontare"]))
    const iscrizioneTotale =
      iscrizioneTotaleCol != null
        ? safeNum(rowGetByPickedCol(row, iscrizioneTotaleCol))
        : safeNum(rowGet(row, ["AbbonamentiIscrizionetotale", "AbbonamentiIscrizioneTotale", "IscrizioneTotale", "TotaleIscrizione"]))
    const dataOperazioneIso = dateCol ? toIsoMaybe(rowGetByPickedCol(row, dateCol)) : toIsoMaybe(rowGet(row, ["DataOperazione", "Data", "DataMovimento"]))
    const tipoServizioDescrizione = tipoServizioCol ? safeStr(rowGetByPickedCol(row, tipoServizioCol)) : safeStr(rowGet(row, ["TipoServizioDescrizione", "TipoServizio", "TipoServizioDesc"]))

    return {
      movimentoId,
      clienteId,
      nome,
      cognome,
      email,
      sms,
      codiceFiscale,
      paganteNome,
      paganteCodiceFiscale,
      asiTesseraCustom2,
      tipoServizioDescrizione,
      causale,
      iscrizioneTotale,
      importo,
      dataOperazioneIso,
      sesso: safeStr(rowGet(row, ["Sesso", "sesso"])),
      luogoNascita: safeStr(rowGet(row, ["Luogo_Nascita", "LuogoNascita", "luogoNascita"])),
      dataNascita: toIsoDateOnlyMaybe(rowGet(row, ["Data_Nascita", "DataNascita", "dataNascita"])),
      professione: safeStr(rowGet(row, ["Professione", "professione"])),
      indirizzoVia: safeStr(rowGet(row, ["Indirizzo_Via", "IndirizzoVia", "via"])),
      indirizzoNumero: safeStr(rowGet(row, ["Indirizzo_NumeroCivico", "NumeroCivico", "Indirizzo_N", "IndirizzoNumero", "numero"])),
      indirizzoCap: safeStr(rowGet(row, ["Indirizzo_Cap", "CAP", "cap"])),
      indirizzoCitta: safeStr(rowGet(row, ["Indirizzo_Citta", "Indirizzo_Comune", "Citta", "citta", "comune"])),
      indirizzoProvincia: safeStr(rowGet(row, ["Indirizzo_Pv", "Provincia", "provincia"])),
      telefono1: safeStr(rowGet(row, ["Telefono_1", "Telefono1", "telefono1"])),
      telefono2: safeStr(rowGet(row, ["Telefono_2", "Telefono2", "telefono2"])),
      documento: safeStr(rowGet(row, ["Documento", "documento"])),
      primaIscrizione: toIsoDateOnlyMaybe(rowGet(row, ["Prima_Iscrizione", "PrimaIscrizione", "primaIscrizione"])),
    }
  })

  // Dedup: alcune viste possono restituire righe duplicate quasi-identiche (es. stessa riga ma Custom2 NULL vs valorizzata).
  // A parità di chiave, teniamo la riga "più completa".
  const score = (it: CassaMovimentoUtenteRow): number => {
    let s = 0
    const bump = (v: unknown, w = 1) => {
      if (v == null) return
      const t = String(v).trim()
      if (!t) return
      s += w
    }
    bump(it.movimentoId, 3)
    bump(it.asiTesseraCustom2, 6)
    bump(it.codiceFiscale, 3)
    bump(it.email, 2)
    bump(it.sms, 2)
    bump(it.indirizzoVia, 1)
    bump(it.indirizzoCap, 1)
    bump(it.indirizzoCitta, 1)
    bump(it.documento, 1)
    bump(it.dataNascita, 1)
    bump(it.luogoNascita, 1)
    // numeric presence
    if (Number(it.iscrizioneTotale ?? 0) > 0) s += 2
    if (Number(it.importo ?? 0) > 0) s += 1
    return s
  }

  const cassaMovimentoDedupKey = (it: CassaMovimentoUtenteRow): string => {
    const mid = (it.movimentoId ?? "").trim()
    const cid = (it.clienteId ?? "").trim()
    const tail = `${Number(it.importo ?? 0).toFixed(2)}|${(it.causale ?? "").trim()}|${it.dataOperazioneIso ?? ""}`
    // RVW a volte espone IdUtente come "Id": non usarlo da solo o collassa più righe cassa.
    if (mid && mid !== cid) return `m:${mid}|${tail}`
    return `${cid}|${tail}`
  }

  const bestByKey = new Map<string, CassaMovimentoUtenteRow>()
  for (const it of rowsRaw) {
    const k = cassaMovimentoDedupKey(it)
    const prev = bestByKey.get(k)
    if (!prev || score(it) > score(prev)) bestByKey.set(k, it)
  }
  const rows: CassaMovimentoUtenteRow[] = Array.from(bestByKey.values())

  const groupsMap = new Map<string, CassaMovimentiUtentiGroup>()
  for (const it of rows) {
    const key = `${(it.cognome ?? "").trim().toLowerCase()}|${(it.nome ?? "").trim().toLowerCase()}|${(it.clienteId ?? "").trim()}`
    const existing = groupsMap.get(key)
    if (!existing) {
      const { causale, importo, dataOperazioneIso, ...anagrafica } = it
      groupsMap.set(key, {
        key,
        clienteId: it.clienteId,
        nome: it.nome,
        cognome: it.cognome,
        email: it.email,
        sms: it.sms,
        totalImporto: it.importo,
        rows: [it],
        anagrafica,
      })
      continue
    }
    existing.totalImporto += it.importo
    existing.rows.push(it)
    // best-effort: riempi campi mancanti con i più completi
    if (!existing.email && it.email) existing.email = it.email
    if (!existing.sms && it.sms) existing.sms = it.sms
    if (!existing.nome && it.nome) existing.nome = it.nome
    if (!existing.cognome && it.cognome) existing.cognome = it.cognome
    for (const k of Object.keys(existing.anagrafica) as (keyof typeof existing.anagrafica)[]) {
      if ((existing.anagrafica as any)[k] == null && (it as any)[k] != null) (existing.anagrafica as any)[k] = (it as any)[k]
    }
  }

  const rowTimeMs = (iso: string | null | undefined): number | null => {
    if (!iso) return null
    const t = new Date(iso).getTime()
    return Number.isNaN(t) ? null : t
  }

  let groups = Array.from(groupsMap.values())
    .map((g) => ({
      ...g,
      rows: g.rows.slice().sort((a, b) => String(b.dataOperazioneIso ?? "").localeCompare(String(a.dataOperazioneIso ?? ""))),
    }))
    .sort((a, b) => (b.totalImporto || 0) - (a.totalImporto || 0))

  if (windowMinutes && windowFrom && windowTo) {
    groups = groups
      .filter((g) => {
        const times = g.rows.map((r) => rowTimeMs(r.dataOperazioneIso)).filter((t): t is number => t != null)
        if (!times.length) return false
        const newest = Math.max(...times)
        return newest >= windowFrom.getTime() && newest <= windowTo.getTime()
      })
      .map((g) => {
        const rows = g.rows
        return {
          ...g,
          rows,
          totalImporto: rows.reduce((acc, r) => acc + Number(r.importo ?? 0), 0),
        }
      })
  }

  return {
    view,
    dateCol,
    importoCol,
    causaleCol,
    fromIso: (windowFrom ?? from).toISOString(),
    toIso: (windowTo ?? to).toISOString(),
    groups,
  }
}

function isRicevutaAnnullata(v: unknown): boolean {
  if (v == null) return false
  const s = String(v).trim().toUpperCase()
  if (!s) return false
  if (s === "0" || s === "N" || s === "NO" || s === "FALSE") return false
  if (s === "1" || s === "S" || s === "SI" || s === "YES" || s === "TRUE") return true
  const n = Number(v)
  return Number.isFinite(n) && n !== 0
}

function ricevutaRowKey(row: Record<string, unknown>): string | null {
  const idRicevuta = safeStr(rowGet(row, ["IDRicevuta", "IdRicevuta", "idRicevuta"]))
  if (idRicevuta) return idRicevuta
  const idMov = safeStr(rowGet(row, ["IDCassaMovimento", "IdCassaMovimento", "idCassaMovimento"]))
  const numero = safeStr(rowGet(row, ["NumeroRicevuta", "numeroRicevuta"]))
  const data = toIsoMaybe(rowGet(row, ["DataRicevuta", "dataRicevuta", "Data", "DataOperazione"])) ?? ""
  const riga = safeStr(rowGet(row, ["IDRicevuteRiga", "IdRicevuteRiga", "idRicevuteRiga"]))
  if (idMov) return `mov:${idMov}`
  if (numero) return `num:${numero}|${data.slice(0, 10)}`
  if (riga) return `riga:${riga}`
  return null
}

function isRicevutaSenzaNominativo(parts: {
  cliente: string | null
  cognome: string | null
  nome: string | null
  idUtente: string | null
}): boolean {
  if (parts.idUtente) return false
  return !(parts.cliente ?? "").trim() && !(parts.cognome ?? "").trim() && !(parts.nome ?? "").trim()
}

function mapRicevuteUtentiRecordset(recordset: Record<string, unknown>[]): RicevutaUtenteGroup[] {
  const byId = new Map<string, RicevutaUtenteGroup>()
  for (const row of recordset) {
    if (isRicevutaAnnullata(rowGet(row, ["Annullata", "annullata"]))) continue
    const ricevutaId = ricevutaRowKey(row)
    if (!ricevutaId) continue
    const qta = safeNum(rowGet(row, ["Qta", "qta", "Quantita"])) || 1
    const prezzoUnitario = safeNum(rowGet(row, ["PrezzoUnitario", "prezzoUnitario"])) || 0
    const totaleCalc = qta * prezzoUnitario
    const totaleRiga =
      safeNum(rowGet(row, ["TotaleRiga", "totaleRiga"])) ||
      totaleCalc ||
      prezzoUnitario
    const riga: RicevutaUtenteRiga = {
      rigaId: safeStr(rowGet(row, ["IDRicevuteRiga", "IdRicevuteRiga", "idRicevuteRiga"])),
      descrizione: safeStr(rowGet(row, ["Descrizione", "descrizione"])),
      qta,
      prezzoUnitario,
      iva: safeNum(rowGet(row, ["IVA", "Iva", "iva"])),
      totaleRiga,
      tipoRiga: safeStr(rowGet(row, ["RicevuteRigaTipo", "TipoRiga", "tipoRiga"])),
    }
    let g = byId.get(ricevutaId)
    if (!g) {
      const cliente = safeStr(rowGet(row, ["Cliente", "cliente"]))
      const cognome = safeStr(rowGet(row, ["Cognome", "cognome"]))
      const nome = safeStr(rowGet(row, ["Nome", "nome"]))
      const idUtente = safeStr(rowGet(row, ["IDUtente", "IdUtente", "idUtente"]))
      g = {
        ricevutaId,
        numeroRicevuta: safeStr(rowGet(row, ["NumeroRicevuta", "numeroRicevuta"])),
        dataRicevutaIso: toIsoMaybe(rowGet(row, ["DataRicevuta", "dataRicevuta", "Data", "DataOperazione"])),
        cliente,
        cognome,
        nome,
        email: safeStr(rowGet(row, ["Email", "email", "E_mail", "Mail"])),
        sms: safeStr(rowGet(row, ["SMS", "sms", "Cellulare", "cellulare", "Telefono_1", "Telefono1"])),
        idUtente,
        idCassaMovimento: safeStr(rowGet(row, ["IDCassaMovimento", "IdCassaMovimento", "idCassaMovimento"])),
        categoriaDescrizione: safeStr(
          rowGet(row, ["CategoriaDescrizione", "categoriaDescrizione", "CentriRicavoCategorieDescrizione"])
        ),
        senzaNominativo: isRicevutaSenzaNominativo({ cliente, cognome, nome, idUtente }),
        tipoPagamento: safeStr(rowGet(row, ["TipoPagamento", "tipoPagamento"])),
        tipoRicevuta: safeStr(rowGet(row, ["TipoRicevuta", "tipoRicevuta"])),
        annullata: false,
        noteGenerali: safeStr(rowGet(row, ["NoteGenerali", "noteGenerali", "RicevuteNoteGenerali"])),
        operatore: safeStr(rowGet(row, ["NomeOperatore", "nomeOperatore", "Operatore"])),
        azienda: {
          nome: safeStr(rowGet(row, ["RicevuteAziendeNome", "AziendaNome"])),
          indirizzoVia: safeStr(
            rowGet(row, ["RicevuteAziendeIndirizzo_Via", "RicevuteAziendeIndirizzoVia", "Indirizzo_Via"])
          ),
          indirizzoCap: safeStr(rowGet(row, ["RicevuteAziendeIndirizzo_Cap", "RicevuteAziendeIndirizzoCap"])),
          indirizzoCitta: safeStr(rowGet(row, ["RicevuteAziendeIndirizzo_Citta", "RicevuteAziendeIndirizzoCitta"])),
          indirizzoPv: safeStr(rowGet(row, ["RicevuteAziendeIndirizzo_Pv", "RicevuteAziendeIndirizzoPv"])),
          telefono: safeStr(rowGet(row, ["RicevuteAziendeTelefono", "Telefono"])),
          email: safeStr(rowGet(row, ["RicevuteAziendeEmail", "AziendaEmail"])),
          piva: safeStr(rowGet(row, ["RicevuteAziendePartitaIVA", "RicevuteTestataPIva", "PartitaIVA"])),
        },
        righe: [],
        totale: 0,
      }
      byId.set(ricevutaId, g)
    }
    if (!g.email) g.email = safeStr(rowGet(row, ["Email", "email"]))
    if (!g.sms) g.sms = safeStr(rowGet(row, ["SMS", "sms", "Telefono_1"]))
    g.righe.push(riga)
  }
  return Array.from(byId.values())
    .map((g) => ({
      ...g,
      totale: g.righe.reduce((s, r) => s + Number(r.totaleRiga ?? 0), 0),
    }))
    .sort((a, b) => String(b.dataRicevutaIso ?? "").localeCompare(String(a.dataRicevutaIso ?? "")))
}

export async function queryRicevuteUtenti(args: {
  asOfIso?: string
  windowMinutes?: number
  limit?: number
}): Promise<{
  view: string | null
  dateCol: string | null
  fromIso: string
  toIso: string
  ricevute: RicevutaUtenteGroup[]
}> {
  const empty = {
    view: null as string | null,
    dateCol: null as string | null,
    fromIso: new Date().toISOString(),
    toIso: new Date().toISOString(),
    ricevute: [] as RicevutaUtenteGroup[],
  }
  const p = await getPool()
  if (!p) return empty

  const view = await resolveRicevuteUtentiViewName()
  const vq = qualifySqlObject(view).query
  const colsLower = await prenGetCols(view)
  const dateCol =
    pickBestDateCol(colsLower, ["DataRicevuta", "DataRicevutaOperazione", "DataOperazione", "Data"]) ?? null

  const useLocal = process.env.GESTIONALE_DATE_LOCALE === "true"
  const now = new Date()
  const parts =
    args.asOfIso && /^\d{4}-\d{2}-\d{2}$/.test(args.asOfIso)
      ? (() => {
          const [y, m, d] = args.asOfIso.split("-").map(Number)
          return { year: y, month: m - 1, day: d }
        })()
      : useLocal
        ? { year: now.getFullYear(), month: now.getMonth(), day: now.getDate() }
        : { year: now.getUTCFullYear(), month: now.getUTCMonth(), day: now.getUTCDate() }
  const start = useLocal
    ? new Date(parts.year, parts.month, parts.day, 0, 0, 0, 0)
    : new Date(Date.UTC(parts.year, parts.month, parts.day, 0, 0, 0))
  const end = useLocal
    ? new Date(parts.year, parts.month, parts.day + 1, 0, 0, 0, 0)
    : new Date(Date.UTC(parts.year, parts.month, parts.day + 1, 0, 0, 0))
  const windowMinutes = args.windowMinutes != null ? Math.max(1, Math.min(24 * 60, Math.floor(args.windowMinutes))) : null
  const windowFrom = windowMinutes ? new Date(Date.now() - windowMinutes * 60 * 1000) : null
  const windowTo = windowMinutes ? new Date() : null
  const top = Math.max(50, Math.min(3000, Math.floor(args.limit ?? 1200)))

  const whereParts: string[] = []
  if (dateCol) {
    whereParts.push(
      `(${sqlDateEqualsExpr(dateCol, "@giorno")} OR (TRY_CONVERT(datetime, ${bracketCol(dateCol)}) >= @from AND TRY_CONVERT(datetime, ${bracketCol(dateCol)}) < @to))`
    )
  }
  const where = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : ""
  const orderBy = dateCol ? `ORDER BY TRY_CONVERT(datetime, ${bracketCol(dateCol)}) DESC` : ""

  const req = p.request()
  req.input("giorno", sql.VarChar(10), `${parts.year}-${String(parts.month + 1).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`)
  req.input("from", sql.DateTime, start)
  req.input("to", sql.DateTime, end)
  const r = await req.query(`SELECT TOP (${top}) * FROM ${vq} ${where} ${orderBy};`)
  let ricevute = mapRicevuteUtentiRecordset((r.recordset ?? []) as Record<string, unknown>[])

  if (windowMinutes && windowFrom && windowTo) {
    ricevute = ricevute.filter((rec) => {
      const t = rec.dataRicevutaIso ? new Date(rec.dataRicevutaIso).getTime() : NaN
      return Number.isFinite(t) && t >= windowFrom.getTime() && t <= windowTo.getTime()
    })
  }

  return {
    view,
    dateCol,
    fromIso: (windowFrom ?? start).toISOString(),
    toIso: (windowTo ?? end).toISOString(),
    ricevute,
  }
}

export async function queryRicevutaUtenteById(ricevutaId: string): Promise<RicevutaUtenteGroup | null> {
  const id = String(ricevutaId ?? "").trim()
  if (!id) return null
  const p = await getPool()
  if (!p) return null
  const view = await resolveRicevuteUtentiViewName()
  const vq = qualifySqlObject(view).query

  if (/^\d+$/.test(id)) {
    const r = await p.request().input("id", sql.Int, Number(id)).query(
      `SELECT * FROM ${vq} WHERE TRY_CONVERT(int, [IDRicevuta]) = @id OR TRY_CONVERT(int, [IdRicevuta]) = @id ORDER BY TRY_CONVERT(int, [IDRicevuteRiga]) ASC;`
    )
    const groups = mapRicevuteUtentiRecordset((r.recordset ?? []) as Record<string, unknown>[])
    return groups.find((g) => g.ricevutaId === id) ?? groups[0] ?? null
  }

  if (id.startsWith("mov:")) {
    const movId = id.slice(4)
    const r = await p.request().input("mov", sql.Int, Number(movId)).query(
      `SELECT * FROM ${vq} WHERE TRY_CONVERT(int, [IDCassaMovimento]) = @mov OR TRY_CONVERT(int, [IdCassaMovimento]) = @mov ORDER BY TRY_CONVERT(int, [IDRicevuteRiga]) ASC;`
    )
    const groups = mapRicevuteUtentiRecordset((r.recordset ?? []) as Record<string, unknown>[])
    return groups.find((g) => g.ricevutaId === id) ?? groups[0] ?? null
  }

  return null
}

async function crmPickFirstCol(view: string, candidates: string[]): Promise<string | null> {
  for (const c of candidates) {
    if (await crmHasCol(view, c)) return c
  }
  return null
}

async function crmSelectExtraFragments(view: string): Promise<{ select: string; map: (row: Record<string, unknown>) => Partial<CrmAppuntamentoRow> }> {
  const hasNome = await crmHasCol(view, "Nome")
  const hasCognome = await crmHasCol(view, "Cognome")
  const hasTel = await crmHasCol(view, "Telefono")
  const hasCell = await crmHasCol(view, "Cellulare")
  const hasSms = await crmHasCol(view, "SMS")
  const attivitaCol = await crmPickFirstCol(view, [
    "AppuntamentiCategoriaDescrizione",
    "AppuntamentiCategorieDescrizione",
    "AttivitaDescrizione",
    "Attivita",
    "DescrizioneAttivita",
    "AttivitaDesc",
  ])
  const destCol = await crmPickFirstCol(view, ["DestinatarioNomeOperatore", "Destinatario", "NomeDestinatario"])
  const evasoCol = await crmPickFirstCol(view, ["DataEvasione", "DataEvaso", "EvasoIl", "DataEvasioneStorico"])
  const idCol = await crmPickFirstCol(view, ["IDCRM", "IdCRM", "IDStorico", "IdStorico", "ID"])
  const selectParts: string[] = []
  if (hasNome) selectParts.push("Nome")
  if (hasCognome) selectParts.push("Cognome")
  if (hasTel) selectParts.push("Telefono")
  if (hasCell) selectParts.push("Cellulare")
  if (hasSms) selectParts.push("SMS")
  if (attivitaCol) selectParts.push(attivitaCol)
  if (destCol) selectParts.push(`${destCol} AS ConsulenteNome`)
  if (evasoCol) selectParts.push(`${evasoCol} AS DataEvasione`)
  if (idCol) selectParts.push(`${idCol} AS CrmRowId`)
  const select = selectParts.length ? ", " + selectParts.join(", ") : ""
  const map = (row: Record<string, unknown>) => ({
    nome: row.Nome != null ? String(row.Nome) : undefined,
    cognome: row.Cognome != null ? String(row.Cognome) : undefined,
    telefono: (row.SMS ?? row.Telefono ?? row.Cellulare) != null ? String(row.SMS ?? row.Telefono ?? row.Cellulare) : undefined,
    attivitaDescrizione:
      attivitaCol && row[attivitaCol] != null ? String(row[attivitaCol]) : undefined,
    consulenteNome: row.ConsulenteNome != null ? String(row.ConsulenteNome) : undefined,
    dataEvasione: row.DataEvasione != null ? String(row.DataEvasione) : undefined,
    crmId: row.CrmRowId != null ? String(row.CrmRowId) : undefined,
  })
  return { select, map }
}

async function crmOperatoreMatchSql(view: string): Promise<string> {
  const col =
    (await crmPickFirstCol(view, ["AutoreNomeOperatore", "AutoreNome", "DestinatarioNomeOperatore"])) ??
    "AutoreNomeOperatore"
  return `LOWER(LTRIM(RTRIM(COALESCE(${col}, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N''))))`
}

/** Destinatario CRM = consulente (match parziale: «Ombretta Zenoni» ↔ «Ombretta»). */
async function crmDestinatarioMatchSql(view: string): Promise<string> {
  const col =
    (await crmPickFirstCol(view, ["DestinatarioNomeOperatore", "Destinatario", "NomeDestinatario"])) ??
    "DestinatarioNomeOperatore"
  return `(
    LOWER(LTRIM(RTRIM(COALESCE(${col}, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N''))))
    OR LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N'')))) LIKE LOWER(LTRIM(RTRIM(COALESCE(${col}, N'')))) + N'%'
    OR LOWER(LTRIM(RTRIM(COALESCE(${col}, N'')))) LIKE LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N'')))) + N'%'
    OR CHARINDEX(LOWER(LTRIM(RTRIM(COALESCE(${col}, N'')))), LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N''))))) > 0
    OR CHARINDEX(LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N'')))), LOWER(LTRIM(RTRIM(COALESCE(${col}, N''))))) > 0
  )`
}

/** Evase: filtro su DataEvasione; da fare: su DataAppuntamento (come gestionale storico). */
async function crmTelefonateDateRangeSql(view: string): Promise<string> {
  const evasoCol = await crmPickFirstCol(view, ["DataEvasione", "DataEvaso", "EvasoIl", "DataEvasioneStorico"])
  if (!evasoCol) {
    return `CAST(DataAppuntamento AS DATE) >= CAST(@from AS DATE) AND CAST(DataAppuntamento AS DATE) <= CAST(@to AS DATE)`
  }
  return `(
    (
      ${evasoCol} IS NOT NULL
      AND CAST(${evasoCol} AS DATE) >= CAST(@from AS DATE)
      AND CAST(${evasoCol} AS DATE) <= CAST(@to AS DATE)
    )
    OR (
      ${evasoCol} IS NULL
      AND CAST(DataAppuntamento AS DATE) >= CAST(@from AS DATE)
      AND CAST(DataAppuntamento AS DATE) <= CAST(@to AS DATE)
    )
  )`
}

/** RVW_CRMUtenti: AppuntamentiCategoriaDescrizione = 3. Telefonica */
async function crmTelefonateWhereSql(view: string): Promise<string> {
  const catCol = await crmPickFirstCol(view, [
    "AppuntamentiCategoriaDescrizione",
    "AppuntamentiCategorieDescrizione",
    "AttivitaDescrizione",
    "Attivita",
    "DescrizioneAttivita",
    "AttivitaDesc",
  ])
  if (!catCol) return "1=1"
  return `LOWER(LTRIM(RTRIM(COALESCE(${catCol}, N'')))) LIKE N'%telefonica%'`
}

async function crmSoloDaFareWhereSql(view: string): Promise<string> {
  const evasoCol = await crmPickFirstCol(view, ["DataEvasione", "DataEvaso", "EvasoIl", "DataEvasioneStorico"])
  if (!evasoCol) return "1=1"
  return `${evasoCol} IS NULL`
}

export type CassaMovimentoLite = {
  clienteId: string
  dataOperazioneIso: string | null
  importo: number
  causale: string
}

/** Ritorna movimenti (importo>0) per clienti e range date. */
export async function queryCassaMovimentiLiteByClienteIds(params: {
  from: string // YYYY-MM-DD
  to: string // YYYY-MM-DD
  clienteIds: string[]
}): Promise<CassaMovimentoLite[]> {
  const p = await getPool()
  if (!p) return []
  const view = await resolveCassaMovimentiViewName()
  const vq = qualifySqlObject(view).query
  try {
    const colsLower = await prenGetCols(view)
    const dateCol =
      pickBestDateCol(colsLower, [
        "CassaMovimentiDataOperazione",
        "DataOperazione",
        "DataMovimento",
        "CassaMovimentiData",
        "Data",
        "DataPagamento",
      ]) ?? null
    const importoCol =
      pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "Importo", "Totale", "Ammontare", "Prezzo"]) ?? null
    const clienteIdColText =
      pickBestTextCol(colsLower, ["IDUtente", "IdUtente", "idUtente", "ClienteId", "IdCliente", "IDCliente", "UtenteId"]) ?? null
    const clienteIdColNum =
      pickBestNumberCol(colsLower, ["IDUtente", "IdUtente", "idUtente", "ClienteId", "IdCliente", "IDCliente", "UtenteId"]) ?? null
    const clienteIdCol = clienteIdColText ?? clienteIdColNum
    const causaleCol = pickBestTextCol(colsLower, ["CassaMovimentiCausale", "Causale", "Descrizione", "Note"]) ?? null

    if (!dateCol || !importoCol || !clienteIdCol) return []

    const ids = [...new Set(params.clienteIds.map((s) => String(s ?? "").trim()).filter(Boolean))]
    if (!ids.length) return []
    // Limite prudenziale: se esplode, ricadiamo su query senza filtro (ma qui preferiamo empty).
    if (ids.length > 900) return []

    const req = p.request().input("from", sql.VarChar(10), params.from).input("to", sql.VarChar(10), params.to)
    const inParams: string[] = []
    ids.forEach((id, i) => {
      const key = `id${i}`
      req.input(key, sql.NVarChar(64), id)
      inParams.push(`@${key}`)
    })

    const whereParts: string[] = []
    whereParts.push(`TRY_CONVERT(float, ${bracketCol(importoCol)}) > 0`)
    whereParts.push(`CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) >= CAST(@from AS DATE)`)
    whereParts.push(`CAST(TRY_CONVERT(datetime, ${bracketCol(dateCol)}) AS DATE) <= CAST(@to AS DATE)`)
    whereParts.push(`CAST(${bracketCol(clienteIdCol)} AS NVARCHAR(64)) IN (${inParams.join(",")})`)
    const where = `WHERE ${whereParts.join(" AND ")}`

    const r = await req.query(
      `SELECT
         CAST(${bracketCol(clienteIdCol)} AS NVARCHAR(64)) AS IDUtente,
         ${bracketCol(dateCol)} AS DataOperazione,
         ${bracketCol(importoCol)} AS Importo
         ${causaleCol ? `, ${bracketCol(causaleCol)} AS Causale` : ""}
       FROM ${vq}
       ${where}
       ORDER BY TRY_CONVERT(datetime, ${bracketCol(dateCol)}) ASC;`
    )

    const rows = (r.recordset ?? []) as Record<string, unknown>[]
    return rows.map((row) => ({
      clienteId: row.IDUtente != null ? String(row.IDUtente) : "",
      dataOperazioneIso: toIsoMaybe(row.DataOperazione),
      importo: safeNum(row.Importo),
      causale: row.Causale != null ? String(row.Causale) : "",
    }))
  } catch {
    return []
  }
}

export async function queryCrmAppuntamenti(params: {
  nomeVenditore: string
  cognome: string
  nome: string
  nomeOperatore: string
}): Promise<CrmAppuntamentoRow[]> {
  const p = await getPool()
  if (!p) return []
  const view = getCrmUtentiViewName()
  try {
    const req = p
      .request()
      .input("nomeVenditore", sql.NVarChar, params.nomeVenditore?.trim() ?? "")
      .input("cognome", sql.NVarChar, params.cognome?.trim() ?? "")
      .input("nome", sql.NVarChar, params.nome?.trim() ?? "")
      .input("nomeOperatore", sql.NVarChar, params.nomeOperatore?.trim() ?? "")
    const r = await req.query(
      `SELECT DataAppuntamento, TipoDescrizione, EsitoDescrizione, CRMDescrizione
       FROM ${view}
       WHERE LOWER(LTRIM(RTRIM(COALESCE(NomeVenditore, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@nomeVenditore, N''))))
         AND LOWER(LTRIM(RTRIM(COALESCE(Cognome, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@cognome, N''))))
         AND LOWER(LTRIM(RTRIM(COALESCE(Nome, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@nome, N''))))
         AND LOWER(LTRIM(RTRIM(COALESCE(DestinatarioNomeOperatore, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@nomeOperatore, N''))))
         AND YEAR(DataAppuntamento) = YEAR(GETDATE())
         AND MONTH(DataAppuntamento) = MONTH(GETDATE())
       ORDER BY DataAppuntamento DESC`
    )
    const rows = (r.recordset ?? []) as Record<string, unknown>[]
    return rows.map((row) => ({
      dataAppuntamento: row.DataAppuntamento != null ? String(row.DataAppuntamento) : "",
      tipoDescrizione: row.TipoDescrizione != null ? String(row.TipoDescrizione) : "",
      esitoDescrizione: row.EsitoDescrizione != null ? String(row.EsitoDescrizione) : "",
      crmDescrizione: row.CRMDescrizione != null ? String(row.CRMDescrizione) : "",
    }))
  } catch {
    return []
  }
}

/** Appuntamenti CRM filtrati per cliente (nome/cognome) e range date. */
export async function queryCrmAppuntamentiCliente(params: {
  cognome: string
  nome: string
  from: string // YYYY-MM-DD
  to: string // YYYY-MM-DD
}): Promise<CrmAppuntamentoRow[]> {
  const p = await getPool()
  if (!p) return []
  const view = getCrmUtentiViewName()
  try {
    const extra = await crmSelectExtraFragments(view)
    const req = p
      .request()
      .input("cognome", sql.NVarChar, params.cognome?.trim() ?? "")
      .input("nome", sql.NVarChar, params.nome?.trim() ?? "")
      .input("from", sql.VarChar(10), params.from)
      .input("to", sql.VarChar(10), params.to)
    const r = await req.query(
      `SELECT DataAppuntamento, TipoDescrizione, EsitoDescrizione, CRMDescrizione${extra.select}
       FROM ${view}
       WHERE LOWER(LTRIM(RTRIM(COALESCE(Cognome, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@cognome, N''))))
         AND LOWER(LTRIM(RTRIM(COALESCE(Nome, N'')))) = LOWER(LTRIM(RTRIM(COALESCE(@nome, N''))))
         AND CAST(DataAppuntamento AS DATE) >= CAST(@from AS DATE)
         AND CAST(DataAppuntamento AS DATE) <= CAST(@to AS DATE)
       ORDER BY DataAppuntamento ASC`
    )
    const rows = (r.recordset ?? []) as Record<string, unknown>[]
    return rows.map((row) => ({
      dataAppuntamento: row.DataAppuntamento != null ? String(row.DataAppuntamento) : "",
      tipoDescrizione: row.TipoDescrizione != null ? String(row.TipoDescrizione) : "",
      esitoDescrizione: row.EsitoDescrizione != null ? String(row.EsitoDescrizione) : "",
      crmDescrizione: row.CRMDescrizione != null ? String(row.CRMDescrizione) : "",
      ...extra.map(row),
    }))
  } catch {
    return []
  }
}

/** Appuntamenti CRM per operatore (range date). */
export async function queryCrmAppuntamentiOperatore(params: {
  nomeOperatore: string
  from: string // YYYY-MM-DD
  to: string // YYYY-MM-DD
}): Promise<CrmAppuntamentoRow[]> {
  const p = await getPool()
  if (!p) return []
  const view = getCrmUtentiViewName()
  try {
    const extra = await crmSelectExtraFragments(view)
    const req = p
      .request()
      .input("nomeOperatore", sql.NVarChar, params.nomeOperatore?.trim() ?? "")
      .input("from", sql.VarChar(10), params.from)
      .input("to", sql.VarChar(10), params.to)
    const r = await req.query(
      `SELECT DataAppuntamento, TipoDescrizione, EsitoDescrizione, CRMDescrizione${extra.select}
       FROM ${view}
       WHERE ${await crmOperatoreMatchSql(view)}
         AND CAST(DataAppuntamento AS DATE) >= CAST(@from AS DATE)
         AND CAST(DataAppuntamento AS DATE) <= CAST(@to AS DATE)
       ORDER BY DataAppuntamento ASC`
    )
    const rows = (r.recordset ?? []) as Record<string, unknown>[]
    return rows.map((row) => ({
      dataAppuntamento: row.DataAppuntamento != null ? String(row.DataAppuntamento) : "",
      tipoDescrizione: row.TipoDescrizione != null ? String(row.TipoDescrizione) : "",
      esitoDescrizione: row.EsitoDescrizione != null ? String(row.EsitoDescrizione) : "",
      crmDescrizione: row.CRMDescrizione != null ? String(row.CRMDescrizione) : "",
      ...extra.map(row),
    }))
  } catch {
    return []
  }
}

/** Storico CRM telefonate (3. Telefonica, Destinatario = consulente, range su evasione/appuntamento). */
export async function queryCrmTelefonateOperatore(params: {
  nomeOperatore: string
  from: string
  to: string
  /** Default true: solo righe non ancora evase. */
  soloDaFare?: boolean
}): Promise<CrmAppuntamentoRow[]> {
  const p = await getPool()
  if (!p) return []
  const view = getCrmUtentiViewName()
  try {
    const extra = await crmSelectExtraFragments(view)
    const telefonateWhere = await crmTelefonateWhereSql(view)
    const destinatarioWhere = await crmDestinatarioMatchSql(view)
    const dateRangeWhere = await crmTelefonateDateRangeSql(view)
    const daFareWhere = params.soloDaFare !== false ? await crmSoloDaFareWhereSql(view) : "1=1"
    const req = p
      .request()
      .input("nomeOperatore", sql.NVarChar, params.nomeOperatore?.trim() ?? "")
      .input("from", sql.VarChar(10), params.from)
      .input("to", sql.VarChar(10), params.to)
    const r = await req.query(
      `SELECT DataAppuntamento, TipoDescrizione, EsitoDescrizione, CRMDescrizione${extra.select}
       FROM ${view}
       WHERE ${destinatarioWhere}
         AND ${dateRangeWhere}
         AND ${telefonateWhere}
         AND ${daFareWhere}
       ORDER BY DataAppuntamento ASC`
    )
    const rows = (r.recordset ?? []) as Record<string, unknown>[]
    return rows.map((row) => ({
      dataAppuntamento: row.DataAppuntamento != null ? String(row.DataAppuntamento) : "",
      tipoDescrizione: row.TipoDescrizione != null ? String(row.TipoDescrizione) : "",
      esitoDescrizione: row.EsitoDescrizione != null ? String(row.EsitoDescrizione) : "",
      crmDescrizione: row.CRMDescrizione != null ? String(row.CRMDescrizione) : "",
      ...extra.map(row),
    }))
  } catch {
    return []
  }
}

const COL_DATA = "DataOperazione"
const COL_IMPORTO = "Importo"
const COL_ISCRIZIONE = "IDIscrizione"

/**
 * Colonne su MovimentiVenduto da usare per «chi ha venduto» (il gestionale può usare cassa/operatore).
 * `GESTIONALE_MOVIMENTI_COL_VENDITORE` = primaria (default IDVenditore);
 * `GESTIONALE_MOVIMENTI_COL_VENDITORE_EXTRA` = lista separata da virgola, es. IDOperatore
 */
function colsAttribuzioneVenditaSuMovimento(): string[] {
  const raw = process.env.GESTIONALE_MOVIMENTI_COL_VENDITORE?.trim()
  const prim =
    raw && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw) ? raw : "IDVenditore"
  const extras = (process.env.GESTIONALE_MOVIMENTI_COL_VENDITORE_EXTRA ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s))
  return [...new Set([prim, ...extras])]
}

function sqlMovimentoAttribuitoIdsSuMovimento(idParams: string, alias = "M"): string {
  const orM = colsAttribuzioneVenditaSuMovimento()
    .map((col) => `${alias}.[${col}] IN (${idParams})`)
    .join(" OR ")
  return `(${orM})`
}

/** Estrae IDIscrizione da testo log gestionale «… (IDIscrizione = 12345).» */
function sqlParseIdIscrizioneFromLogDescrizione(descExpr: string): string {
  return `TRY_CONVERT(int, NULLIF(LTRIM(RTRIM(
    SUBSTRING(
      ${descExpr},
      CHARINDEX(N'IDIscrizione =', ${descExpr}) + LEN(N'IDIscrizione ='),
      CASE
        WHEN CHARINDEX(N')', ${descExpr}, CHARINDEX(N'IDIscrizione =', ${descExpr})) >
             CHARINDEX(N'IDIscrizione =', ${descExpr})
        THEN CHARINDEX(N')', ${descExpr}, CHARINDEX(N'IDIscrizione =', ${descExpr}))
             - (CHARINDEX(N'IDIscrizione =', ${descExpr}) + LEN(N'IDIscrizione ='))
        ELSE 0
      END
    )
  )), N''))`
}

/** Cambio tipologia abbonamento nei log: deve comparire «cambiato tipo» (varianti gestionale). */
function sqlWhereLogCambioTipoAbbonamento(descCol: string): string {
  return `(
    ${descCol} LIKE N'%cambiato tipo%'
    OR ${descCol} LIKE N'%cambiato il tipo%'
    OR ${descCol} LIKE N'%tipo abbonamento%cambiato%'
    OR ${descCol} LIKE N'%tipo%Abbonamento%cambiato%'
  )`
}

/** Esclude tesseramenti / ASI+iscrizione dal log (non sono cambi tipologia abbonamento). */
function sqlWhereLogExcludeTesseramentoAsi(descCol: string): string {
  return `
    AND UPPER(${descCol}) NOT LIKE N'%TESSERAMENT%'
    AND NOT (UPPER(${descCol}) LIKE N'%ASI%' AND UPPER(${descCol}) LIKE N'%ISCRIZIONE%')
  `
}

/** Eventi cross nel log: solo cambio tipo abbonamento (+ opz. Cross selling CRM via env). */
function sqlWhereLogCrossEvent(descCol: string): string {
  const includeCrossSelling =
    (process.env.GESTIONALE_VENDITE_CROSS_INCLUDE_CROSS_SELLING ?? "false").toLowerCase() === "true"
  const crossSelling = includeCrossSelling
    ? ` OR ${descCol} LIKE N'%Cross selling%'
    OR ${descCol} LIKE N'%CROSS SELLING%'
    OR ${descCol} LIKE N'%Cross Selling%'`
    : ""
  return `(
    ${sqlWhereLogCambioTipoAbbonamento(descCol)}${crossSelling}
  )${sqlWhereLogExcludeTesseramentoAsi(descCol)}`
}

/** Esclude abbonamenti tesseramento / ASI+iscrizione dalla descrizione vista. */
function whereExcludeAsiTesseramentoDescrizione(expr: string): string {
  const u = `UPPER(LTRIM(RTRIM(COALESCE(${expr}, N''))))`
  return `
    AND ${u} NOT LIKE N'%TESSERAMENT%'
    AND NOT (${u} LIKE N'%ASI%' AND ${u} LIKE N'%ISCRIZIONE%')
  `
}

function movimentoTipoOperazioneVenditaList(): string[] {
  // Supporta lista separata da virgola, es. "I,U" per includere anche movimenti di update/cross.
  const raw = (process.env.GESTIONALE_MOVIMENTI_TIPO_OPERAZIONE_VENDITA ?? "I").trim()
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9_]+$/.test(s))
  return parts.length ? parts : ["I"]
}
function movimentoTipoServizioVendita(): string | null {
  const raw = (process.env.GESTIONALE_MOVIMENTI_TIPO_SERVIZIO_VENDITA ?? "").trim()
  if (!raw) return null
  return /^[A-Za-z0-9_]+$/.test(raw) ? raw : null
}

/** Stessi filtri TipoOperazione (e opz. TipoServizio) usati in Temp_Stampe per il report per iscrizione. */
function sqlWhereTipoOperazioneMovimentoVendita(alias: string): string {
  const tipoOps = movimentoTipoOperazioneVenditaList()
  const tipoServ = movimentoTipoServizioVendita()
  let s =
    tipoOps.length === 1
      ? ` AND ${alias}.[TipoOperazione] = '${tipoOps[0]!.replace(/'/g, "''")}'`
      : ` AND ${alias}.[TipoOperazione] IN (${tipoOps.map((t) => `'${t.replace(/'/g, "''")}'`).join(", ")})`
  if (tipoServ) s += ` AND ${alias}.[TipoServizio] = '${tipoServ.replace(/'/g, "''")}'`
  return s
}

/** Colonna vista: durata abbonamento (descrizione), es. «TESSERAMENTO GARE». */
function colAbbonamentoDurataDescrizione(): string {
  const raw = (process.env.GESTIONALE_VIEW_COL_ABBONAMENTO_DURATA_DESC ?? "AbbonamentoDurataDescrizione").trim()
  const cleaned = raw.replace(/[\[\]]/g, "")
  return /^[A-Za-z0-9_]+$/.test(cleaned) ? cleaned : "AbbonamentoDurataDescrizione"
}

/** Esclude righe con durata desc = TESSERAMENTO GARE (oltre alle tuple ID). Disattivabile via env. */
function whereExcludeAbbonamentoDurataTesseramentoGare(alias = "R"): string {
  if ((process.env.GESTIONALE_EXCLUDE_DURATA_TESSERAMENTO_GARE ?? "true").toLowerCase() === "false") return ""
  const c = colAbbonamentoDurataDescrizione()
  return `
    AND UPPER(LTRIM(RTRIM(COALESCE(${alias}.[${c}], N'')))) <> N'TESSERAMENTO GARE'
  `
}

/**
 * Esclude solo combinazioni precise ID dalla vista abbonamenti (es. RVW_AbbonamentiUtenti):
 * - Danza: Macro 4 + Cat 16 + Abb 376 + Durata 4185 (MENSILE 2VS / 2VS)
 * - Tesseramento gare: Macro 5 + Cat 19 + Abb 401 + Durata 5363 (FIN+Iscrizione / TESSERAMENTO GARE)
 */
function whereExcludeAbbonamentiSpecificiIds(alias = "R"): string {
  if ((process.env.GESTIONALE_EXCLUDE_ABBONAMENTI_ID_PAIRS ?? "true").toLowerCase() === "false") return ""
  const useDurata = (process.env.GESTIONALE_EXCLUDE_ABBONAMENTI_ID_USE_DURATA ?? "true").toLowerCase() !== "false"
  const durRaw = (process.env.GESTIONALE_VIEW_COL_ID_DURATA ?? "IDDurata").trim().replace(/[\[\]]/g, "")
  const durCol = /^[A-Za-z_][A-Za-z0-9_]*$/.test(durRaw) ? durRaw : "IDDurata"
  const danzaDur = useDurata
    ? `\n      AND COALESCE(${alias}.[${durCol}], -2147483648) = 4185`
    : ""
  const tessDur = useDurata
    ? `\n      AND COALESCE(${alias}.[${durCol}], -2147483648) = 5363`
    : ""
  return `
    AND NOT (
      COALESCE(${alias}.[IDMacroCategoria], -2147483648) = 4
      AND COALESCE(${alias}.[IDCategoria], -2147483648) = 16
      AND COALESCE(${alias}.[IDAbbonamento], -2147483648) = 376${danzaDur}
    )
    AND NOT (
      COALESCE(${alias}.[IDMacroCategoria], -2147483648) = 5
      AND COALESCE(${alias}.[IDCategoria], -2147483648) = 19
      AND COALESCE(${alias}.[IDAbbonamento], -2147483648) = 401${tessDur}
    )
  `
}

/** Listino adulti spuntato + esclusione cartelle archive (z_FITNESS_old, …). */
function whereAdultiListinoScaduti(alias: string): string {
  const cat = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[CategoriaAbbonamentoDescrizione], N''))))`
  const macro = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[MacroCategoriaAbbonamentoDescrizione], N''))))`
  const abb = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[AbbonamentoDescrizione], N''))))`
  return `
    AND ${macro} NOT LIKE N'Z[_]%' AND ${macro} NOT LIKE N'%FITNESS%OLD%' AND ${cat} NOT LIKE N'%FITNESS%OLD%'
    AND ${abb} NOT LIKE N'%CO-MARKETING%' AND ${abb} NOT LIKE N'%CO MARKETING%' AND ${abb} NOT LIKE N'%TRIATHLON%'
    AND ${abb} NOT LIKE N'%ACQUA OPEN%' AND ${cat} NOT LIKE N'%ACQUA OPEN%'
    AND ${macro} NOT LIKE N'%DANZA%' AND ${cat} NOT LIKE N'%DANZA%' AND ${abb} NOT LIKE N'%DANZA%'
    AND ${macro} NOT LIKE N'%STAFF%' AND ${cat} NOT LIKE N'%STAFF%'
    AND ${macro} NOT LIKE N'%EVENTI%' AND ${macro} NOT LIKE N'%VARIE%' AND ${macro} NOT LIKE N'%PROMOZION%'
    AND ${cat} NOT LIKE N'%INVITO%' AND ${cat} NOT LIKE N'%TESSERAMENT%'
    AND ${cat} NOT LIKE N'%BEACTIVE%' AND ${cat} NOT LIKE N'%GYMPAY%'
    AND ${cat} NOT LIKE N'%PERSONAL TRAINER%' AND ${abb} NOT LIKE N'%PERSONAL TRAINER%'
    AND ${cat} NOT LIKE N'%MAMME FIT%' AND ${cat} NOT LIKE N'%PISCINA ESTERNA%' AND ${cat} NOT LIKE N'%ESTATE%'
    AND ${cat} NOT LIKE N'%ACQUATIC%' AND ${abb} NOT LIKE N'%ACQUATIC%'
    AND ${cat} NOT LIKE N'%CAMPUS%' AND ${cat} NOT LIKE N'%JUJITSU%' AND ${cat} NOT LIKE N'%GESTANTI%'
    AND ${cat} NOT LIKE N'%POLE DANCE%' AND ${cat} NOT LIKE N'%PERCORSO SPA%' AND ${abb} NOT LIKE N'%PERCORSO SPA%'
    AND ${cat} NOT LIKE N'%BAMBIN%' AND ${abb} NOT LIKE N'%BAMBIN%'
    AND (
      ${macro} LIKE N'%GOLD%'
      OR ${macro} LIKE N'%RINNOVI%'
      OR ${macro} LIKE N'%RINNOVO AUTOMATIC%'
      OR (${cat} LIKE N'%GYM%' AND ${cat} NOT LIKE N'%GYMPAY%')
      OR ${cat} LIKE N'%NUOTO LIBERO%' OR ${abb} LIKE N'%NUOTO LIBERO%'
      OR ${cat} LIKE N'%PACCHETTI CORSI%' OR ${abb} LIKE N'%PACCHETTI CORSI%'
      OR ((${cat} LIKE N'%SCUOLA NUOTO%' OR ${abb} LIKE N'%SCUOLA NUOTO%') AND (${cat} LIKE N'%ADULT%' OR ${abb} LIKE N'%ADULT%'))
      OR (${cat} LIKE N'%ROSSI%' AND ${cat} LIKE N'%ORARIO LIBERO%')
      OR (${cat} LIKE N'%VERDI%' AND ${cat} LIKE N'%ORARIO RIDOTTO%')
      OR ${cat} LIKE N'%AGONISMO MASTER%' OR ${abb} LIKE N'%AGONISMO MASTER%'
      OR ${cat} LIKE N'%PRIVATE ADULTI%' OR ${abb} LIKE N'%PRIVATE ADULTI%'
      OR ${cat} LIKE N'%OPEN%' OR (${abb} LIKE N'%OPEN%' AND ${abb} NOT LIKE N'%ACQUA OPEN%')
      OR ${cat} LIKE N'%SMILE%' OR ${abb} LIKE N'%SMILE%'
    )
  `
}

/** Scaduti bambini: solo cartelle spuntate (niente FITNESS_old, abbigliamento, tesseramenti). */
function whereBambiniListinoScaduti(alias: string): string {
  const cat = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[CategoriaAbbonamentoDescrizione], N''))))`
  const macro = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[MacroCategoriaAbbonamentoDescrizione], N''))))`
  const abb = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[AbbonamentoDescrizione], N''))))`
  return `
    AND ${macro} NOT LIKE N'Z[_]%' AND ${macro} NOT LIKE N'%FITNESS%OLD%' AND ${cat} NOT LIKE N'%FITNESS%OLD%'
    AND ${cat} NOT LIKE N'%TESSERAMENT%' AND ${abb} NOT LIKE N'%TESSERAMENT%' AND ${macro} NOT LIKE N'%TESSERAMENT%'
    AND ${cat} NOT LIKE N'%ABBIGLIAMENTO%' AND ${abb} NOT LIKE N'%ABBIGLIAMENTO%'
    AND ${cat} NOT LIKE N'%CAMPUS%' AND ${cat} NOT LIKE N'%JUJITSU%' AND ${cat} NOT LIKE N'%GESTANTI%'
    AND ${cat} NOT LIKE N'%COMPLEANN%' AND ${abb} NOT LIKE N'%COMPLEANN%'
    AND ${abb} NOT LIKE N'%ACCONTO%' AND ${abb} NOT LIKE N'%PREVENDITA%'
    AND ${cat} NOT LIKE N'%ESTIVA%' AND ${abb} NOT LIKE N'%ESTIVA%'
    AND ${cat} NOT LIKE N'%MASTER%' AND ${abb} NOT LIKE N'%MASTER%'
    AND ${cat} NOT LIKE N'%DANZA%' AND ${macro} NOT LIKE N'%DANZA%' AND ${abb} NOT LIKE N'%DANZA%'
    AND ${cat} <> N'AQ' AND ${abb} <> N'AQ'
    AND (
      ${cat} LIKE N'%ACQUATICIT%' OR ${abb} LIKE N'%ACQUATICIT%'
      OR ${cat} LIKE N'%AGONISMO CATEGORIE%' OR ${abb} LIKE N'%AGONISMO CATEGORIE%'
      OR (
        (${cat} LIKE N'%AGONISMO%' OR ${abb} LIKE N'%AGONISMO%')
        AND ${cat} NOT LIKE N'%ABBIGLIAMENTO%' AND ${abb} NOT LIKE N'%ABBIGLIAMENTO%'
        AND ${cat} NOT LIKE N'%MASTER%' AND ${abb} NOT LIKE N'%MASTER%'
      )
      OR ${cat} LIKE N'%PRIVATE BAMBINI%' OR ${abb} LIKE N'%PRIVATE BAMBINI%'
      OR (
        (${cat} LIKE N'%BAMBIN%' OR ${abb} LIKE N'%BAMBIN%'
          OR ((${cat} LIKE N'%SCUOLA%' AND ${cat} LIKE N'%NUOT%') OR (${abb} LIKE N'%SCUOLA%' AND ${abb} LIKE N'%NUOT%')))
        AND ${cat} NOT LIKE N'%ADULT%' AND ${abb} NOT LIKE N'%ADULT%'
      )
    )
  `
}

/** Adulti vs bambini: solo tipo abbonamento/categoria, mai l'età anagrafica. */
export type AndamentoAmbito = "adulti" | "bambini"

function whereAndamentoAmbito(alias: string, ambito: AndamentoAmbito): string {
  const cat = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[CategoriaAbbonamentoDescrizione], ${alias}.[CategoriaDescrizione], N''))))`
  const abbDesc = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[AbbonamentoDescrizione], N''))))`
  const abbDur = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[${colAbbonamentoDurataDescrizione()}], N''))))`
  const like = (needle: string) =>
    `(${cat} LIKE N'%${needle}%' OR ${abbDesc} LIKE N'%${needle}%' OR ${abbDur} LIKE N'%${needle}%')`
  const notAdultMaster = `(
    ${cat} NOT LIKE N'%ADULT%' AND ${abbDesc} NOT LIKE N'%ADULT%'
    AND ${cat} NOT LIKE N'%MASTER%' AND ${abbDesc} NOT LIKE N'%MASTER%'
    AND ${cat} NOT LIKE N'%SENIOR%' AND ${abbDesc} NOT LIKE N'%SENIOR%'
  )`
  // Pagina adulti: esclusione larga. Gestanti restano negli adulti (gravidanza).
  const isBambiniBroad = `(
    ${like("ACQUATIC")}
    OR ${like("BAMBIN")}
    OR (${like("AGONISM")} AND ${notAdultMaster})
    OR (
      ((${cat} LIKE N'%SCUOLA%' AND ${cat} LIKE N'%NUOT%') OR (${abbDesc} LIKE N'%SCUOLA%' AND ${abbDesc} LIKE N'%NUOT%'))
      AND ${notAdultMaster}
    )
    OR (${like("PRIVATE")} AND ${notAdultMaster})
    OR ${like("ASI")}
  )`
  // Listino gestionale bambini: Acquaticità, private bambini, Scuola nuoto, ASI Sc/AQ/Rin.
  // Agonismo categorie: NON dal venduto (pagano a rate → movimenti di cassa/pagamenti).
    const isAsiBambini = `(
    ((${abbDesc} LIKE N'%ASI%' AND ${cat} NOT LIKE N'%STAFF%' AND ${abbDesc} NOT LIKE N'%STAFF%'
      AND ${cat} NOT LIKE N'%DANZA%' AND ${abbDesc} NOT LIKE N'%DANZA%')
      OR (${abbDesc} LIKE N'%FIN%' AND ${abbDesc} LIKE N'%ISCRIZIONE%'
        AND ${cat} NOT LIKE N'%STAFF%' AND ${abbDesc} NOT LIKE N'%STAFF%'
        AND ${cat} NOT LIKE N'%DANZA%' AND ${abbDesc} NOT LIKE N'%DANZA%')
      OR ${abbDesc} LIKE N'%QUOTA ASSOCIATIVA%')
  )`
  const isBambiniListino = `(
    ${like("ACQUATIC")}
    OR ${like("BAMBIN")}
    OR (
      ((${cat} LIKE N'%SCUOLA%' AND ${cat} LIKE N'%NUOT%') OR (${abbDesc} LIKE N'%SCUOLA%' AND ${abbDesc} LIKE N'%NUOT%'))
      AND ${notAdultMaster}
    )
    OR (${like("PRIVATE")} AND ${notAdultMaster} AND NOT ${like("ADULT")})
    OR ${isAsiBambini}
    OR ${like("BADGE")}
    OR ${like("MERCHAND")}
    OR ${like("BRACCIALE")}
  )
  AND ${cat} NOT LIKE N'%JUJITSU%' AND ${abbDesc} NOT LIKE N'%JUJITSU%'
  AND ${cat} NOT LIKE N'%CAMPUS%' AND ${abbDesc} NOT LIKE N'%CAMPUS%'
  AND ${cat} NOT LIKE N'%MASTER%' AND ${abbDesc} NOT LIKE N'%MASTER%'
  AND ${cat} NOT LIKE N'%ABBIGLIAMENTO%' AND ${abbDesc} NOT LIKE N'%ABBIGLIAMENTO%'`
  if (ambito === "bambini") return `\n      AND ${isBambiniListino}`
  return `\n      AND NOT ${isBambiniBroad}`
}

function whereEsclusioniVenditeView(alias = "R"): string {
  const cat = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[CategoriaAbbonamentoDescrizione], ${alias}.[CategoriaDescrizione], ''))))`
  const macro = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[MacroCategoriaAbbonamentoDescrizione], ''))))`
  const catNorm = `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${cat}, '.', ''), ' ', ''), '-', ''), '_', ''), '+', '')`
  const macroNorm = `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${macro}, '.', ''), ' ', ''), '-', ''), '_', ''), '+', '')`
  return `
    AND ${cat} <> 'DANZA ADULTI'
    AND NOT (
      ${catNorm} LIKE '%UISP%1GIORNO%' AND (${catNorm} LIKE '%GARE%' OR ${catNorm} LIKE '%TRASFERTA%' OR ${catNorm} LIKE '%RIMBORSO%')
    )
    AND NOT (
      ${macroNorm} LIKE '%FIN%' AND ${catNorm} LIKE '%ISCRIZIONE%1GIORNO%' AND (${catNorm} LIKE '%GARE%' OR ${catNorm} LIKE '%TRASFERTA%' OR ${catNorm} LIKE '%RIMBORSO%')
    )
    ${whereExcludeDanzaEOperatoreArte(alias)}
    ${whereExcludeAbbonamentoDurataTesseramentoGare(alias)}
    ${whereExcludeAbbonamentiSpecificiIds(alias)}
  `
}

type DanzaOpExcludeSpec = {
  catCols: string[]
  abbCols: string[]
  macroCols: string[]
  opCol: string | null
}

const EMPTY_DANZA_OP_SPEC: DanzaOpExcludeSpec = { catCols: [], abbCols: [], macroCols: [], opCol: null }

let danzaOpExcludeSpec: DanzaOpExcludeSpec | null = null
let danzaOpExcludePromise: Promise<DanzaOpExcludeSpec> | null = null

function isSafeSqlIdent(s: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)
}

function pickSafeAbbCols(cols: Set<string>, logicals: string[]): string[] {
  const out: string[] = []
  for (const logical of logicals) {
    const actual = pickAbbColumnActual(cols, logical)
    if (actual && isSafeSqlIdent(actual)) out.push(actual)
  }
  return out
}

/** Colonne reali della view vendite (NomeOperatore non esiste: l'operatore è NomeOperatoreAbbonamento). */
async function resolveDanzaOpExcludeSpec(): Promise<DanzaOpExcludeSpec> {
  if (danzaOpExcludeSpec) return danzaOpExcludeSpec
  if (!danzaOpExcludePromise) {
    danzaOpExcludePromise = (async () => {
      const p = await getPool()
      const viewCfg = getViewVenditeGestionale()
      const cols = p ? await fetchSqlColumnSetForObject(p, viewCfg.view) : new Set<string>()
      const opCol =
        pickSafeAbbCols(cols, [
          "NomeOperatoreAbbonamento",
          "NomeOperatore",
          "OperatoreNome",
          "NomeOperatoreIscrizione",
          "AbbonamentiNomeOperatore",
          "Operatore",
        ])[0] ?? null
      const spec: DanzaOpExcludeSpec = {
        catCols: pickSafeAbbCols(cols, ["CategoriaAbbonamentoDescrizione", "CategoriaDescrizione"]),
        abbCols: pickSafeAbbCols(cols, ["AbbonamentoDescrizione", colAbbonamentoDurataDescrizione()]),
        macroCols: pickSafeAbbCols(cols, ["MacroCategoriaAbbonamentoDescrizione", "MacroCategoriaDescrizione"]),
        opCol,
      }
      danzaOpExcludeSpec = spec
      return spec
    })().catch((err) => {
      danzaOpExcludePromise = null
      throw err
    })
  }
  return danzaOpExcludePromise
}

function sqlNotLikeNeedle(alias: string, col: string, needle: string): string {
  return `AND UPPER(LTRIM(RTRIM(COALESCE(${alias}.[${col}], N'')))) NOT LIKE N'${needle}'`
}

/** Quote danza, iscrizione arte danza, e vendite con operatore Centro Arte Danza. */
function whereExcludeDanzaEOperatoreArte(alias = "R"): string {
  const spec = danzaOpExcludeSpec ?? EMPTY_DANZA_OP_SPEC
  const parts: string[] = []
  for (const c of spec.catCols) parts.push(sqlNotLikeNeedle(alias, c, "%DANZA%"))
  for (const c of spec.abbCols) parts.push(sqlNotLikeNeedle(alias, c, "%DANZA%"))
  for (const c of spec.macroCols) parts.push(sqlNotLikeNeedle(alias, c, "%DANZA%"))
  if (spec.opCol) {
    parts.push(sqlNotLikeNeedle(alias, spec.opCol, "%ARTE DANZA%"))
    parts.push(sqlNotLikeNeedle(alias, spec.opCol, "%CENTRO ARTE%"))
  }
  return parts.length ? `\n    ${parts.join("\n    ")}` : ""
}

/** Agonismo squadre/categorie (non Master/Adulti/Senior): l’Analisi adulti delle consulenti non lo include. */
function whereExcludeAgonismoCategorieNonMaster(alias: string): string {
  const cat = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[CategoriaAbbonamentoDescrizione], ${alias}.[CategoriaDescrizione], N''))))`
  const abb = `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[AbbonamentoDescrizione], N''))))`
  return `
    AND NOT (
      (${cat} LIKE N'%AGONISM%' OR ${abb} LIKE N'%AGONISM%')
      AND ${cat} NOT LIKE N'%ADULT%' AND ${abb} NOT LIKE N'%ADULT%'
      AND ${cat} NOT LIKE N'%MASTER%' AND ${abb} NOT LIKE N'%MASTER%'
      AND ${cat} NOT LIKE N'%SENIOR%' AND ${abb} NOT LIKE N'%SENIOR%'
    )
  `
}

/** Filtri Analisi abbonamenti adulti (danza prodotti/clienti/arte, campus, tess. gare, agonismo categorie). */
function whereAndamentoAdultiAnalisiView(alias: string, categoriaExpr: string): string {
  return `
    AND UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) <> 'DANZA ADULTI'
    AND UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) NOT LIKE N'%CAMPUS%'
    ${whereExcludeDanzaEOperatoreArte(alias)}
    ${whereExcludeAbbonamentoDurataTesseramentoGare(alias)}
    ${whereExcludeAbbonamentiSpecificiIds(alias)}
    ${whereExcludeAgonismoCategorieNonMaster(alias)}
  `
}

function whereExcludeUispTesseramenti(alias = "R", categoriaExpr?: string): string {
  const cat = categoriaExpr
    ? `UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, ''))))`
    : `UPPER(LTRIM(RTRIM(COALESCE(${alias}.[CategoriaAbbonamentoDescrizione], ${alias}.[CategoriaDescrizione], ''))))`
  // Normalizza: molti DB salvano "U.I.S.P." o "U I S P" -> togliamo separatori comuni.
  const catNorm = `REPLACE(REPLACE(REPLACE(REPLACE(${cat}, '.', ''), ' ', ''), '-', ''), '_', '')`
  // Solo UISP tesseramenti: non devono influire sui conteggi.
  return `
    AND NOT (
      ${catNorm} LIKE '%UISP%'
    )
  `
}

/** CTE condivisa: iscrizioni con log «cambio tipo abbonamento» nel periodo. */
function sqlCteCrossLogsAndIscrizioni(args: {
  abbView: string
  logViewQuery: string
  legacyAppLogUnion: string
  fromParam: string
  toParam: string
}): string {
  const parseDesc = sqlParseIdIscrizioneFromLogDescrizione
  const av = qualifySqlObject(args.abbView).query
  return `
    LogsFromView AS (
      SELECT
        CAST(L.[DataOperazione] AS DATETIME) AS LogData,
        TRY_CONVERT(int, L.[IDUtente]) AS IDUtente,
        L.[Cognome],
        L.[Nome],
        L.[AppLogDescrizione] AS LogTesto,
        ${parseDesc("L.[AppLogDescrizione]")} AS IDIscrizioneParsed
      FROM ${args.logViewQuery} L
      WHERE CAST(L.[DataOperazione] AS DATE) >= CAST(${args.fromParam} AS DATE)
        AND CAST(L.[DataOperazione] AS DATE) <= CAST(${args.toParam} AS DATE)
        AND ${sqlWhereLogCrossEvent("L.[AppLogDescrizione]")}
      ${args.legacyAppLogUnion}
    ),
    LogsResolved AS (
      SELECT
        V.LogData,
        V.IDUtente,
        COALESCE(V.IDIscrizioneParsed, IdDay.IDIscrizione, Rslv.IDIscrizione) AS IDIscrizione
      FROM LogsFromView V
      OUTER APPLY (
        SELECT TOP 1 ${parseDesc("L2.[AppLogDescrizione]")} AS IDIscrizione
        FROM ${args.logViewQuery} L2
        WHERE V.IDUtente IS NOT NULL
          AND TRY_CONVERT(int, L2.[IDUtente]) = V.IDUtente
          AND CAST(L2.[DataOperazione] AS DATE) = CAST(V.LogData AS DATE)
          AND L2.[AppLogDescrizione] LIKE N'%IDIscrizione =%'
          AND ${parseDesc("L2.[AppLogDescrizione]")} IS NOT NULL
        ORDER BY L2.[DataOperazione] DESC
      ) IdDay
      OUTER APPLY (
        SELECT TOP 1 a.[IDIscrizione] AS IDIscrizione
        FROM ${av} a
        WHERE (
            (V.IDUtente IS NOT NULL AND a.[IDUtente] = V.IDUtente)
            OR (
              (V.IDUtente IS NULL OR LTRIM(RTRIM(CAST(V.IDUtente AS NVARCHAR(64)))) = N'')
              AND UPPER(LTRIM(RTRIM(ISNULL(a.[Cognome], N'')))) = UPPER(LTRIM(RTRIM(ISNULL(V.[Cognome], N''))))
              AND UPPER(LTRIM(RTRIM(ISNULL(a.[Nome], N'')))) = UPPER(LTRIM(RTRIM(ISNULL(V.[Nome], N''))))
            )
          )
        ORDER BY a.[IDIscrizione] DESC
      ) Rslv
      WHERE COALESCE(V.IDIscrizioneParsed, IdDay.IDIscrizione, Rslv.IDIscrizione) IS NOT NULL
    ),
    CrossIscrizioni AS (
      SELECT MIN(LR.IDIscrizione) AS IDIscrizione, MAX(LR.LogData) AS LogData
      FROM LogsResolved LR
      GROUP BY COALESCE(LR.IDUtente, -ABS(LR.IDIscrizione)), CAST(LR.LogData AS DATE)
    )`
}

function sqlUnionLegacyAppLogCross(fromParam: string, toParam: string): string {
  const legacy = (process.env.GESTIONALE_VENDITE_CROSS_LEGACY_APPLOG ?? "false").toLowerCase() === "true"
  if (!legacy) return ""
  const parseDesc = sqlParseIdIscrizioneFromLogDescrizione
  return `
      UNION ALL
      SELECT
        CAST(L.[DataOperazione] AS DATETIME) AS LogData,
        CAST(NULL AS INT) AS IDUtente,
        CAST(NULL AS NVARCHAR(128)) AS Cognome,
        CAST(NULL AS NVARCHAR(128)) AS Nome,
        L.[Descrizione] AS LogTesto,
        ${parseDesc("L.[Descrizione]")} AS IDIscrizioneParsed
      FROM [AppLog] L
      WHERE CAST(L.[DataOperazione] AS DATE) >= CAST(${fromParam} AS DATE)
        AND CAST(L.[DataOperazione] AS DATE) <= CAST(${toParam} AS DATE)
        AND ${sqlWhereLogCrossEvent("L.[Descrizione]")}`
}

type PagamentiCrossSqlParts = {
  pvq: string
  idExpr: string
  importoExpr: string
  paidDateExpr: string
  rataDateExpr: string
}

async function buildSqlCrossExcludeFromVendite(
  _fromParam: "@from" | "@dataInizio",
  _toParam: "@to" | "@dataFine"
): Promise<{ ctePrefix: string; filterOnIscrizioneId: string }> {
  // Non usare più la CTE log sul venduto base (timeout dashboard): il netto cross si calcola con overlap.
  return { ctePrefix: "", filterOnIscrizioneId: "" }
}

/** Minuti max per regole legacy (non più usati in SQL cross). */
function crossCorrezioneMaxMinuti(): number {
  const n = Number(process.env.GESTIONALE_VENDITE_CROSS_CORREZIONE_MINUTES ?? "45")
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 45
}

type CrossSqlBuild = {
  crossCte: string
  attribFilter: string
  ratePagateExpr: string
  rateFutureExpr: string
  tblM: string
  tipoServWhereU: string
  pvq: string
  idExpr: string
  importoExpr: string
  paidDateExpr: string
  fromParam: "@from" | "@dataInizio"
  toParam: "@to" | "@dataFine"
}

async function buildCrossSqlParts(
  fromParam: "@from" | "@dataInizio",
  toParam: "@to" | "@dataFine",
  idConsultant?: string
): Promise<CrossSqlBuild | null> {
  await resolveDanzaOpExcludeSpec()
  const pagParts = await getPagamentiCrossSqlParts()
  if (!pagParts) return null
  const viewCfg = getViewVenditeGestionale()
  const av = qualifySqlObject(viewCfg.view).query
  const lq = qualifySqlObject(getLogUtentiViewName()).query
  const legacyUnion = sqlUnionLegacyAppLogCross(fromParam, toParam)
  const ids = idConsultant ? parseConsultantIds(idConsultant) : []
  const { pvq, idExpr, importoExpr, paidDateExpr } = pagParts
  const exView = whereEsclusioniVenditeView("R") + whereExcludeUispTesseramenti("R")
  const idParams = ids.length > 0 ? ids.map((_, i) => `@id${i}`).join(", ") : ""
  const idWhereR =
    ids.length === 1 ? `R.[${viewCfg.colId}] = @id0` : ids.length > 0 ? `R.[${viewCfg.colId}] IN (${idParams})` : "1=1"
  const attribFilter = ids.length
    ? `AND EXISTS (SELECT 1 FROM ${av} R WHERE R.[${viewCfg.colJoin}] = CI.IDIscrizione AND ${idWhereR} ${exView})`
    : `AND EXISTS (SELECT 1 FROM ${av} R WHERE R.[${viewCfg.colJoin}] = CI.IDIscrizione ${exView})`
  const tblM = defaultTables.movimentiVenduto
  const tipoServ = movimentoTipoServizioVendita()
  const tipoServWhereU = tipoServ ? ` AND M.[TipoServizio] = '${tipoServ.replace(/'/g, "''")}'` : ""
  const ratePagateExpr = `COALESCE(SUM(CASE
    WHEN ${paidDateExpr} IS NOT NULL
      AND CAST(${paidDateExpr} AS DATE) >= CAST(${fromParam} AS DATE)
      AND CAST(${paidDateExpr} AS DATE) <= CAST(${toParam} AS DATE)
    THEN ${importoExpr} ELSE 0 END), 0)`
  const rateFutureExpr = `COALESCE(SUM(CASE WHEN ${paidDateExpr} IS NULL THEN ${importoExpr} ELSE 0 END), 0)`
  return {
    crossCte: sqlCteCrossLogsAndIscrizioni({
      abbView: viewCfg.view,
      logViewQuery: lq,
      legacyAppLogUnion: legacyUnion,
      fromParam,
      toParam,
    }),
    attribFilter,
    ratePagateExpr,
    rateFutureExpr,
    tblM,
    tipoServWhereU,
    pvq,
    idExpr,
    importoExpr,
    paidDateExpr,
    fromParam,
    toParam,
  }
}

function sqlCrossClassificatiCte(parts: CrossSqlBuild): string {
  const {
    tblM,
    tipoServWhereU,
    ratePagateExpr,
    rateFutureExpr,
    pvq,
    idExpr,
    importoExpr,
    paidDateExpr,
    fromParam,
    toParam,
  } = parts
  return `
    CrossFiltrati AS (
      SELECT CI.IDIscrizione, CI.LogData
      FROM CrossIscrizioni CI
      WHERE 1=1 ${parts.attribFilter}
    ),
    PagamentiPerCross AS (
      SELECT
        CF.IDIscrizione,
        CF.LogData,
        ${ratePagateExpr} AS RatePagateMese,
        ${rateFutureExpr} AS RateFuture
      FROM CrossFiltrati CF
      INNER JOIN ${pvq} P ON ${idExpr} = CF.IDIscrizione
      WHERE ${importoExpr} IS NOT NULL AND ${importoExpr} <> 0
      GROUP BY CF.IDIscrizione, CF.LogData
    ),
    CrossClassificati AS (
      SELECT
        PC.IDIscrizione,
        PC.LogData,
        PC.RatePagateMese,
        PC.RateFuture,
        COALESCE(U.Pos, 0) + COALESCE(U.Neg, 0) AS MovimentoU,
        CASE
          WHEN COALESCE(U.Pos, 0) + COALESCE(U.Neg, 0) <> 0
          THEN COALESCE(U.Pos, 0) + COALESCE(U.Neg, 0)
          ELSE PC.RatePagateMese + PC.RateFuture
        END AS Totale,
        CASE
          WHEN PC.RateFuture > 0 THEN 0
          WHEN ABS(COALESCE(U.Pos, 0) + COALESCE(U.Neg, 0)) >= 0.01 THEN 0
          WHEN COALESCE(PayAfter.ImportoAlODopoLog, 0) >= 0.01 THEN 0
          WHEN PC.RatePagateMese > COALESCE(I.ImportoIPrimaLog, 0) + 0.01 THEN 0
          WHEN COALESCE(PayBefore.ImportoPrimaLog, 0) > 0
            AND ABS(PC.RatePagateMese - PayBefore.ImportoPrimaLog) < 0.01
            AND PC.RatePagateMese > 0
          THEN 1
          ELSE 0
        END AS IsCorrezione
      FROM PagamentiPerCross PC
      OUTER APPLY (
        SELECT
          MAX(CASE WHEN M.[${COL_IMPORTO}] > 0 THEN TRY_CONVERT(float, M.[${COL_IMPORTO}]) END) AS Pos,
          MIN(CASE WHEN M.[${COL_IMPORTO}] < 0 THEN TRY_CONVERT(float, M.[${COL_IMPORTO}]) END) AS Neg
        FROM [${tblM}] M
        WHERE M.[${COL_ISCRIZIONE}] = PC.IDIscrizione
          AND M.[TipoOperazione] = 'U'
          AND CAST(M.[${COL_DATA}] AS DATETIME) >= DATEADD(minute, -5, PC.LogData)
          AND CAST(M.[${COL_DATA}] AS DATETIME) <= DATEADD(minute, 5, PC.LogData)
          ${tipoServWhereU}
      ) U
      OUTER APPLY (
        SELECT
          COALESCE(SUM(TRY_CONVERT(float, M.[${COL_IMPORTO}])), 0) AS ImportoIPrimaLog
        FROM [${tblM}] M
        WHERE M.[${COL_ISCRIZIONE}] = PC.IDIscrizione
          AND M.[TipoOperazione] = 'I'
          AND M.[${COL_IMPORTO}] <> 0
          AND CAST(M.[${COL_DATA}] AS DATE) = CAST(PC.LogData AS DATE)
          AND M.[${COL_DATA}] <= PC.LogData
      ) I
      OUTER APPLY (
        SELECT COALESCE(SUM(${importoExpr}), 0) AS ImportoPrimaLog
        FROM ${pvq} P
        WHERE ${idExpr} = PC.IDIscrizione
          AND ${importoExpr} IS NOT NULL
          AND ${importoExpr} <> 0
          AND ${paidDateExpr} IS NOT NULL
          AND CAST(${paidDateExpr} AS DATE) = CAST(PC.LogData AS DATE)
          AND ${paidDateExpr} < PC.LogData
      ) PayBefore
      OUTER APPLY (
        SELECT COALESCE(SUM(${importoExpr}), 0) AS ImportoAlODopoLog
        FROM ${pvq} P
        WHERE ${idExpr} = PC.IDIscrizione
          AND ${importoExpr} IS NOT NULL
          AND ${importoExpr} <> 0
          AND ${paidDateExpr} IS NOT NULL
          AND ${paidDateExpr} >= PC.LogData
          AND CAST(${paidDateExpr} AS DATE) >= CAST(${fromParam} AS DATE)
          AND CAST(${paidDateExpr} AS DATE) <= CAST(${toParam} AS DATE)
      ) PayAfter
    )`
}

const crossNettoCache = new Map<string, { exp: number; v: { crossEuro: number; overlapEuro: number } }>()
const CROSS_RESULT_CACHE_MS = Number(process.env.GESTIONALE_VENDITE_CROSS_CACHE_MS ?? 120_000)

function crossCacheKey(from: string, to: string, idConsultant?: string): string {
  return `${from}|${to}|${idConsultant ?? ""}`
}

/** Totale cross netto (senza elenco righe): una sola query aggregata per dashboard. */
async function queryVenditeCrossNettoAggregato(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant?: string
): Promise<{ crossEuro: number; overlapEuro: number }> {
  const parts = await buildCrossSqlParts("@from", "@to", idConsultant)
  if (!parts) return { crossEuro: 0, overlapEuro: 0 }

  const viewCfg = getViewVenditeGestionale()
  const ids = idConsultant ? parseConsultantIds(idConsultant) : []
  const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
  const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"
  const categoriaExpr = "COALESCE(R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione])"
  const consultantFilter =
    ids.length > 0 ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})` : ""
  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`
  const tblM = defaultTables.movimentiVenduto

  const q = `
    ;WITH ${parts.crossCte},
    ${sqlCrossClassificatiCte(parts)},
    Reali AS (
      SELECT IDIscrizione, Totale
      FROM CrossClassificati
      WHERE IsCorrezione = 0 AND Totale <> 0
    ),
    OverlapPerIscrizione AS (
      SELECT R.IDIscrizione, MAX(TRY_CONVERT(float, V.[${colTotale}])) AS TotaleEuro
      FROM Reali R
      INNER JOIN [${tblM}] M ON M.[${COL_ISCRIZIONE}] = R.IDIscrizione
        AND M.[${COL_IMPORTO}] <> 0
        AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
        AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
        ${sqlWhereTipoOperazioneMovimentoVendita("M")}
      INNER JOIN [${viewCfg.view}] V ON V.[${viewCfg.colJoin}] = R.IDIscrizione
      WHERE UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) <> 'DANZA ADULTI'
        ${whereExcludeDanzaEOperatoreArte("V")}
        ${whereExcludeAbbonamentoDurataTesseramentoGare("V")}
        ${whereExcludeAbbonamentiSpecificiIds("V")}
        ${consultantFilter}
      GROUP BY R.IDIscrizione
    )
    SELECT
      COALESCE((SELECT SUM(Totale) FROM Reali), 0) AS CrossEuro,
      COALESCE((SELECT SUM(TotaleEuro) FROM OverlapPerIscrizione), 0) AS OverlapEuro
  `

  let req = poolRequestWithTimeout(p, getVenditeCrossRequestTimeoutMs())
    .input("from", sql.VarChar(10), from)
    .input("to", sql.VarChar(10), to)
  ids.forEach((id, i) => {
    req = req.input(`id${i}`, sql.Int, id)
  })
  const r = await req.query(q)
  const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
  return {
    crossEuro: Number(row?.CrossEuro ?? row?.crossEuro) || 0,
    overlapEuro: Number(row?.OverlapEuro ?? row?.overlapEuro) || 0,
  }
}

async function queryVenditeCrossNettoAggregatoCached(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant?: string
): Promise<{ crossEuro: number; overlapEuro: number }> {
  const key = crossCacheKey(from, to, idConsultant)
  const hit = crossNettoCache.get(key)
  if (hit && hit.exp > Date.now()) return hit.v
  const v = await queryVenditeCrossNettoAggregato(p, from, to, idConsultant)
  crossNettoCache.set(key, { exp: Date.now() + CROSS_RESULT_CACHE_MS, v })
  return v
}

/** Somma Totale view per iscrizioni già conteggiate in base (evita doppio conteggio cross+base). */
async function queryVenditeTotaleViewPerIscrizioni(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idIscrizioni: number[],
  idConsultant?: string
): Promise<number> {
  if (!idIscrizioni.length) return 0
  const tblM = defaultTables.movimentiVenduto
  const viewCfg = getViewVenditeGestionale()
  const ids = idConsultant ? parseConsultantIds(idConsultant) : []
  const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
  const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"
  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`
  const categoriaExpr = "COALESCE(R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione])"
  const consultantFilter =
    ids.length > 0 ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})` : ""
  const idList = idIscrizioni.map((_, i) => `@xid${i}`).join(", ")
  let req = p
    .request()
    .input("from", sql.VarChar(10), from)
    .input("to", sql.VarChar(10), to)
  ids.forEach((id, i) => {
    req = req.input(`id${i}`, sql.Int, id)
  })
  idIscrizioni.forEach((id, i) => {
    req = req.input(`xid${i}`, sql.Int, id)
  })
  const r = await req.query(
    `;WITH Temp_Stampe AS (
       SELECT DISTINCT M.[${COL_ISCRIZIONE}] AS ID
       FROM [${tblM}] M
       WHERE M.[${COL_IMPORTO}] <> 0
         AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
         AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
         AND M.[${COL_ISCRIZIONE}] IN (${idList})
         ${sqlWhereTipoOperazioneMovimentoVendita("M")}
     ),
     PerIscrizione AS (
       SELECT T.ID, MAX(TRY_CONVERT(float, R.[${colTotale}])) AS TotaleEuro
       FROM Temp_Stampe T
       INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = T.ID
       WHERE UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) <> 'DANZA ADULTI'
         ${whereExcludeAbbonamentoDurataTesseramentoGare("R")}
         ${whereExcludeAbbonamentiSpecificiIds("R")}
         ${consultantFilter}
       GROUP BY T.ID
     )
     SELECT COALESCE(SUM(TotaleEuro), 0) AS Totale FROM PerIscrizione`
  )
  const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
  return Number(row?.Totale ?? row?.totale) || 0
}

/** Movimenti I/U sulle iscrizioni cross nel periodo: vendita I = già nel consuntivo; netto U = importo extra del cambio tipo. */
async function queryMovimentiCrossNelPeriodo(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idIscrizioni: number[]
): Promise<Map<number, { hasI: boolean; netU: number }>> {
  const ids = [...new Set(idIscrizioni.filter((id) => Number.isFinite(id) && id > 0))]
  const out = new Map<number, { hasI: boolean; netU: number }>()
  if (!ids.length) return out
  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`
  let req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
  ids.forEach((id, i) => {
    req = req.input(`x${i}`, sql.Int, id)
  })
  const r = await req.query(
    `SELECT
       M.[${COL_ISCRIZIONE}] AS ID,
       SUM(CASE WHEN M.[TipoOperazione] = 'I' THEN 1 ELSE 0 END) AS nI,
       COALESCE(SUM(CASE WHEN M.[TipoOperazione] = 'U' THEN M.[${COL_IMPORTO}] ELSE 0 END), 0) AS netU
     FROM [${defaultTables.movimentiVenduto}] M
     WHERE M.[${COL_ISCRIZIONE}] IN (${ids.map((_, i) => `@x${i}`).join(", ")})
       AND M.[${COL_IMPORTO}] <> 0
       AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
       AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
     GROUP BY M.[${COL_ISCRIZIONE}]`
  )
  for (const row of r.recordset ?? []) {
    const rec = row as Record<string, unknown>
    const id = Number(rec.ID ?? 0)
    if (id <= 0) continue
    out.set(id, {
      hasI: (Number(rec.nI ?? rec.NI) || 0) > 0,
      netU: Number(rec.netU ?? rec.NetU) || 0,
    })
  }
  return out
}

/**
 * Consuntivo = base Analisi (Totale view) + extra Cross solo se non già nel venduto del periodo.
 * Extra va su totale generale e su ogni consulente, qualsiasi anno.
 */
async function getVenditeTotaleConCrossNetto(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant: string | undefined,
  baseLoader: () => Promise<number>
): Promise<number> {
  let base = 0
  try {
    base = await baseLoader()
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    console.error(`[gestionale] vendite totale base fallito ${from}..${to}: ${msg}`)
    throw e
  }
  if ((process.env.GESTIONALE_VENDITE_DASHBOARD_INCLUDE_CROSS ?? "true").toLowerCase() === "false") {
    return base
  }
  if (!idConsultant) return base
  try {
    const { totaleExtra } = await getVenditeCrossElenco(from, to, idConsultant, p)
    return Math.round((base + totaleExtra) * 100) / 100
  } catch {
    return base
  }
}

async function getPagamentiCrossSqlParts(): Promise<PagamentiCrossSqlParts | null> {
  const pagView = getAbbonamentiPagamentiViewName()
  const { query: pvq } = qualifySqlObject(pagView)
  let colsLower: string[]
  try {
    colsLower = await prenGetCols(pagView)
  } catch {
    return null
  }
  const idCol =
    pickBestNumberCol(colsLower, ["IDIscrizione", "IdIscrizione", "AbbonamentiIDIscrizione"]) ??
    pickBestTextCol(colsLower, ["IDIscrizione", "IdIscrizione", "AbbonamentiIDIscrizione"])
  const importoCol =
    pickBestNumberCol(colsLower, ["AbbonamentiPagamentiImporto", "Abbonamenti Pagamenti Importo", "ImportoRata", "Importo"]) ??
    pickBestTextCol(colsLower, ["AbbonamentiPagamentiImporto", "Abbonamenti Pagamenti Importo", "ImportoRata", "Importo"])
  const rataDateCol = pickBestDateCol(colsLower, [
    "AbbonamentiPagamentiDataRata",
    "Abbonamenti Pagamenti Data Rata",
    "DataRata",
    "Data Rata",
  ])
  const paidDateCol = pickPaidDateColStrict(colsLower)
  if (!idCol || !importoCol) return null
  return {
    pvq,
    idExpr: `TRY_CONVERT(int, P.${bracketCol(idCol)})`,
    importoExpr: `TRY_CONVERT(float, P.${bracketCol(importoCol)})`,
    paidDateExpr: paidDateCol ? `TRY_CONVERT(datetime, P.${bracketCol(paidDateCol)})` : "NULL",
    rataDateExpr: rataDateCol ? `TRY_CONVERT(datetime, P.${bracketCol(rataDateCol)})` : "NULL",
  }
}

/** Totale cross nel periodo: log (Cross selling / cambio tipo) → SUM(AbbonamentiPagamentiImporto) per IDIscrizione. */
export async function queryVenditeCrossTotaleDaLogPagamenti(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant?: string
): Promise<number> {
  const { rows } = await getVenditeCrossElenco(from, to, idConsultant, p)
  return rows.reduce((s, r) => s + r.totale, 0)
}

function sqlTotaleReportPerIscrizione(args: {
  tblMov: string
  view: string
  colJoin: string
  idWhereR: string
  colTotale: string
  fromParam: "@dataInizio" | "@from"
  toParam: "@dataFine" | "@to"
  /** Esclude dal venduto le iscrizioni cross (conteggiate a parte con piano rate). */
  crossExclude?: {
    abbView: string
    logViewQuery: string
    legacyAppLogUnion: string
  }
}): string {
  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`
  const whereTipo = sqlWhereTipoOperazioneMovimentoVendita("M")
  const crossCte = args.crossExclude
    ? `${sqlCteCrossLogsAndIscrizioni({
        abbView: args.crossExclude.abbView,
        logViewQuery: args.crossExclude.logViewQuery,
        legacyAppLogUnion: args.crossExclude.legacyAppLogUnion,
        fromParam: args.fromParam,
        toParam: args.toParam,
      })},`
    : ""
  const crossFilter = args.crossExclude
    ? `AND NOT EXISTS (SELECT 1 FROM CrossIscrizioni CI WHERE CI.IDIscrizione = T.ID)`
    : ""
  return `;WITH ${crossCte} Temp_Stampe AS (
    SELECT DISTINCT M.[${COL_ISCRIZIONE}] AS ID
    FROM [${args.tblMov}] M
    WHERE M.[${COL_IMPORTO}] <> 0
      AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(${args.fromParam} AS DATE)
      AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(${args.toParam} AS DATE)
      ${whereTipo}
  ),
  UnaPerIscrizione AS (
    SELECT T.ID, MAX(TRY_CONVERT(float, R.[${args.colTotale}])) AS Totale
    FROM Temp_Stampe T
    INNER JOIN [${args.view}] R ON R.[${args.colJoin}] = T.ID
    WHERE ${args.idWhereR}
      ${whereEsclusioniVenditeView("R")}
      ${whereExcludeUispTesseramenti("R")}
      ${crossFilter}
    GROUP BY T.ID
  )
  SELECT COALESCE(SUM(Totale), 0) AS Totale FROM UnaPerIscrizione`
}

/**
 * Il gestionale include movimenti attribuiti al consulente anche via colonna su M, non solo tramite view
 * (INNER JOIN view esclude righe senza iscrizione in view o con join incompleto).
 */
function sqlMovimentoAttribuitoConsulente(
  view: string,
  colJoin: string,
  idWhereR: string,
  idParams: string
): string {
  const exView =
    whereExcludeAbbonamentoDurataTesseramentoGare("R") + whereExcludeAbbonamentiSpecificiIds("R")
  return `(
    EXISTS (
      SELECT 1 FROM [${view}] R
      WHERE R.[${colJoin}] = M.[${COL_ISCRIZIONE}] AND ${idWhereR}
      ${exView}
    )
    OR ${sqlMovimentoAttribuitoIdsSuMovimento(idParams)}
  )`
}

/**
 * Totale vendite adulti = Analisi abbonamenti del gestionale:
 * righe view (DataOperazione = inserito dal/al) e colonna Totale.
 * Usata da dashboard, dettaglio mese e pagina Andamento vendite.
 */
async function queryVenditeTotaleComeAndamento(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant?: string
): Promise<number> {
  await resolveDanzaOpExcludeSpec()
  const viewCfg = getViewVenditeGestionale()
  const ids = idConsultant ? parseConsultantIds(idConsultant) : []
  const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
  ids.forEach((id, i) => {
    req.input(`id${i}`, sql.Int, id)
  })

  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`

  const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
  const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"
  const categoriaExpr = "COALESCE(R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione])"
  const consultantFilter =
    idConsultant && ids.length > 0
      ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})`
      : ""

  const r = await req.query(
    `SELECT COALESCE(SUM(TRY_CONVERT(float, R.[${colTotale}])), 0) AS Totale
     FROM [${viewCfg.view}] R
     WHERE ${dateExpr("R.[DataOperazione]")} >= CAST(@from AS DATE)
       AND ${dateExpr("R.[DataOperazione]")} <= CAST(@to AS DATE)
       ${consultantFilter}
       ${whereAndamentoAdultiAnalisiView("R", categoriaExpr)}
       ${whereExcludeUispTesseramenti("R", categoriaExpr)}`
  )
  const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
  return Number(row?.Totale ?? row?.totale) || 0
}

/** Stessa logica di queryVenditeTotaleComeAndamento, raggruppata per mese (una query, non N round-trip). */
async function queryVenditeTotaleComeAndamentoPerMesi(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant?: string
): Promise<{ mese: number; totale: number }[]> {
  await resolveDanzaOpExcludeSpec()
  const viewCfg = getViewVenditeGestionale()
  const ids = idConsultant ? parseConsultantIds(idConsultant) : []
  const req = poolRequestWithTimeout(p, getVenditeCrossRequestTimeoutMs())
    .input("from", sql.VarChar(10), from)
    .input("to", sql.VarChar(10), to)
  ids.forEach((id, i) => {
    req.input(`id${i}`, sql.Int, id)
  })

  const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
  const dateExpr = (col: string) =>
    dateShiftH
      ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
      : `CAST(${col} AS DATE)`
  const meseExpr = `MONTH(${dateExpr("R.[DataOperazione]")})`

  const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
  const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"
  const categoriaExpr = "COALESCE(R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione])"
  const consultantFilter =
    idConsultant && ids.length > 0
      ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})`
      : ""

  const r = await req.query(
    `SELECT ${meseExpr} AS Mese, COALESCE(SUM(TRY_CONVERT(float, R.[${colTotale}])), 0) AS Totale
     FROM [${viewCfg.view}] R
     WHERE ${dateExpr("R.[DataOperazione]")} >= CAST(@from AS DATE)
       AND ${dateExpr("R.[DataOperazione]")} <= CAST(@to AS DATE)
       ${consultantFilter}
       ${whereAndamentoAdultiAnalisiView("R", categoriaExpr)}
       ${whereExcludeUispTesseramenti("R", categoriaExpr)}
     GROUP BY ${meseExpr}`
  )
  return (r.recordset ?? [])
    .map((row) => ({
      mese: Number(row.Mese ?? row.mese) || 0,
      totale: Number(row.Totale ?? row.totale) || 0,
    }))
    .filter((x) => x.mese >= 1 && x.mese <= 12)
}

/**
 * Vendite cross (solo cambio tipologia abbonamento): escluse dal venduto base.
 * Valore = movimenti U (±5 min dal log) oppure piano rate del cliente:
 * rate pagate nel mese + rate future (da pagare) sulle iscrizioni legate al cross.
 * Tutto il resto resta «venduto» (Totale per iscrizione / andamento).
 */
async function queryVenditeCrossDeltaSum(args: {
  p: sql.ConnectionPool
  viewCfg: { view: string; colId: string; colJoin: string }
  ids: number[] | null // null = tutti
  fromIso: string // YYYY-MM-DD
  toIso: string // YYYY-MM-DD
}): Promise<number> {
  const { p, viewCfg, ids, fromIso, toIso } = args
  const tblMov = defaultTables.movimentiVenduto
  const abbView = viewCfg.view
  const av = qualifySqlObject(abbView).query
  const logView = getLogUtentiViewName()
  const lq = qualifySqlObject(logView).query
  const legacyUnion = sqlUnionLegacyAppLogCross("@from", "@to")
  const includePagamenti =
    (process.env.GESTIONALE_VENDITE_CROSS_INCLUDE_PAGAMENTI ?? "true").toLowerCase() !== "false"

  const tipoServ = movimentoTipoServizioVendita()
  const tipoServWhere = tipoServ ? ` AND M.[TipoServizio] = '${tipoServ.replace(/'/g, "''")}'` : ""

  const idParams = ids ? ids.map((_, i) => `@id${i}`).join(", ") : ""
  const idWhereR = ids
    ? ids.length === 1
      ? `R.[${viewCfg.colId}] = @id0`
      : `R.[${viewCfg.colId}] IN (${idParams})`
    : "1=1"
  const movAttrIds = ids ? sqlMovimentoAttribuitoIdsSuMovimento(idParams, "V2") : null
  const exView = whereEsclusioniVenditeView("R") + whereExcludeUispTesseramenti("R")

  let pagCte = ""
  let pianoRateJoin = ""
  if (includePagamenti) {
    try {
      const pagView = getAbbonamentiPagamentiViewName()
      const { query: pvq } = qualifySqlObject(pagView)
      const colsLower = await prenGetCols(pagView)
      const idCol =
        pickBestNumberCol(colsLower, ["IDIscrizione", "IdIscrizione", "AbbonamentiIDIscrizione"]) ??
        pickBestTextCol(colsLower, ["IDIscrizione", "IdIscrizione", "AbbonamentiIDIscrizione"])
      const cassaCol =
        pickBestNumberCol(colsLower, ["CassaMovimentiImporto", "CassaImporto", "Cassa"]) ??
        pickBestTextCol(colsLower, ["CassaMovimentiImporto", "CassaImporto", "Cassa"])
      const importoCol =
        pickBestNumberCol(colsLower, ["Importo", "ImportoRata", "AbbonamentiPagamentiImporto"]) ??
        pickBestTextCol(colsLower, ["Importo", "ImportoRata", "AbbonamentiPagamentiImporto"])
      const paidDateCol = pickPaidDateColStrict(colsLower)
      const vendCol =
        pickBestNumberCol(colsLower, [
          "IDVenditore",
          "IDVenditoreAbbonamento",
          "AbbonamentiIDVenditore",
          "IDOperatore",
        ]) ?? null
      if (idCol && importoCol && paidDateCol) {
        const idExpr = `TRY_CONVERT(int, ${bracketCol(idCol)})`
        const cassaExpr = cassaCol
          ? `TRY_CONVERT(float, ${bracketCol(cassaCol)})`
          : `TRY_CONVERT(float, ${bracketCol(importoCol)})`
        const importoExpr = `TRY_CONVERT(float, ${bracketCol(importoCol)})`
        const paidDateExpr = `TRY_CONVERT(datetime, ${bracketCol(paidDateCol)})`
        const vendFilter =
          ids && vendCol
            ? ` AND TRY_CONVERT(int, ${bracketCol(vendCol)}) IN (${idParams})`
            : ""
        pagCte = `
    Pag AS (
      SELECT
        ${idExpr} AS IDIscrizione,
        CAST(${paidDateExpr} AS DATETIME) AS DataPagato,
        ${cassaExpr} AS Cassa,
        ${importoExpr} AS ImportoRata
      FROM ${pvq}
      WHERE ${idExpr} IS NOT NULL
        AND ${importoExpr} IS NOT NULL
        AND ${importoExpr} <> 0
        ${vendFilter}
    ),`
        pianoRateJoin = `
      OUTER APPLY (
        SELECT
          COALESCE(SUM(
            CASE
              WHEN P.DataPagato IS NOT NULL
                AND P.Cassa IS NOT NULL
                AND P.Cassa <> 0
                AND CAST(P.DataPagato AS DATE) >= CAST(@from AS DATE)
                AND CAST(P.DataPagato AS DATE) <= CAST(@to AS DATE)
              THEN P.Cassa
              ELSE 0
            END
          ), 0) AS RatePagateMese,
          COALESCE(SUM(
            CASE
              WHEN P.DataPagato IS NULL THEN P.ImportoRata
              ELSE 0
            END
          ), 0) AS RateFuture
        FROM Pag P
        INNER JOIN IscrizioniPiano IP ON IP.IDIscrizione = P.IDIscrizione
        WHERE IP.CrossIDIscrizione = T.IDIscrizione
      ) Piano`
      }
    } catch {
      /* view pagamenti assente */
    }
  }

  const targetAttrib = ids
    ? `(
        EXISTS (
          SELECT 1 FROM [${viewCfg.view}] R
          WHERE R.[${viewCfg.colJoin}] = CI.IDIscrizione
            AND ${idWhereR}
            ${exView}
        )
        OR EXISTS (
          SELECT 1 FROM [${tblMov}] V2
          WHERE V2.[${COL_ISCRIZIONE}] = CI.IDIscrizione
            AND V2.[TipoOperazione] = 'U'
            AND CAST(V2.[${COL_DATA}] AS DATETIME) >= DATEADD(minute, -5, CI.LogData)
            AND CAST(V2.[${COL_DATA}] AS DATETIME) <= DATEADD(minute,  5, CI.LogData)
            AND ${movAttrIds}
        )
      )`
    : "1=1"

  const crossCte = sqlCteCrossLogsAndIscrizioni({
    abbView,
    logViewQuery: lq,
    legacyAppLogUnion: legacyUnion,
    fromParam: "@from",
    toParam: "@to",
  })

  const q = `
    ;WITH ${crossCte},
    ClientiCross AS (
      SELECT CI.IDIscrizione, CI.LogData, a.[IDUtente]
      FROM CrossIscrizioni CI
      INNER JOIN ${av} a ON a.[IDIscrizione] = CI.IDIscrizione
    ),
    IscrizioniPiano AS (
      SELECT
        cc.IDIscrizione AS CrossIDIscrizione,
        a.[IDIscrizione] AS IDIscrizione
      FROM ClientiCross cc
      INNER JOIN ${av} a ON a.[IDUtente] = cc.[IDUtente]
      WHERE a.[IDIscrizione] = cc.IDIscrizione
         OR TRY_CONVERT(date, COALESCE(a.[DataInizio], a.[DataOperazione])) >= CAST(cc.LogData AS DATE)
    ),${pagCte}
    Target AS (
      SELECT CI.IDIscrizione, CI.LogData
      FROM CrossIscrizioni CI
      WHERE ${targetAttrib}
    ),
    Mov AS (
      SELECT
        M.[${COL_ISCRIZIONE}] AS IDIscrizione,
        CAST(M.[${COL_DATA}] AS DATETIME) AS DataMov,
        TRY_CONVERT(float, M.[${COL_IMPORTO}]) AS Importo
      FROM [${tblMov}] M
      WHERE CAST(M.[${COL_DATA}] AS DATETIME) >= DATEADD(minute, -10, CAST(@from AS DATETIME))
        AND CAST(M.[${COL_DATA}] AS DATETIME) <= DATEADD(minute,  10, DATEADD(second, 86399, CAST(@to AS DATETIME)))
        AND M.[TipoOperazione] = 'U'
        ${tipoServWhere}
    ),
    PerCross AS (
      SELECT
        T.IDIscrizione,
        MAX(CASE WHEN V.Importo > 0 THEN V.Importo END) AS Pos,
        MIN(CASE WHEN V.Importo < 0 THEN V.Importo END) AS Neg,
        MAX(${pianoRateJoin ? "COALESCE(Piano.RatePagateMese, 0)" : "0"}) AS RatePagateMese,
        MAX(${pianoRateJoin ? "COALESCE(Piano.RateFuture, 0)" : "0"}) AS RateFuture
      FROM Target T
      LEFT JOIN Mov V
        ON V.IDIscrizione = T.IDIscrizione
       AND V.DataMov >= DATEADD(minute, -5, T.LogData)
       AND V.DataMov <= DATEADD(minute,  5, T.LogData)
      ${pianoRateJoin}
      GROUP BY T.IDIscrizione
    )
    SELECT COALESCE(SUM(
      CASE
        WHEN COALESCE(Pos, 0) + COALESCE(Neg, 0) <> 0 THEN COALESCE(Pos, 0) + COALESCE(Neg, 0)
        ELSE COALESCE(RatePagateMese, 0) + COALESCE(RateFuture, 0)
      END
    ), 0) AS TotaleCross
    FROM PerCross;
  `

  let req = p.request().input("from", sql.VarChar(10), fromIso).input("to", sql.VarChar(10), toIso)
  if (ids) {
    ids.forEach((id, i) => {
      req = req.input(`id${i}`, sql.Int, id)
    })
  }
  const r = await req.query(q)
  const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
  return Number(row?.TotaleCross ?? row?.totalecross) || 0
}

export type VenditeCrossRow = {
  idIscrizione: number
  dataCross: string
  cliente: string
  abbonamento: string
  ratePagateMese: number
  rateFuture: number
  movimentoU: number
  totale: number
  giaNelVenduto: boolean
  /** Consulente di riferimento (IDVenditoreAbbonamento sulla iscrizione). */
  idVenditore: number
}

export type VenditeCrossElenco = {
  rows: VenditeCrossRow[]
  totale: number
  totaleExtra: number
  totaleGiaNelConsuntivo: number
  extraCount: number
}

const EMPTY_CROSS_ELENCO: VenditeCrossElenco = {
  rows: [],
  totale: 0,
  totaleExtra: 0,
  totaleGiaNelConsuntivo: 0,
  extraCount: 0,
}

const crossElencoCache = new Map<string, { exp: number; v: VenditeCrossElenco }>()

/** Extra Cross da sommare al consuntivo della consulente (solo righe senza vendita I nel periodo). */
export function crossExtraEuroForConsultant(
  elenco: {
    rows: { giaNelVenduto: boolean; dataCross: string; idVenditore: number; totale: number }[]
  },
  idConsultant?: string,
  onDate?: string
): number {
  const ids = idConsultant ? new Set(parseConsultantIds(idConsultant)) : null
  const extra = elenco.rows.reduce((s, r) => {
    if (r.giaNelVenduto) return s
    if (onDate && r.dataCross !== onDate) return s
    if (ids && ids.size > 0 && (r.idVenditore <= 0 || !ids.has(r.idVenditore))) return s
    return s + r.totale
  }, 0)
  return Math.round(extra * 100) / 100
}

function annotateCrossElenco(
  rows: VenditeCrossRow[],
  mov: Map<number, { hasI: boolean; netU: number }>
): VenditeCrossElenco {
  const byId = new Map<number, VenditeCrossRow>()
  const ordered = [...rows].sort((a, b) => a.dataCross.localeCompare(b.dataCross))
  for (const r of ordered) {
    if (r.idIscrizione <= 0) continue
    const prev = byId.get(r.idIscrizione)
    if (!prev || r.dataCross >= prev.dataCross) byId.set(r.idIscrizione, r)
  }
  const annotated = [...byId.values()]
    .map((r) => {
      const st = mov.get(r.idIscrizione)
      const hasI = st?.hasI ?? false
      const netU = st?.netU ?? 0
      const totale = !hasI && Math.abs(netU) >= 0.005 ? netU : r.totale
      return { ...r, totale, giaNelVenduto: hasI }
    })
    .sort((a, b) => b.dataCross.localeCompare(a.dataCross) || b.idIscrizione - a.idIscrizione)
  const totale = annotated.reduce((s, r) => s + r.totale, 0)
  const totaleGiaNelConsuntivo = annotated.filter((r) => r.giaNelVenduto).reduce((s, r) => s + r.totale, 0)
  const totaleExtra = annotated.filter((r) => !r.giaNelVenduto).reduce((s, r) => s + r.totale, 0)
  return {
    rows: annotated,
    totale,
    totaleGiaNelConsuntivo,
    totaleExtra,
    extraCount: annotated.filter((r) => !r.giaNelVenduto).length,
  }
}

/**
 * Elenco cross: log (Cross selling / cambio tipo) → IDIscrizione → SUM(AbbonamentiPagamentiImporto).
 */
export async function getVenditeCrossElenco(
  from: string,
  to: string,
  idConsultant?: string,
  poolIn?: sql.ConnectionPool
): Promise<VenditeCrossElenco> {
  const cacheKey = crossCacheKey(from, to, idConsultant)
  const hit = crossElencoCache.get(cacheKey)
  if (hit && hit.exp > Date.now()) return hit.v

  const p = poolIn ?? (await getPool())
  if (!p) return EMPTY_CROSS_ELENCO

  const parts = await buildCrossSqlParts("@from", "@to", idConsultant)
  if (!parts) return EMPTY_CROSS_ELENCO

  const viewCfg = getViewVenditeGestionale()
  const av = qualifySqlObject(viewCfg.view).query
  const ids = idConsultant ? parseConsultantIds(idConsultant) : []

  const q = `
    ;WITH ${parts.crossCte},
    ${sqlCrossClassificatiCte(parts)},
    AbbOne AS (
      SELECT
        R.[${viewCfg.colJoin}] AS IDIscrizione,
        MAX(LTRIM(RTRIM(ISNULL(R.[Cognome], N'')))) AS Cognome,
        MAX(LTRIM(RTRIM(ISNULL(R.[Nome], N'')))) AS Nome,
        MAX(LTRIM(RTRIM(COALESCE(R.[AbbonamentoDescrizione], R.[AbbonamentoDurataDescrizione], N'')))) AS Abbonamento,
        MAX(TRY_CONVERT(int, R.[${viewCfg.colId}])) AS IdVenditore
      FROM ${av} R
      INNER JOIN (SELECT DISTINCT IDIscrizione FROM CrossClassificati WHERE IsCorrezione = 0 AND Totale <> 0) X
        ON X.IDIscrizione = R.[${viewCfg.colJoin}]
      GROUP BY R.[${viewCfg.colJoin}]
    )
    SELECT
      C.IDIscrizione,
      CONVERT(varchar(10), CAST(C.LogData AS DATE), 23) AS DataCross,
      LTRIM(RTRIM(COALESCE(A.Cognome, N'') + N' ' + COALESCE(A.Nome, N''))) AS Cliente,
      COALESCE(A.Abbonamento, N'') AS Abbonamento,
      C.RatePagateMese,
      C.RateFuture,
      C.MovimentoU,
      C.Totale,
      COALESCE(A.IdVenditore, 0) AS IdVenditore
    FROM CrossClassificati C
    LEFT JOIN AbbOne A ON A.IDIscrizione = C.IDIscrizione
    WHERE C.IsCorrezione = 0
      AND C.Totale <> 0
      ${whereExcludeAsiTesseramentoDescrizione("COALESCE(A.Abbonamento, N'')")}
    ORDER BY C.LogData DESC, C.IDIscrizione DESC
  `

  let req = poolRequestWithTimeout(p, getVenditeCrossRequestTimeoutMs())
    .input("from", sql.VarChar(10), from)
    .input("to", sql.VarChar(10), to)
  ids.forEach((id, i) => {
    req = req.input(`id${i}`, sql.Int, id)
  })
  const r = await req.query(q)
  const recordset = (r.recordset ?? []) as Record<string, unknown>[]
  const rows: VenditeCrossRow[] = recordset.map((row) => {
    const ratePagateMese = Number(row.RatePagateMese ?? row.ratepagatemese) || 0
    const rateFuture = Number(row.RateFuture ?? row.ratefuture) || 0
    const movimentoU = Number(row.MovimentoU ?? row.movimentou) || 0
    const totale = Number(row.Totale ?? row.totale) || 0
    return {
      idIscrizione: Number(row.IDIscrizione ?? row.idiscrizione) || 0,
      dataCross: String(row.DataCross ?? row.datacross ?? ""),
      cliente: String(row.Cliente ?? row.cliente ?? "").trim(),
      abbonamento: String(row.Abbonamento ?? row.abbonamento ?? "").trim(),
      ratePagateMese,
      rateFuture,
      movimentoU,
      totale,
      giaNelVenduto: false,
      idVenditore: Number(row.IdVenditore ?? row.idvenditore) || 0,
    }
  })
  const mov = await queryMovimentiCrossNelPeriodo(
    p,
    from,
    to,
    rows.map((x) => x.idIscrizione)
  )
  const result = annotateCrossElenco(rows, mov)
  crossElencoCache.set(cacheKey, { exp: Date.now() + CROSS_RESULT_CACHE_MS, v: result })
  return result
}

/**
 * Totale vendite: con view venditore si usa **SUM(M.Importo)** su MovimentiVenduto join view (stesso criterio
 * del gestionale: una riga = un movimento). La vecchia logica MAX(R.Totale) per IDIscrizione sottostimava
 * quando ci sono più movimenti sulla stessa iscrizione (merchandising, ecc.). Senza view: SUM(M.Importo).
 */
/** progressivoGiorno: se impostato (e giorno non usato), somma vendite da inizio mese fino a quel giorno incluso. */
async function queryVenditeSum(
  p: sql.ConnectionPool,
  anno: number,
  mese: number,
  giorno?: number,
  idConsultant?: string,
  progressivoGiorno?: number
): Promise<number> {
  const tbl = defaultTables.movimentiVenduto
  const viewCfg = getViewVenditeGestionale()
  // Default: stessa logica «Andamento vendite» (Temp_Stampe + Totale view, esclusi danza adulti ecc.).
  // Per SUM(M.Importo) senza filtri view: GESTIONALE_VENDITE_BY_MOVIMENTO=true
  const byMovimento = process.env.GESTIONALE_VENDITE_BY_MOVIMENTO === "true"

  const ultimoGiorno = new Date(anno, mese, 0).getDate()
  let fromStr: string
  let toStr: string
  if (giorno != null) {
    fromStr = toStr = `${anno}-${String(mese).padStart(2, "0")}-${String(giorno).padStart(2, "0")}`
  } else {
    fromStr = `${anno}-${String(mese).padStart(2, "0")}-01`
    toStr =
      progressivoGiorno != null && progressivoGiorno >= 1 && progressivoGiorno <= ultimoGiorno
        ? `${anno}-${String(mese).padStart(2, "0")}-${String(progressivoGiorno).padStart(2, "0")}`
        : `${anno}-${String(mese).padStart(2, "0")}-${String(ultimoGiorno).padStart(2, "0")}`
  }

  if (!byMovimento) {
    if (idConsultant) {
      const ids = parseConsultantIds(idConsultant)
      if (ids.length === 0) return 0
    }
    try {
      return await queryVenditeTotaleComeAndamento(p, fromStr, toStr, idConsultant)
    } catch {
      return 0
    }
  }

  if (idConsultant && byMovimento) {
    const ids = parseConsultantIds(idConsultant)
    if (ids.length === 0) return 0
    try {
      const view = viewCfg.view
      const colId = viewCfg.colId
      const colJoin = viewCfg.colJoin
      const idParams = ids.map((_, i) => `@id${i}`).join(", ")
      const idWhereR = ids.length === 1 ? `R.[${colId}] = @id0` : `R.[${colId}] IN (${idParams})`
      const matchCons = sqlMovimentoAttribuitoConsulente(view, colJoin, idWhereR, idParams)
      const tipoWhere = sqlWhereTipoOperazioneMovimentoVendita("M")
      let req = p.request().input("from", sql.VarChar(10), fromStr).input("to", sql.VarChar(10), toStr)
      ids.forEach((id, i) => {
        req = req.input(`id${i}`, sql.Int, id)
      })
      const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
      const dateExpr = (col: string) =>
        dateShiftH
          ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
          : `CAST(${col} AS DATE)`
      const r = await req.query(
        `SELECT COALESCE(SUM(M.[${COL_IMPORTO}]), 0) AS Totale
         FROM [${tbl}] M
         WHERE M.[${COL_IMPORTO}] <> 0
           AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
           AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
           ${tipoWhere}
           AND ${matchCons}`
      )
      const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
      return Number(row?.Totale ?? row?.totale) || 0
    } catch {
      return 0
    }
  }

  const runQuery = async (consultantCol: string | null): Promise<number> => {
    const req = p.request().input("anno", sql.Int, anno).input("mese", sql.Int, mese)
    if (giorno != null) req.input("giorno", sql.Int, giorno)
    if (progressivoGiorno != null) req.input("progressivoGiorno", sql.Int, progressivoGiorno)
    if (consultantCol && idConsultant) {
      const { type, value } = idParamType(idConsultant)
      req.input("id", type, value)
    }
    const dayCondition =
      giorno != null ? ` AND DAY([${COL_DATA}]) = @giorno` : progressivoGiorno != null ? ` AND DAY([${COL_DATA}]) <= @progressivoGiorno` : ""
    const where =
      (consultantCol && idConsultant ? `[${consultantCol}] = @id AND ` : "") +
      `M.[${COL_IMPORTO}] <> 0 AND YEAR(M.[${COL_DATA}]) = @anno AND MONTH(M.[${COL_DATA}]) = @mese` +
      dayCondition
    const whereWithTipo = where + sqlWhereTipoOperazioneMovimentoVendita("M")
    const r = await req.query(`SELECT COALESCE(SUM(M.[${COL_IMPORTO}]), 0) AS Totale FROM [${tbl}] M WHERE ${whereWithTipo}`)
    const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
    return Number(row?.Totale ?? row?.totale) || 0
  }

  // byMovimento senza consulente: somma grezza movimenti (legacy).
  if (!idConsultant) return runQuery(null)

  const envCol = process.env.GESTIONALE_MOVIMENTI_COL_VENDITORE?.trim()
  const colsToTry = envCol ? [envCol, "IDVenditore"] : ["IDVenditore"]
  for (const col of colsToTry) {
    try {
      const sum = await runQuery(col)
      if (sum !== 0) return sum
    } catch {
      // skip
    }
  }
  return 0
}

/** Totale vendite del mese (1–30/31, stessa logica report). Giorno non usato: sempre mese intero. */
export async function getVenditeTotaleMese(
  anno: number,
  mese: number,
  _giorno?: number,
  idConsultant?: string
): Promise<number> {
  const p = await getPool()
  if (!p) return 0
  try {
    return await queryVenditeSum(p, anno, mese, undefined, idConsultant)
  } catch {
    return 0
  }
}

/** Euro cross (rate mese + future) per intervallo; 0 se pagamenti non disponibili. */
async function queryVenditeCrossEuroRange(
  p: sql.ConnectionPool,
  from: string,
  to: string,
  idConsultant?: string
): Promise<number> {
  if ((process.env.GESTIONALE_VENDITE_DASHBOARD_INCLUDE_CROSS ?? "true").toLowerCase() === "false") {
    return 0
  }
  if (!idConsultant) return 0
  try {
    return await queryVenditeCrossTotaleDaLogPagamenti(p, from, to, idConsultant)
  } catch {
    return 0
  }
}

/** Totale € periodo [from,to]: Analisi (Totale view) + extra Cross non già nel venduto. */
export async function getVenditeTotaleEuroPeriodo(
  from: string,
  to: string,
  idConsultant?: string
): Promise<number> {
  const p = await getPool()
  if (!p) return 0
  return getVenditeTotaleConCrossNetto(p, from, to, idConsultant, () =>
    queryVenditeTotaleComeAndamento(p, from, to, idConsultant)
  )
}

/** Venduto base (senza extra Cross) nello stesso criterio di Andamento. */
export async function getVenditeBaseEuroPeriodo(
  from: string,
  to: string,
  idConsultant?: string
): Promise<number> {
  const p = await getPool()
  if (!p) return 0
  try {
    return await queryVenditeTotaleComeAndamento(p, from, to, idConsultant)
  } catch {
    return 0
  }
}

/**
 * Vendite SPA / Reformer / ESTIVO (stesso criterio della pagina Attivi).
 * SPA = percorso SPA + PREMIUM nuovi/rinnovi; ESTIVO = piscina esterna/parco + GOLD;
 * Reformer = solo pacchetti Reformer. Una riga per iscrizione: count + somma Totale.
 */
export async function getVenditeIncentivoLinea(
  from: string,
  to: string,
  kind: IncentivoLineaKind,
  idConsultant?: string
): Promise<{ n: number; euro: number }> {
  const empty = { n: 0, euro: 0 }
  const p = await getPool()
  if (!p) return empty
  try {
    const viewCfg = getViewVenditeGestionale()
    const ids = idConsultant ? parseConsultantIds(idConsultant) : []
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    ids.forEach((id, i) => req.input(`id${i}`, sql.Int, id))

    const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
    const dateExpr = (col: string) =>
      dateShiftH
        ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
        : `CAST(${col} AS DATE)`

    const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
    const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"
    const blob = `UPPER(LTRIM(RTRIM(
      COALESCE(R.[CategoriaAbbonamentoDescrizione], N'') + N' ' +
      COALESCE(R.[AbbonamentoDescrizione], N'') + N' ' +
      COALESCE(R.[MacroCategoriaAbbonamentoDescrizione], N'') + N' ' +
      COALESCE(R.[CategoriaDescrizione], N'')
    )))`
    const kindWhere = sqlWhereIncentivoLinea(blob, kind)
    const consultantFilter =
      ids.length > 0 ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})` : ""

    const r = await req.query(
      `;WITH Righe AS (
         SELECT
           R.[${viewCfg.colJoin}] AS ID,
           TRY_CONVERT(float, R.[${colTotale}]) AS TotaleEuro
         FROM [${viewCfg.view}] R
         WHERE ${dateExpr("R.[DataOperazione]")} >= CAST(@from AS DATE)
           AND ${dateExpr("R.[DataOperazione]")} <= CAST(@to AS DATE)
           ${consultantFilter}
           AND ${kindWhere}
           AND ${blob} NOT LIKE N'%DANZA%'
           AND ${blob} NOT LIKE N'%TESSERAMENT%'
       ),
       PerIscrizione AS (
         SELECT ID, MAX(TotaleEuro) AS TotaleEuro
         FROM Righe
         GROUP BY ID
       )
       SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(TotaleEuro, 0)), 0) AS euro
       FROM PerIscrizione;`
    )
    const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
    return {
      n: Number(row?.n ?? row?.N ?? 0) || 0,
      euro: Math.round((Number(row?.euro ?? row?.Euro ?? 0) || 0) * 100) / 100,
    }
  } catch {
    return empty
  }
}

/** Consuntivo progressivo: vendite da inizio mese fino a giorno (incluso). Usare per "entrate mese" alla data di oggi. */
export async function getVenditeProgressivoMese(
  anno: number,
  mese: number,
  giorno: number,
  idConsultant?: string
): Promise<number> {
  const ultimoGiorno = new Date(anno, mese, 0).getDate()
  const g = Math.min(Math.max(1, giorno), ultimoGiorno)
  const from = `${anno}-${String(mese).padStart(2, "0")}-01`
  const to = `${anno}-${String(mese).padStart(2, "0")}-${String(g).padStart(2, "0")}`
  return getVenditeTotaleEuroPeriodo(from, to, idConsultant)
}

/** Totale vendite del giorno (calcolo in SQL). Allineato a getVenditeProgressivoMese per lo stesso giorno (base + cross). */
export async function getVenditeTotaleGiorno(
  anno: number,
  mese: number,
  giorno: number,
  idConsultant?: string
): Promise<number> {
  const dayIso = `${anno}-${String(mese).padStart(2, "0")}-${String(giorno).padStart(2, "0")}`
  return getVenditeTotaleEuroPeriodo(dayIso, dayIso, idConsultant)
}

/** Totali per mese per un anno (per storico), calcolo in SQL. */
export async function getVenditePerMeseAnno(
  anno: number,
  idConsultant?: string,
  opts?: { throughMonth?: number }
): Promise<{ mese: number; totale: number }[]> {
  const p = await getPool()
  if (!p) return []
  try {
    const through = Math.min(12, Math.max(1, opts?.throughMonth ?? 12))
    const from = `${anno}-01-01`
    const ultimo = new Date(anno, through, 0).getDate()
    const to = `${anno}-${String(through).padStart(2, "0")}-${String(ultimo).padStart(2, "0")}`
    const fetched = await queryVenditeTotaleComeAndamentoPerMesi(p, from, to, idConsultant)
    const extraByMese = new Map<number, number>()
    try {
      const cross = await getVenditeCrossElenco(from, to, idConsultant, p)
      for (const row of cross.rows) {
        if (row.giaNelVenduto) continue
        const m = Number(String(row.dataCross).slice(5, 7))
        if (!Number.isFinite(m) || m < 1 || m > 12) continue
        extraByMese.set(m, (extraByMese.get(m) ?? 0) + row.totale)
      }
    } catch {
      /* extra cross opzionale */
    }
    const map = new Map(fetched.map((r) => [r.mese, r.totale]))
    return Array.from({ length: 12 }, (_, i) => {
      const mese = i + 1
      const base = mese <= through ? map.get(mese) ?? 0 : 0
      const extra = mese <= through ? extraByMese.get(mese) ?? 0 : 0
      return { mese, totale: Math.round((base + extra) * 100) / 100 }
    })
  } catch {
    return []
  }
}

/** Totali vendite per anno (admin/report): calcolo in SQL senza full scan in Node. */
export async function getVenditeTotaliPerAnno(
  idConsultant?: string
): Promise<{ anno: number; totale: number }[]> {
  const p = await getPool()
  if (!p) return []
  const tbl = defaultTables.movimentiVenduto
  const viewCfg = getViewVenditoreAbbonamento()
  const mapRows = (recordset: Record<string, unknown>[]) =>
    recordset
      .map((row) => ({
        anno: Number(row.Anno ?? row.anno),
        totale: Number(row.Totale ?? row.totale) || 0,
      }))
      .filter((x) => !Number.isNaN(x.anno))
      .sort((a, b) => a.anno - b.anno)

  if (viewCfg) {
    const ids = idConsultant ? parseConsultantIds(idConsultant) : []
    try {
      let req = p.request()
      ids.forEach((id, i) => {
        req = req.input(`id${i}`, sql.Int, id)
      })
      if (ids.length === 0) {
        const r = await req.query(
          `SELECT YEAR(M.[${COL_DATA}]) AS Anno, SUM(M.[${COL_IMPORTO}]) AS Totale
           FROM [${tbl}] M
           WHERE M.[${COL_IMPORTO}] <> 0
           GROUP BY YEAR(M.[${COL_DATA}])
           ORDER BY Anno`
        )
        return mapRows((r.recordset ?? []) as Record<string, unknown>[])
      }
      const idParams = ids.map((_, i) => `@id${i}`).join(", ")
      const idWhereR = ids.length === 1 ? `R.[${viewCfg.colId}] = @id0` : `R.[${viewCfg.colId}] IN (${idParams})`
      const matchCons = sqlMovimentoAttribuitoConsulente(viewCfg.view, viewCfg.colJoin, idWhereR, idParams)
      const r = await req.query(
        `SELECT YEAR(M.[${COL_DATA}]) AS Anno, SUM(M.[${COL_IMPORTO}]) AS Totale
         FROM [${tbl}] M
         WHERE M.[${COL_IMPORTO}] <> 0 AND ${matchCons}
         GROUP BY YEAR(M.[${COL_DATA}])
         ORDER BY Anno`
      )
      return mapRows((r.recordset ?? []) as Record<string, unknown>[])
    } catch {
      return []
    }
  }

  const envCol = process.env.GESTIONALE_MOVIMENTI_COL_VENDITORE?.trim()
  const colsToTry = idConsultant ? (envCol ? [envCol, "IDVenditore"] : ["IDVenditore"]) : [null]
  for (const consultantCol of colsToTry) {
    try {
      const req = p.request()
      if (consultantCol && idConsultant) {
        const { type, value } = idParamType(idConsultant)
        req.input("id", type, value)
      }
      const where =
        (consultantCol && idConsultant ? `[${consultantCol}] = @id AND ` : "") +
        `[${COL_IMPORTO}] > 0`
      const r = await req.query(
        `SELECT YEAR([${COL_DATA}]) AS Anno, SUM([${COL_IMPORTO}]) AS Totale
         FROM [${tbl}]
         WHERE ${where}
         GROUP BY YEAR([${COL_DATA}])
         ORDER BY Anno`
      )
      const rows = mapRows((r.recordset ?? []) as Record<string, unknown>[])
      if (!idConsultant || rows.length > 0) return rows
    } catch {
      // try next col
    }
  }
  return []
}

/** Distribuzione vendite adulti = Analisi abbonamenti (DataOperazione + Totale).
 *  Bambini: iscrizioni con vendita nel periodo e colonna Totale. */
export async function getVenditeMovimentiCategoriaDurata(
  from: string,
  to: string,
  idConsultant?: string,
  ambito: AndamentoAmbito = "adulti"
): Promise<{
  totalCount: number
  totalEuro: number
  crossEuro: number
  crossElencoEuro: number
  crossGiaNelVendutoEuro: number
  crossCount: number
  rows: { categoria: string; durataMesi: number | null; count: number; totalEuro: number }[]
  byAbbonamento: { abbonamento: string; count: number; totalEuro: number }[]
}> {
  const emptyAndamento = {
    totalCount: 0,
    totalEuro: 0,
    crossEuro: 0,
    crossElencoEuro: 0,
    crossGiaNelVendutoEuro: 0,
    crossCount: 0,
    rows: [] as { categoria: string; durataMesi: number | null; count: number; totalEuro: number }[],
    byAbbonamento: [] as { abbonamento: string; count: number; totalEuro: number }[],
  }
  const p = await getPool()
  if (!p) return emptyAndamento
  await resolveDanzaOpExcludeSpec()

  const tblM = defaultTables.movimentiVenduto
  const viewCfg = getViewVenditeGestionale()
  const strict = (process.env.MOVIMENTI_AGG_STRICT ?? "true").toLowerCase() !== "false"
  try {
    const ids = idConsultant ? parseConsultantIds(idConsultant) : []
    const excludeIds =
      ambito === "bambini" && ids.length === 0 ? await getIdVenditoriAdulti() : []

    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    ids.forEach((id, i) => req.input(`id${i}`, sql.Int, id))
    excludeIds.forEach((id, i) => req.input(`ex${i}`, sql.Int, id))

    const dateShiftH = Number(process.env.GESTIONALE_DATE_SHIFT_HOURS ?? "0") || 0
    const dateExpr = (col: string) =>
      dateShiftH
        ? `CAST(DATEADD(hour, ${Math.trunc(dateShiftH)}, ${col}) AS DATE)`
        : `CAST(${col} AS DATE)`

    const whereBase = `
      WHERE ${ambito === "bambini" ? "1=1" : `M.[${COL_IMPORTO}] <> 0`}
        AND ${dateExpr(`M.[${COL_DATA}]`)} >= CAST(@from AS DATE)
        AND ${dateExpr(`M.[${COL_DATA}]`)} <= CAST(@to AS DATE)
        ${sqlWhereTipoOperazioneMovimentoVendita("M")}
    `

    // Distribuzione come report: una volta per iscrizione (Totale view), non per movimento.
    const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
    const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"
    const durataCol = "Durata"
    const categoriaExpr = "COALESCE(R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione])"
    const categoriaOrAbbExpr =
      ambito === "bambini"
        ? `COALESCE(NULLIF(LTRIM(RTRIM(R.[AbbonamentoDescrizione])), N''), ${categoriaExpr}, R.[AbbonamentoDurataDescrizione])`
        : categoriaExpr
    const whereAndamentoEsclusioniView =
      ambito === "bambini"
        ? `
      AND UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) <> 'DANZA ADULTI'
      AND UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) NOT LIKE N'%CAMPUS%'
      ${whereExcludeDanzaEOperatoreArte("R")}
      ${whereAndamentoAmbito("R", ambito)}
    `
        : `
      AND UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) <> 'DANZA ADULTI'
      AND UPPER(LTRIM(RTRIM(COALESCE(${categoriaExpr}, '')))) NOT LIKE N'%CAMPUS%'
      ${whereExcludeDanzaEOperatoreArte("R")}
      ${whereExcludeAbbonamentoDurataTesseramentoGare("R")}
      ${whereExcludeAbbonamentiSpecificiIds("R")}
    `
    const consultantFilter =
      ids.length > 0
        ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})`
        : excludeIds.length > 0
          ? ` AND R.[${viewCfg.colId}] NOT IN (${excludeIds.map((_, i) => `@ex${i}`).join(", ")})`
          : ""

    if (ambito === "bambini") {
      // Come il gestionale «Analisi abbonamenti»: 1 riga = 1 iscrizione, euro = Totale (non somma movimenti).
      const r = await req.query(
        `;WITH Temp_Stampe AS (
           SELECT DISTINCT M.[${COL_ISCRIZIONE}] AS ID
           FROM [${tblM}] M
           ${whereBase}
         ),
         RigheView AS (
           SELECT
             R.[${viewCfg.colJoin}] AS ID,
             ${categoriaOrAbbExpr} AS Categoria,
             TRY_CONVERT(float, R.[${colTotale}]) AS TotaleEuro
           FROM [${viewCfg.view}] R
           INNER JOIN Temp_Stampe T ON T.ID = R.[${viewCfg.colJoin}]
           WHERE 1=1
             ${consultantFilter}
             ${whereAndamentoEsclusioniView}
         ),
         PerIscrizione AS (
           SELECT
             ID,
             Categoria,
             MAX(TotaleEuro) AS TotaleEuro
           FROM RigheView
           GROUP BY ID, Categoria
         )
         SELECT
           Categoria,
           COUNT(*) AS count,
           SUM(COALESCE(TotaleEuro, 0)) AS totalEuro
         FROM PerIscrizione
         GROUP BY Categoria
         ORDER BY count DESC;`
      )
      const rows = (r.recordset ?? []).map((row) => ({
        categoria: String(row.Categoria ?? "").trim() || "palestra",
        durataMesi: null as number | null,
        count: Number(row.count ?? row.Count ?? 0) || 0,
        totalEuro: Number(row.totalEuro ?? row.totaleEuro ?? 0) || 0,
      }))
      const rate = await getAgonismoCategorieRateNelPeriodo(from, to, {
        includeIds: ids.length > 0 ? ids : undefined,
        excludeIds: ids.length > 0 ? undefined : excludeIds,
      })
      if (rate.count > 0 || rate.totalEuro > 0) {
        rows.push({
          categoria: "AGONISMO CATEGORIE",
          durataMesi: null,
          count: rate.count,
          totalEuro: rate.totalEuro,
        })
      }
      const totalCount = rows.reduce((s, row) => s + row.count, 0)
      const totalEuro = rows.reduce((s, row) => s + row.totalEuro, 0)
      return {
        totalCount,
        totalEuro,
        crossEuro: 0,
        crossElencoEuro: 0,
        crossGiaNelVendutoEuro: 0,
        crossCount: 0,
        rows,
        byAbbonamento: [],
      }
    }

    const rTotal = await req.query(
      `SELECT COUNT(*) AS totalCount
       FROM [${viewCfg.view}] R
       WHERE ${dateExpr("R.[DataOperazione]")} >= CAST(@from AS DATE)
         AND ${dateExpr("R.[DataOperazione]")} <= CAST(@to AS DATE)
         ${consultantFilter}
         ${whereAndamentoAdultiAnalisiView("R", categoriaExpr)}
         ${whereExcludeUispTesseramenti("R", categoriaExpr)}`
    )

    const r = await req.query(
      `SELECT
         ${categoriaOrAbbExpr} AS Categoria,
         R.[${durataCol}] AS DurataMesi,
         COUNT(*) AS count,
         COALESCE(SUM(TRY_CONVERT(float, R.[${colTotale}])), 0) AS totalEuro
       FROM [${viewCfg.view}] R
       WHERE ${dateExpr("R.[DataOperazione]")} >= CAST(@from AS DATE)
         AND ${dateExpr("R.[DataOperazione]")} <= CAST(@to AS DATE)
         ${consultantFilter}
         ${whereAndamentoAdultiAnalisiView("R", categoriaExpr)}
         ${whereExcludeUispTesseramenti("R", categoriaExpr)}
       GROUP BY ${categoriaOrAbbExpr}, R.[${durataCol}]
       ORDER BY count DESC;`
    )

    const rAbb = await req.query(
      `SELECT
         COALESCE(R.[AbbonamentoDurataDescrizione], R.[AbbonamentoDescrizione], ${categoriaExpr}) AS Abbonamento,
         COUNT(*) AS count,
         COALESCE(SUM(TRY_CONVERT(float, R.[${colTotale}])), 0) AS totalEuro
       FROM [${viewCfg.view}] R
       WHERE ${dateExpr("R.[DataOperazione]")} >= CAST(@from AS DATE)
         AND ${dateExpr("R.[DataOperazione]")} <= CAST(@to AS DATE)
         ${consultantFilter}
         ${whereAndamentoAdultiAnalisiView("R", categoriaExpr)}
         ${whereExcludeUispTesseramenti("R", categoriaExpr)}
       GROUP BY COALESCE(R.[AbbonamentoDurataDescrizione], R.[AbbonamentoDescrizione], ${categoriaExpr})
       ORDER BY totalEuro DESC;`
    )

    const totalCount = Number(rTotal.recordset?.[0]?.totalCount ?? 0) || 0
    const rows = (r.recordset ?? []).map((row) => {
      const durataRaw = row.DurataMesi == null ? null : Number(row.DurataMesi)
      const durataMesi =
        durataRaw == null || Number.isNaN(durataRaw) || durataRaw === -1 ? null : durataRaw
      return {
        categoria: String(row.Categoria ?? "").toLowerCase().trim() || "palestra",
        durataMesi,
        count: Number(row.count ?? row.Count ?? 0) || 0,
        totalEuro: Number(row.totalEuro ?? row.totaleEuro ?? 0) || 0,
      }
    })

    const byAbbonamento = (rAbb.recordset ?? []).map((row) => ({
      abbonamento: String(row.Abbonamento ?? "").trim() || "—",
      count: Number(row.count ?? row.Count ?? 0) || 0,
      totalEuro: Number(row.totalEuro ?? row.totaleEuro ?? 0) || 0,
    }))

    let crossEuro = 0
    let crossElencoEuro = 0
    let crossGiaNelVendutoEuro = 0
    let crossCount = 0
    if (ambito === "adulti") {
      try {
        if (idConsultant) {
          const cross = await getVenditeCrossElenco(from, to, idConsultant, p)
          crossElencoEuro = cross.totale
          crossGiaNelVendutoEuro = cross.totaleGiaNelConsuntivo
          crossCount = cross.rows.length
          crossEuro = cross.totaleExtra
          if (cross.totaleExtra > 0.005) {
            rows.push({
              categoria: "Cross",
              durataMesi: null,
              count: cross.extraCount,
              totalEuro: cross.totaleExtra,
            })
          }
        }
      } catch {
        /* extra Cross opzionale */
      }
    }
    const totalEuro = rows.reduce((s, row) => s + row.totalEuro, 0)
    const totalCountFromRows = rows.reduce((s, row) => s + row.count, 0)

    return {
      totalCount: totalCountFromRows || totalCount,
      totalEuro,
      crossEuro,
      crossElencoEuro,
      crossGiaNelVendutoEuro,
      crossCount,
      rows,
      byAbbonamento,
    }
  } catch (e) {
    if (strict) throw e
    // Fallback: se il DB non ha Categoria/IDDurata con questi nomi, ritorniamo vuoto e usiamo mock lato UI.
    return emptyAndamento
  }
}

const ZERO_VENDITE_RANGE_VIEW = { ok: false as const, totaleEuro: 0 }

/**
 * Produzione € su intervallo [from,to]: **SUM(M.Importo)** movimenti join view venditore.
 * Allineato alla dashboard solo se `GESTIONALE_VENDITE_BY_MOVIMENTO=true`; altrimenti il report usa
 * `getVenditeProgressivoMese` (Totale per iscrizione / Temp_Stampe come il gestionale).
 */
export async function getVenditeTotaleRangeView(
  from: string,
  to: string,
  idConsultant?: string
): Promise<{ ok: true; totaleEuro: number } | typeof ZERO_VENDITE_RANGE_VIEW> {
  const p = await getPool()
  if (!p) return ZERO_VENDITE_RANGE_VIEW
  const viewCfg = getViewVenditoreAbbonamento()
  if (!viewCfg || !idConsultant) return ZERO_VENDITE_RANGE_VIEW
  const ids = parseConsultantIds(idConsultant)
  if (ids.length === 0) return ZERO_VENDITE_RANGE_VIEW
  try {
    const view = viewCfg.view
    const colId = viewCfg.colId
    const colJoin = viewCfg.colJoin
    const idParams = ids.map((_, i) => `@id${i}`).join(", ")
    const idWhereR = ids.length === 1 ? `R.[${colId}] = @id0` : `R.[${colId}] IN (${idParams})`
    const tblM = defaultTables.movimentiVenduto
    const matchCons = sqlMovimentoAttribuitoConsulente(view, colJoin, idWhereR, idParams)
    let req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    ids.forEach((id, i) => {
      req = req.input(`id${i}`, sql.Int, id)
    })
    const r = await req.query(
      `SELECT COALESCE(SUM(M.[${COL_IMPORTO}]), 0) AS Totale
       FROM [${tblM}] M
       WHERE M.[${COL_IMPORTO}] <> 0
         AND CAST(M.[${COL_DATA}] AS DATE) >= CAST(@from AS DATE)
         AND CAST(M.[${COL_DATA}] AS DATE) <= CAST(@to AS DATE)
         AND ${matchCons}`
    )
    const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
    return { ok: true, totaleEuro: Number(row?.Totale ?? row?.totale) || 0 }
  } catch {
    return ZERO_VENDITE_RANGE_VIEW
  }
}

const ZERI_CONTEGGI_REPORT = { ok: false as const, clientiNuovi: 0, rinnovi: 0, invitoClienti: 0 }

/**
 * Conteggi report (nuovi / rinnovi / invito) allineati a «Andamento vendite»:
 * stesso join MovimentiVenduto → view venditore, data su movimento (Importo>0), stessi filtri tesseramenti ed esclusioni categoria.
 * Macro: NUOVI, GOLD ESTIVO, GOLD ESITVO, GOLD PREMIUM; RINNOVI; categoria abbonamento = INVITO.
 */
export async function getReportConteggiAndamento(
  from: string,
  to: string,
  idConsultant?: string
): Promise<{ ok: true; clientiNuovi: number; rinnovi: number; invitoClienti: number } | typeof ZERI_CONTEGGI_REPORT> {
  const p = await getPool()
  if (!p) return ZERI_CONTEGGI_REPORT

  const tblM = defaultTables.movimentiVenduto
  const viewCfg = getViewVenditoreAbbonamento()
  const strict = (process.env.MOVIMENTI_AGG_STRICT ?? "true").toLowerCase() !== "false"
  const colMacro = process.env.GESTIONALE_VIEW_COL_MACRO?.trim() ?? "MacroCategoriaAbbonamentoDescrizione"

  if (!viewCfg) return ZERI_CONTEGGI_REPORT

  try {
    const ids = idConsultant ? parseConsultantIds(idConsultant) : []
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    ids.forEach((id, i) => req.input(`id${i}`, sql.Int, id))

    const whereBase = `
      WHERE M.[${COL_IMPORTO}] <> 0
        AND CAST(M.[${COL_DATA}] AS DATE) >= CAST(@from AS DATE)
        AND CAST(M.[${COL_DATA}] AS DATE) <= CAST(@to AS DATE)
    `

    const upperCatAbbonExpr = "UPPER(COALESCE(R.[CategoriaAbbonamentoDescrizione], ''))"
    const upperCatExpr = "UPPER(COALESCE(R.[CategoriaDescrizione], ''))"
    const upperMacroExpr = `UPPER(LTRIM(RTRIM(COALESCE(R.[${colMacro}], ''))))`

    const whereTesseramento = `
      AND COALESCE(R.[IDCategoriaUtente], -1) <> 19
      AND ${upperCatAbbonExpr} NOT LIKE '%TESSERAMENT%'
      AND NOT (${upperCatAbbonExpr} LIKE '%ASI%' AND ${upperCatAbbonExpr} LIKE '%ISCRIZIONE%')
      AND ${upperCatExpr} NOT LIKE '%TESSERAMENT%'
      AND NOT (${upperCatExpr} LIKE '%ASI%' AND ${upperCatExpr} LIKE '%ISCRIZIONE%')
      AND ${upperCatExpr} NOT LIKE '%VARIE%'
    `
    const whereCategorieEscluse = `
      AND ${upperCatAbbonExpr} NOT LIKE '%DANZA%'
      AND ${upperCatExpr} NOT LIKE '%DANZA%'
      AND ${upperCatAbbonExpr} NOT LIKE '%CAMPUS%'
      AND ${upperCatExpr} NOT LIKE '%CAMPUS%'
      AND ${upperCatAbbonExpr} NOT LIKE '%ACQUATIC%'
      AND ${upperCatExpr} NOT LIKE '%ACQUATIC%'
      -- "Scuola nuoto" di solito è bambini: escludiamo salvo casi esplicitamente adulti/master.
      AND NOT (
        (${upperCatAbbonExpr} LIKE '%SCUOLA%' AND ${upperCatAbbonExpr} LIKE '%NUOT%')
        AND ${upperCatAbbonExpr} NOT LIKE '%ADULT%'
        AND ${upperCatAbbonExpr} NOT LIKE '%MASTER%'
      )
      AND NOT (
        (${upperCatExpr} LIKE '%SCUOLA%' AND ${upperCatExpr} LIKE '%NUOT%')
        AND ${upperCatExpr} NOT LIKE '%ADULT%'
        AND ${upperCatExpr} NOT LIKE '%MASTER%'
      )
    `

    const consultantFilter =
      idConsultant && ids.length > 0
        ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})`
        : ""

    const upperCategoriaInvito =
      "UPPER(LTRIM(RTRIM(COALESCE(R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione], ''))))"
    // Normalizza (toglie spazi e underscore) per confronti robusti con valori tipo "SETTIMANA PROVA INGRESSI".
    const normMacroNoSpace = `REPLACE(REPLACE(${upperMacroExpr}, N' ', N''), N'_', N'')`
    const normCatNoSpace = `REPLACE(REPLACE(${upperCategoriaInvito}, N' ', N''), N'_', N'')`

    const r = await req.query(
      `SELECT
        COUNT(DISTINCT CASE
          WHEN ${upperMacroExpr} IN (N'NUOVI', N'GOLD ESTIVO', N'GOLD ESITVO', N'GOLD PREMIUM')
          THEN M.[${COL_ISCRIZIONE}] END) AS clientiNuovi,
        COUNT(DISTINCT CASE
          WHEN ${upperMacroExpr} = N'RINNOVI'
          THEN M.[${COL_ISCRIZIONE}] END) AS rinnovi,
        0 AS invitoClienti
      FROM [${tblM}] M
      INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = M.[${COL_ISCRIZIONE}]
      ${whereBase}
      ${consultantFilter}
      ${whereTesseramento}
      ${whereCategorieEscluse}
      ${whereExcludeAbbonamentoDurataTesseramentoGare("R")}
      ${whereExcludeAbbonamentiSpecificiIds("R")}`
    )

    const row = (r.recordset ?? [])[0] as Record<string, unknown> | undefined
    // INVITO: sono abbonamenti a importo 0 (es. PROVE), quindi NON passano da MovimentiVenduto.Importo > 0.
    // Li contiamo da tabella/vista abbonamenti (es. RVW_AbbonamentiUtenti) join view venditore.
    // Nota DB: su RVW_AbbonamentiUtenti la data è spesso DataOperazione (non DataInizio).
    const tblA = getAbbonamentiTableName()
    // In RVW_AbbonamentiUtenti: MacroCategoriaAbbonamentoDescrizione può essere "NUOVI",
    // mentre CategoriaAbbonamentoDescrizione è "INVITO" (come da export gestionale).
    const upperCatAbbExpr =
      "UPPER(LTRIM(RTRIM(COALESCE(A.[CategoriaAbbonamentoDescrizione], A.[CategoriaDescrizione], R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione], ''))))"
    const normCatAbbNoSpace = `REPLACE(REPLACE(${upperCatAbbExpr}, N' ', N''), N'_', N'')`
    const upperAbbDescExpr = "UPPER(LTRIM(RTRIM(COALESCE(A.[AbbonamentoDescrizione], ''))))"
    const upperDurataExpr = "UPPER(LTRIM(RTRIM(COALESCE(A.[AbbonamentoDurataDescrizione], ''))))"
    const totExpr = "TRY_CONVERT(float, COALESCE(A.[Totale], A.[Importo], 0))"
    const inv = await req.query(
      `SELECT COUNT(DISTINCT A.[IDIscrizione]) AS invitoClienti
       FROM [${tblA}] A
       INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = A.[IDIscrizione]
       WHERE CAST(A.[DataOperazione] AS DATE) >= CAST(@from AS DATE)
         AND CAST(A.[DataOperazione] AS DATE) <= CAST(@to AS DATE)
         AND ${totExpr} = 0
         AND ${normCatAbbNoSpace} = N'INVITO'
         AND ${upperAbbDescExpr} = N'PROVE'
         AND ${upperDurataExpr} = N'SETTIMANA PROVA INGRESSI'` +
        (idConsultant && ids.length > 0 ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})` : "")
    )
    const invRow = (inv.recordset ?? [])[0] as Record<string, unknown> | undefined
    return {
      ok: true,
      clientiNuovi: Number(row?.clientiNuovi ?? row?.ClientiNuovi ?? 0) || 0,
      rinnovi: Number(row?.rinnovi ?? row?.Rinnovi ?? 0) || 0,
      invitoClienti: Number(invRow?.invitoClienti ?? invRow?.InvitoClienti ?? 0) || 0,
    }
  } catch (e) {
    if (strict) throw e
    return ZERI_CONTEGGI_REPORT
  }
}

export type ReportMovimentoDettaglioRow = {
  data: string
  cliente: string
  abbonamento: string
  importo: number
}

const EMPTY_REPORT_MOVIMENTI = { ok: false as const, rows: [] as ReportMovimentoDettaglioRow[], totaleEuro: 0 }

/** Elenco movimenti report (nuovi / rinnovi), stessi filtri di `getReportConteggiAndamento`. */
export async function getReportMovimentiElenco(
  from: string,
  to: string,
  idConsultant: string | undefined,
  tipo: "clientiNuovi" | "rinnovi"
): Promise<{ ok: true; rows: ReportMovimentoDettaglioRow[]; totaleEuro: number } | typeof EMPTY_REPORT_MOVIMENTI> {
  const p = await getPool()
  if (!p) return EMPTY_REPORT_MOVIMENTI

  const tblM = defaultTables.movimentiVenduto
  const viewCfg = getViewVenditoreAbbonamento()
  const strict = (process.env.MOVIMENTI_AGG_STRICT ?? "true").toLowerCase() !== "false"
  const colMacro = process.env.GESTIONALE_VIEW_COL_MACRO?.trim() ?? "MacroCategoriaAbbonamentoDescrizione"
  const rawTot = process.env.GESTIONALE_VIEW_COL_TOTALE?.trim()
  const colTotale = rawTot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTot) ? rawTot : "Totale"

  if (!viewCfg) return EMPTY_REPORT_MOVIMENTI

  try {
    const ids = idConsultant ? parseConsultantIds(idConsultant) : []
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    ids.forEach((id, i) => req.input(`id${i}`, sql.Int, id))

    const whereBase = `
      WHERE M.[${COL_IMPORTO}] <> 0
        AND CAST(M.[${COL_DATA}] AS DATE) >= CAST(@from AS DATE)
        AND CAST(M.[${COL_DATA}] AS DATE) <= CAST(@to AS DATE)
    `
    const upperCatAbbonExpr = "UPPER(COALESCE(R.[CategoriaAbbonamentoDescrizione], ''))"
    const upperCatExpr = "UPPER(COALESCE(R.[CategoriaDescrizione], ''))"
    const upperMacroExpr = `UPPER(LTRIM(RTRIM(COALESCE(R.[${colMacro}], ''))))`
    const whereTesseramento = `
      AND COALESCE(R.[IDCategoriaUtente], -1) <> 19
      AND ${upperCatAbbonExpr} NOT LIKE '%TESSERAMENT%'
      AND NOT (${upperCatAbbonExpr} LIKE '%ASI%' AND ${upperCatAbbonExpr} LIKE '%ISCRIZIONE%')
      AND ${upperCatExpr} NOT LIKE '%TESSERAMENT%'
      AND NOT (${upperCatExpr} LIKE '%ASI%' AND ${upperCatExpr} LIKE '%ISCRIZIONE%')
      AND ${upperCatExpr} NOT LIKE '%VARIE%'
    `
    const whereCategorieEscluse = `
      AND ${upperCatAbbonExpr} NOT LIKE '%DANZA%'
      AND ${upperCatExpr} NOT LIKE '%DANZA%'
      AND ${upperCatAbbonExpr} NOT LIKE '%CAMPUS%'
      AND ${upperCatExpr} NOT LIKE '%CAMPUS%'
      AND ${upperCatAbbonExpr} NOT LIKE '%ACQUATIC%'
      AND ${upperCatExpr} NOT LIKE '%ACQUATIC%'
      AND NOT (
        (${upperCatAbbonExpr} LIKE '%SCUOLA%' AND ${upperCatAbbonExpr} LIKE '%NUOT%')
        AND ${upperCatAbbonExpr} NOT LIKE '%ADULT%'
        AND ${upperCatAbbonExpr} NOT LIKE '%MASTER%'
      )
      AND NOT (
        (${upperCatExpr} LIKE '%SCUOLA%' AND ${upperCatExpr} LIKE '%NUOT%')
        AND ${upperCatExpr} NOT LIKE '%ADULT%'
        AND ${upperCatExpr} NOT LIKE '%MASTER%'
      )
    `
    const consultantFilter =
      idConsultant && ids.length > 0
        ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})`
        : ""
    const macroFilter =
      tipo === "clientiNuovi"
        ? `${upperMacroExpr} IN (N'NUOVI', N'GOLD ESTIVO', N'GOLD ESITVO', N'GOLD PREMIUM')`
        : `${upperMacroExpr} = N'RINNOVI'`

    const r = await req.query(
      `;WITH Righe AS (
        SELECT
          M.[${COL_ISCRIZIONE}] AS IDIscrizione,
          CONVERT(varchar(10), CAST(M.[${COL_DATA}] AS DATE), 23) AS DataMov,
          LTRIM(RTRIM(COALESCE(R.[Cognome], N'') + N' ' + COALESCE(R.[Nome], N''))) AS Cliente,
          LTRIM(RTRIM(COALESCE(R.[AbbonamentoDescrizione], R.[AbbonamentoDurataDescrizione], N''))) AS Abbonamento,
          TRY_CONVERT(float, R.[${colTotale}]) AS Importo
        FROM [${tblM}] M
        INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = M.[${COL_ISCRIZIONE}]
        ${whereBase}
        ${consultantFilter}
        ${whereTesseramento}
        ${whereCategorieEscluse}
        AND ${macroFilter}
        ${whereExcludeAbbonamentoDurataTesseramentoGare("R")}
        ${whereExcludeAbbonamentiSpecificiIds("R")}
      ),
      PerIscrizione AS (
        SELECT
          IDIscrizione,
          MAX(DataMov) AS DataMov,
          MAX(Cliente) AS Cliente,
          MAX(Abbonamento) AS Abbonamento,
          MAX(Importo) AS Importo
        FROM Righe
        GROUP BY IDIscrizione
      )
      SELECT DataMov, Cliente, Abbonamento, Importo
      FROM PerIscrizione
      ORDER BY DataMov DESC, Cliente`
    )
    const rows: ReportMovimentoDettaglioRow[] = (r.recordset ?? []).map((row: Record<string, unknown>) => ({
      data: String(row.DataMov ?? row.datamov ?? "").trim(),
      cliente: String(row.Cliente ?? row.cliente ?? "").trim(),
      abbonamento: String(row.Abbonamento ?? row.abbonamento ?? "").trim(),
      importo: Math.round((Number(row.Importo ?? row.importo) || 0) * 100) / 100,
    }))
    const totaleEuro = Math.round(rows.reduce((s, x) => s + x.importo, 0) * 100) / 100
    return { ok: true, rows, totaleEuro }
  } catch (e) {
    if (strict) throw e
    return EMPTY_REPORT_MOVIMENTI
  }
}

/** Elenco inviti (PROVE / importo 0), stessi filtri del conteggio report. */
export async function getReportInvitoElenco(
  from: string,
  to: string,
  idConsultant: string | undefined
): Promise<{ ok: true; rows: ReportMovimentoDettaglioRow[]; totaleEuro: number } | typeof EMPTY_REPORT_MOVIMENTI> {
  const p = await getPool()
  if (!p) return EMPTY_REPORT_MOVIMENTI
  const viewCfg = getViewVenditoreAbbonamento()
  if (!viewCfg) return EMPTY_REPORT_MOVIMENTI
  const tblA = getAbbonamentiTableName()
  const strict = (process.env.MOVIMENTI_AGG_STRICT ?? "true").toLowerCase() !== "false"
  try {
    const ids = idConsultant ? parseConsultantIds(idConsultant) : []
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    ids.forEach((id, i) => req.input(`id${i}`, sql.Int, id))
    const upperCatAbbExpr =
      "UPPER(LTRIM(RTRIM(COALESCE(A.[CategoriaAbbonamentoDescrizione], A.[CategoriaDescrizione], R.[CategoriaAbbonamentoDescrizione], R.[CategoriaDescrizione], ''))))"
    const normCatAbbNoSpace = `REPLACE(REPLACE(${upperCatAbbExpr}, N' ', N''), N'_', N'')`
    const upperAbbDescExpr = "UPPER(LTRIM(RTRIM(COALESCE(A.[AbbonamentoDescrizione], ''))))"
    const upperDurataExpr = "UPPER(LTRIM(RTRIM(COALESCE(A.[AbbonamentoDurataDescrizione], ''))))"
    const totExpr = "TRY_CONVERT(float, COALESCE(A.[Totale], A.[Importo], 0))"
    const consultantFilter =
      idConsultant && ids.length > 0
        ? ` AND R.[${viewCfg.colId}] IN (${ids.map((_, i) => `@id${i}`).join(", ")})`
        : ""
    const r = await req.query(
      `SELECT DISTINCT
        CONVERT(varchar(10), CAST(A.[DataOperazione] AS DATE), 23) AS DataMov,
        LTRIM(RTRIM(COALESCE(R.[Cognome], N'') + N' ' + COALESCE(R.[Nome], N''))) AS Cliente,
        LTRIM(RTRIM(COALESCE(A.[AbbonamentoDescrizione], A.[AbbonamentoDurataDescrizione], N''))) AS Abbonamento,
        ${totExpr} AS Importo
      FROM [${tblA}] A
      INNER JOIN [${viewCfg.view}] R ON R.[${viewCfg.colJoin}] = A.[IDIscrizione]
      WHERE CAST(A.[DataOperazione] AS DATE) >= CAST(@from AS DATE)
        AND CAST(A.[DataOperazione] AS DATE) <= CAST(@to AS DATE)
        AND ${totExpr} = 0
        AND ${normCatAbbNoSpace} = N'INVITO'
        AND ${upperAbbDescExpr} = N'PROVE'
        AND ${upperDurataExpr} = N'SETTIMANA PROVA INGRESSI'
        ${consultantFilter}
      ORDER BY DataMov DESC, Cliente`
    )
    const rows: ReportMovimentoDettaglioRow[] = (r.recordset ?? []).map((row: Record<string, unknown>) => ({
      data: String(row.DataMov ?? row.datamov ?? "").trim(),
      cliente: String(row.Cliente ?? row.cliente ?? "").trim(),
      abbonamento: String(row.Abbonamento ?? row.abbonamento ?? "").trim(),
      importo: Math.round((Number(row.Importo ?? row.importo) || 0) * 100) / 100,
    }))
    return { ok: true, rows, totaleEuro: 0 }
  } catch (e) {
    if (strict) throw e
    return EMPTY_REPORT_MOVIMENTI
  }
}

const ZERO_CROSS_LOG = { ok: false as const, rows: [] as { idVenditore: number; cnt: number }[] }

/**
 * Conteggi "passaggio a CROSS" da log gestionale: righe in RVW_LogUtenti con modifica tipo abbonamento
 * e testo che contiene CROSS, aggregate per ID venditore (stessa view di `getReportConteggiAndamento`).
 * Attribuzione: ultima iscrizione (IDIscrizione DESC) del cliente collegato al log.
 */
export async function getCrossAbbonamentiDaLogByVenditore(
  from: string,
  to: string
): Promise<{ ok: true; rows: { idVenditore: number; cnt: number }[] } | typeof ZERO_CROSS_LOG> {
  const p = await getPool()
  if (!p) return ZERO_CROSS_LOG
  const viewCfg = getViewVenditoreAbbonamento()
  if (!viewCfg) return ZERO_CROSS_LOG
  const tblA = getAbbonamentiTableName()
  const tblU = defaultTables.clienti
  const logName = getLogUtentiViewName()
  const lq = qualifySqlObject(logName)
  const colId = viewCfg.colId
  const colJoin = viewCfg.colJoin
  const strict = (process.env.GESTIONALE_LOG_CROSS_STRICT ?? "true").toLowerCase() !== "false"
  try {
    // Opzione A: tutti i cambi tipo abbonamento (esclusi tesseramenti), senza token dedicati.
    const req = p.request().input("from", sql.VarChar(10), from).input("to", sql.VarChar(10), to)
    const r = await req.query(
      `;WITH LF AS (
        SELECT
          L.[IDUtente],
          L.[Cognome],
          L.[Nome],
          L.[DataOperazione],
          L.[AppLogDescrizione]
        FROM ${lq.query} L
        WHERE CAST(L.[DataOperazione] AS DATE) >= CAST(@from AS DATE)
          AND CAST(L.[DataOperazione] AS DATE) <= CAST(@to AS DATE)
          AND (
            L.[AppLogDescrizione] LIKE N'%ABBONAMENTO MODIFICA:%cambiato tipo abbonamento%'
            OR L.[AppLogDescrizione] LIKE N'%ABBONAMENTO MODIFICA:%cambiato tipo%Abbonamento%'
          )
          -- Passaggi verso abbonamento CROSS (varianti testuali sul log gestionale).
          AND (
            UPPER(L.[AppLogDescrizione]) LIKE N'%CROSS%'
            OR UPPER(L.[AppLogDescrizione]) LIKE N'%ABBONAMENTO CROSS%'
            OR UPPER(L.[AppLogDescrizione]) LIKE N'%TIPO%ABBONAMENTO%CROSS%'
          )
          -- Escludi tesseramenti / iscrizioni (non sono passaggi CROSS utili al report)
          AND UPPER(L.[AppLogDescrizione]) NOT LIKE N'%TESSERAMENT%'
          AND NOT (UPPER(L.[AppLogDescrizione]) LIKE N'%ASI%' AND UPPER(L.[AppLogDescrizione]) LIKE N'%ISCRIZIONE%')
      )
      SELECT x._vid AS idVenditore, COUNT(*) AS cnt
      FROM LF
      CROSS APPLY (
        SELECT TOP 1 v.[${colId}] AS _vid
        FROM [${tblU}] u
        INNER JOIN [${tblA}] a ON a.[IDUtente] = u.[IDUtente]
        INNER JOIN [${viewCfg.view}] v ON v.[${colJoin}] = a.[IDIscrizione]
        WHERE (
            (LF.[IDUtente] IS NOT NULL AND u.[IDUtente] = LF.[IDUtente])
            OR (
              (LF.[IDUtente] IS NULL OR LTRIM(RTRIM(CAST(LF.[IDUtente] AS NVARCHAR(64)))) = N'')
              AND UPPER(LTRIM(RTRIM(ISNULL(u.[Cognome], N'')))) = UPPER(LTRIM(RTRIM(ISNULL(LF.[Cognome], N''))))
              AND UPPER(LTRIM(RTRIM(ISNULL(u.[Nome], N'')))) = UPPER(LTRIM(RTRIM(ISNULL(LF.[Nome], N''))))
            )
          )
          AND v.[${colId}] IS NOT NULL
        ORDER BY a.[IDIscrizione] DESC
      ) x
      GROUP BY x._vid`
    )
    const recordset = (r.recordset ?? []) as Record<string, unknown>[]
    const rows = recordset.map((row) => ({
      idVenditore: Number(row.idVenditore ?? row.IDVenditore ?? row.IdVenditore ?? 0) || 0,
      cnt: Number(row.cnt ?? row.Cnt ?? 0) || 0,
    })).filter((row) => row.idVenditore > 0)
    return { ok: true, rows }
  } catch (e) {
    if (strict) throw e
    return ZERO_CROSS_LOG
  }
}

export type AccessoUtenteRow = {
  idUtente?: string
  cognome?: string
  nome?: string
  dataEntrata?: string
  dataUscita?: string
  raw: Record<string, unknown>
}

export async function queryAccessiUtenti(params: { from: string; to: string }): Promise<AccessoUtenteRow[]> {
  const p = await getPool()
  if (!p) return []
  const view = getAccessiUtentiViewName()
  const vq = qualifySqlObject(view).query
  const strict = (process.env.ACCESSI_STRICT ?? "true").toLowerCase() !== "false"
  try {
    // Nel gestionale: vista accessi può esporre AccessiDataOra / AccessiData / AccessiOra.
    // ATTENZIONE: AccessiOra è solo time → non va usata per filtri date-range.
    const forced = (process.env.GESTIONALE_ACCESSI_COL_DATA ?? "").trim()
    const cols = await prenGetCols(view) // lower-case
    const set = new Set(cols)
    const dateCol =
      (forced && set.has(forced.toLowerCase()) ? forced : null) ??
      (set.has("accessidataora") ? "AccessiDataOra" : null) ??
      (set.has("accessidata") ? "AccessiData" : null) ??
      (await pickBestDateColForView(view, [
        "AccessiDataOra",
        "AccessiData",
        "DataEntrata",
        "DataIngresso",
        "Entrata",
        "DataOraEntrata",
        "DataOraIngresso",
        "Data",
      ]))
    // Se non troviamo una colonna data affidabile, evitiamo query enorme.
    if (!dateCol) return []
    const req = p.request().input("from", sql.VarChar(10), params.from).input("to", sql.VarChar(10), params.to)
    const r = await req.query(
      `SELECT * FROM ${vq}
       WHERE (${sqlDateBetweenFastExpr(dateCol, "@from", "@to")} OR ${sqlDateBetweenExpr(dateCol, "@from", "@to")});`
    )
    const recordset = (r.recordset ?? []) as Record<string, unknown>[]
    const pick = (row: Record<string, unknown>, keys: string[]) => firstNonEmpty(row, keys)
    return recordset.map((row) => ({
      idUtente: pick(row, ["IDUtente", "IdUtente", "UtenteId", "IDCliente", "IdCliente", "ClienteId", "IDAnagrafica", "IdAnagrafica", "AnagraficaId"]),
      cognome: pick(row, ["Cognome", "cognome", "CognomeUtente", "UtenteCognome", "Nome utente", "NomeUtente"]),
      nome: pick(row, ["Nome", "nome", "NomeUtente", "UtenteNome"]),
      dataEntrata: firstNonEmpty(row, [
        "AccessiDataOra",
        "DataEntrata",
        "DataIngresso",
        "Entrata",
        "Ingresso",
        "DataOraEntrata",
        "DataOraIngresso",
        "AccessiData",
        "AccessiOra",
        "Data",
      ]),
      dataUscita: firstNonEmpty(row, ["Uscita", "DataUscita", "DataOraUscita", "UscitaOra"]),
      raw: row,
    }))
  } catch (e) {
    if (strict) throw e
    return []
  }
}

export type AnagraficaStaffHit = {
  idUtente: string
  cognome: string
  nome: string
  codiceFiscale?: string
  email?: string
  cellulare?: string
  telefono?: string
  indirizzo?: string
  cap?: string
  citta?: string
  provincia?: string
  dataNascita?: string
  sesso?: string
  tesseramento?: string
  tesseramentoScadenza?: string
  certificatoMedico?: string
  certificatoMedicoScadenza?: string
  categoria?: string
  qualifiche: string[]
}

function truthyGestionaleFlag(v: unknown): boolean {
  const s = String(v ?? "").trim().toLowerCase()
  if (!s) return false
  if (["0", "no", "false", "n", "none", "null"].includes(s)) return false
  return true
}

function qualificheFromAnagraficaRow(row: Record<string, unknown>): string[] {
  const out: string[] = []
  const add = (id: string) => {
    if (!out.includes(id)) out.push(id)
  }
  for (const [key, val] of Object.entries(row)) {
    const k = key.toLowerCase().replace(/[\s_]+/g, "")
    const text = String(val ?? "").toLowerCase()
    const colHit = truthyGestionaleFlag(val)
    if ((k.includes("antincendio") && colHit) || text.includes("antincendio")) add("antincendio")
    if ((k.includes("soccorso") && colHit) || text.includes("primo soccorso") || text.includes("primosoccorso")) {
      add("primo_soccorso")
    }
    if (
      ((k.includes("sicurezza") && (k.includes("lavoro") || k.includes("luogo"))) && colHit) ||
      text.includes("sicurezza luogo") ||
      text.includes("sicurezza sul lavoro")
    ) {
      add("sicurezza_luogo_lavoro")
    }
    if ((k === "rls" || k.includes("rls")) && colHit) add("rls")
    if (text.includes(" rls") || text.startsWith("rls") || text === "rls") add("rls")
    if (
      ((k.includes("piscina") && k.includes("responsabile")) && colHit) ||
      text.includes("responsabile piscina") ||
      text.includes("impianti tecnologici")
    ) {
      add("responsabile_piscina")
    }
    if ((k.includes("blsd") && colHit) || text.includes("blsd")) add("blsd")
  }
  return out
}

function formatAsiTessera(raw: string): string {
  const t = raw.trim()
  if (!t) return ""
  if (/asi/i.test(t)) return t
  return `ASI ${t}`
}

function mapAnagraficaStaffRow(
  row: Record<string, unknown>,
  cols: {
    idCol: string
    cognomeCol: string
    nomeCol: string
    tessCol: string | null
    scadCol: string | null
    certCol: string | null
    certScadCol: string | null
    catCol: string | null
  }
): AnagraficaStaffHit | null {
  const cognome = String(rowGet(row, [cols.cognomeCol, "Cognome"]) ?? "").trim()
  const nome = String(rowGet(row, [cols.nomeCol, "Nome"]) ?? "").trim()
  const idUtente = String(rowGet(row, [cols.idCol, "IDUtente", "IdUtente"]) ?? "").trim()
  if (!idUtente && !cognome && !nome) return null
  const tessRaw = cols.tessCol ? String(rowGet(row, [cols.tessCol]) ?? "").trim() : ""
  const scadRaw = cols.scadCol ? toIsoDateOnlyMaybe(rowGet(row, [cols.scadCol])) : null
  const tesseramento = tessRaw ? formatAsiTessera(tessRaw) : ""
  const certRaw = cols.certCol ? String(rowGet(row, [cols.certCol]) ?? "").trim() : ""
  const certScad = cols.certScadCol ? toIsoDateOnlyMaybe(rowGet(row, [cols.certScadCol])) : null
  const via = String(rowGet(row, ["Indirizzo_Via", "IndirizzoVia", "Indirizzo", "Via"]) ?? "").trim()
  const civico = String(rowGet(row, ["Indirizzo_NumeroCivico", "NumeroCivico", "Indirizzo_N"]) ?? "").trim()
  const indirizzo = [via, civico].filter(Boolean).join(" ").trim()
  const hit: AnagraficaStaffHit = {
    idUtente,
    cognome,
    nome,
    qualifiche: qualificheFromAnagraficaRow(row),
  }
  const cf = String(rowGet(row, ["CodiceFiscale", "Cod_Fisc", "CodFiscale", "CF"]) ?? "").trim()
  const email = String(rowGet(row, ["Email", "EMail", "E_mail", "Mail"]) ?? "").trim()
  const cellulare = String(rowGet(row, ["SMS", "Sms", "Cellulare", "TelefonoCellulare", "Cell"]) ?? "").trim()
  const telefono = String(rowGet(row, ["Telefono_1", "Telefono1", "Telefono", "Telefono_2"]) ?? "").trim()
  const cap = String(rowGet(row, ["Indirizzo_Cap", "CAP", "Cap"]) ?? "").trim()
  const citta = String(rowGet(row, ["Indirizzo_Citta", "Indirizzo_Comune", "Citta", "Comune"]) ?? "").trim()
  const provincia = String(rowGet(row, ["Indirizzo_Pv", "Provincia", "Pv"]) ?? "").trim()
  const dataNascita = toIsoDateOnlyMaybe(rowGet(row, ["DataNascita", "Data_Nascita", "Nascita"]))
  const sesso = String(rowGet(row, ["Sesso", "Sex"]) ?? "").trim()
  const categoria = String(
    rowGet(row, [cols.catCol ?? "", "CategoriaStaff", "CategoriaDescrizione", "Categoria"]) ?? ""
  ).trim()
  if (cf) hit.codiceFiscale = cf
  if (email) hit.email = email
  if (cellulare) hit.cellulare = cellulare
  if (telefono && telefono !== cellulare) hit.telefono = telefono
  if (indirizzo) hit.indirizzo = indirizzo
  if (cap) hit.cap = cap
  if (citta) hit.citta = citta
  if (provincia) hit.provincia = provincia
  if (dataNascita) hit.dataNascita = dataNascita
  if (sesso) hit.sesso = sesso
  if (categoria) hit.categoria = categoria
  if (tesseramento) hit.tesseramento = tesseramento
  if (scadRaw) hit.tesseramentoScadenza = scadRaw
  if (certRaw) hit.certificatoMedico = certRaw
  else if (certScad) hit.certificatoMedico = "presente"
  if (certScad) hit.certificatoMedicoScadenza = certScad
  return hit
}

export function isAnagraficaStaffCategoria(cat?: string): boolean {
  const u = (cat ?? "").trim().toUpperCase()
  if (!u) return false
  if (/\bCLIENTE\b/.test(u) && !/\bSTAFF\b/.test(u)) return false
  return /\bSTAFF\b/.test(u)
}

function dedupeAnagraficaStaffHits(rows: AnagraficaStaffHit[]): AnagraficaStaffHit[] {
  const byId = new Map<string, AnagraficaStaffHit>()
  const noId: AnagraficaStaffHit[] = []
  for (const h of rows) {
    const id = String(h.idUtente ?? "").trim()
    if (!id) {
      noId.push(h)
      continue
    }
    if (!byId.has(id)) byId.set(id, h)
  }
  return [...byId.values(), ...noId]
}

async function attachCertificatiMedici(
  pool: sql.ConnectionPool,
  staff: AnagraficaStaffHit[]
): Promise<AnagraficaStaffHit[]> {
  const ids = [
    ...new Set(
      staff
        .map((h) => Number(h.idUtente))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Math.trunc(n))
    ),
  ]
  if (!ids.length) return staff
  try {
    const r = await pool.request().query(
      `SELECT c.[IDUtente], c.[IDCertificato],
              MAX(CONVERT(nvarchar(200), c.[CertificatoDescrizione])) AS CertificatoDescrizione,
              MAX(c.[CertificatoDataEmissione]) AS CertificatoDataEmissione,
              MAX(c.[CertificatoDataScadenza]) AS CertificatoDataScadenza
       FROM [dbo].[RVW_CertificatiUtenti] c
       WHERE c.[IDUtente] IN (${ids.join(",")})
       GROUP BY c.[IDUtente], c.[IDCertificato]`
    )
    const best = new Map<string, { desc: string; scad: string }>()
    for (const row of (r.recordset ?? []) as Record<string, unknown>[]) {
      const id = String(row.IDUtente ?? "").trim()
      if (!id) continue
      const desc = String(row.CertificatoDescrizione ?? "").trim() || "Certificato medico"
      const scad = toIsoDateOnlyMaybe(row.CertificatoDataScadenza) || toIsoDateOnlyMaybe(row.CertificatoDataEmissione) || ""
      const prev = best.get(id)
      if (!prev || scad > prev.scad) best.set(id, { desc, scad })
    }
    if (!best.size) return staff
    return staff.map((h) => {
      const c = best.get(h.idUtente)
      if (!c) return h
      return {
        ...h,
        certificatoMedico: c.desc,
        certificatoMedicoScadenza: c.scad || undefined,
      }
    })
  } catch (e) {
    console.warn("[libro-paga] certificati medici:", (e as Error)?.message ?? e)
    return staff
  }
}

/** Anagrafica gestionale: utenti categoria STAFF (tessera ASI, certificato, CF, recapiti). */
export async function queryAnagraficaStaff(
  people?: { cognome?: string; nome: string }[]
): Promise<AnagraficaStaffHit[]> {
  const p = await getPool()
  if (!p) return []
  const pool = p

  const catText = (alias: string) =>
    `(UPPER(LTRIM(RTRIM(ISNULL(${alias}, N'')))) = N'STAFF' OR (UPPER(LTRIM(RTRIM(ISNULL(${alias}, N'')))) LIKE N'%STAFF%' AND UPPER(LTRIM(RTRIM(ISNULL(${alias}, N'')))) NOT LIKE N'%CLIENTE%'))`

  async function queryStaffFromTable(tbl: string): Promise<AnagraficaStaffHit[]> {
    if (!tbl || !isSafeSqlIdentifierLoose(tbl)) return []
    const qObj = qualifySqlObject(tbl).query
    const cols = await prenGetCols(tbl)
    const set = new Set(cols)
    const pickCol = (cands: string[]): string | null => {
      for (const c of cands) if (set.has(c.toLowerCase())) return c
      return null
    }
    const idCol = pickCol(["IDUtente", "IdUtente"]) ?? "IDUtente"
    const cognomeCol = pickCol(["Cognome"]) ?? "Cognome"
    const nomeCol = pickCol(["Nome"]) ?? "Nome"
    const tessCol = pickCol([
      "Custom2",
      "AsiTessera",
      "ASI_Tessera",
      "TesseraASI",
      "Tessera_Asi",
      "Tessera",
      "NumeroTessera",
      "Custom1",
    ])
    const scadCol = pickCol([
      "Custom3",
      "DataScadenzaTessera",
      "ScadenzaTessera",
      "ScadenzaASI",
      "DataScadenzaASI",
      "ScadenzaAsi",
    ])
    const certCol = pickCol([
      "CertificatoMedico",
      "Certificato_Medico",
      "VisitaMedica",
      "Idoneita",
    ])
    const certScadCol = pickCol([
      "DataScadenzaCertificato",
      "ScadenzaCertificatoMedico",
      "ScadenzaCertificato",
      "DataCertificatoMedico",
      "DataVisitaMedica",
      "ScadenzaVisitaMedica",
    ])
    const catCol = pickCol([
      "CategoriaDescrizione",
      "UtentiCategoriaDescrizione",
      "CategoriaUtente",
      "TipoCategoria",
      "Categoria",
    ])
    const idCatCol = pickCol(["IDCategoriaUtente", "IdCategoriaUtente", "IDCategoria", "IdCategoria"])
    const extra = cols.filter((c) =>
      /antincendio|soccorso|sicurezza|rls|piscina|custom[0-9]/i.test(c)
    )
    const selectByLower = new Map<string, string>()
    for (const c of [
      idCol,
      cognomeCol,
      nomeCol,
      tessCol,
      scadCol,
      certCol,
      certScadCol,
      catCol,
      idCatCol,
      "Email",
      "EMail",
      "Mail",
      "SMS",
      "Sms",
      "Cellulare",
      "Telefono_1",
      "Telefono1",
      "Telefono",
      "CodiceFiscale",
      "Cod_Fisc",
      "Indirizzo_Via",
      "IndirizzoVia",
      "Indirizzo",
      "Indirizzo_NumeroCivico",
      "NumeroCivico",
      "Indirizzo_Cap",
      "CAP",
      "Indirizzo_Citta",
      "Citta",
      "Indirizzo_Pv",
      "Provincia",
      "DataNascita",
      "Data_Nascita",
      "Sesso",
      ...extra,
    ]) {
      if (!c || !set.has(c.toLowerCase()) || selectByLower.has(c.toLowerCase())) continue
      selectByLower.set(c.toLowerCase(), c)
    }
    const selectList = [...selectByLower.values()].map((c) => `[${c}]`).join(", ")
    if (!selectList) return []
    const colMap = { idCol, cognomeCol, nomeCol, tessCol, scadCol, certCol, certScadCol, catCol }

    function rowsToStaff(recordset: unknown, map = colMap): AnagraficaStaffHit[] {
      const out: AnagraficaStaffHit[] = []
      for (const row of (recordset as Record<string, unknown>[] | undefined) ?? []) {
        const hit = mapAnagraficaStaffRow(row, map)
        if (!hit || !isAnagraficaStaffCategoria(hit.categoria)) continue
        out.push(hit)
      }
      return out
    }

    async function tryStaffQuery(sqlText: string, map = colMap): Promise<AnagraficaStaffHit[]> {
      try {
        const r = await pool.request().query(sqlText)
        return rowsToStaff(r.recordset, map)
      } catch {
        return []
      }
    }

    const attempts: (() => Promise<AnagraficaStaffHit[]>)[] = []
    if (catCol && !/^id/i.test(catCol)) {
      attempts.push(() =>
        tryStaffQuery(
          `SELECT TOP (2000) ${selectList} FROM ${qObj} u WHERE ${catText(`u.[${catCol}]`)} ORDER BY u.[${cognomeCol}], u.[${nomeCol}]`,
          colMap
        )
      )
    }
    const lookupTables = [
      { table: "UtentiCategorie", id: "IDCategoria", desc: "Descrizione" },
      { table: "CategorieUtenti", id: "IDCategoria", desc: "Descrizione" },
      { table: "CategorieUtenti", id: "IDCategoria", desc: "CategoriaDescrizione" },
      { table: "Categorie", id: "IDCategoria", desc: "Descrizione" },
      { table: "Categorie", id: "IDCategoria", desc: "CategoriaDescrizione" },
    ]
    if (idCatCol) {
      for (const lk of lookupTables) {
        const joinSelect = `${selectList}, cat.[${lk.desc}] AS [CategoriaStaff]`
        const map = { ...colMap, catCol: "CategoriaStaff" }
        attempts.push(() =>
          tryStaffQuery(
            `SELECT TOP (2000) ${joinSelect}
             FROM ${qObj} u
             INNER JOIN [dbo].[${lk.table}] cat ON cat.[${lk.id}] = u.[${idCatCol}]
             WHERE ${catText(`cat.[${lk.desc}]`)}
             ORDER BY u.[${cognomeCol}], u.[${nomeCol}]`,
            map
          )
        )
      }
    }

    for (const attempt of attempts) {
      const staff = dedupeAnagraficaStaffHits(await attempt())
      if (staff.length) return staff
    }
    return []
  }

  try {
    const sources = ["RVW_Utenti", defaultTables.clienti].filter(
      (t, i, arr) => t && isSafeSqlIdentifierLoose(t) && arr.indexOf(t) === i
    )
    let staff: AnagraficaStaffHit[] = []
    for (const tbl of sources) {
      staff = await queryStaffFromTable(tbl)
      if (staff.length) break
    }
    if (!staff.length) {
      console.warn("[libro-paga] nessuna anagrafica categoria STAFF nel gestionale")
      return []
    }
    staff = await attachCertificatiMedici(pool, staff)
    if (!people?.length) return staff
    const wanted = people.map((x) => ({
      c: String(x.cognome ?? "").trim().toUpperCase(),
      n: String(x.nome ?? "").trim().toUpperCase(),
    }))
    return staff.filter((h) => {
      const c = h.cognome.trim().toUpperCase()
      const n = h.nome.trim().toUpperCase()
      return wanted.some((w) => w.c === c && w.n === n)
    })
  } catch (e) {
    console.warn("[libro-paga] anagrafica gestionale:", (e as Error)?.message ?? e)
    return []
  }
}

function getIncassiViewName(): string {
  const fallback = "RVW_CassaMovimentiUtenti"
  const raw = (process.env.GESTIONALE_VIEW_CASSA_MOVIMENTI_UTENTI ?? fallback).trim()
  if (!raw) return fallback
  if (!isSafeSqlIdentifierLoose(raw)) return fallback
  return raw
}

function sqlDateRangeSargable(col: string, fromParam: string, toParam: string): string {
  const c = bracketCol(col)
  return `${c} >= CAST(${fromParam} AS datetime) AND ${c} < DATEADD(day, 1, CAST(${toParam} AS datetime))`
}

function pickExistingCol(colsLower: string[], candidates: string[]): string | null {
  const set = new Set(colsLower)
  for (const c of candidates) {
    if (set.has(c.toLowerCase())) return c
  }
  return null
}

function selectExistingCols(colsLower: string[], wanted: string[]): string {
  const seen = new Set<string>()
  const have = wanted.filter((column) => {
    const key = column.toLowerCase()
    if (!colsLower.includes(key) || seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (!have.length) return "*"
  return have.map((c) => bracketCol(c)).join(", ")
}

export type IncassiSegment = "all" | "adulti" | "bambini" | "agonismo" | "danza" | "ticket" | "altro"
export type IncassiVoceTot = { voce: string; euro: number; n: number }
export type IncassiSegTot = { total: number; count: number; voci: IncassiVoceTot[] }

const INCASSI_CENTRO_RICAVO_COLS = [
  "CentroRicavoDescrizione",
  "CentriRicavoDescrizione",
  "CasseCentriRicavoDescrizione",
  "DescrizioneCentroRicavo",
  "CentroRicavo",
  "CentroDiRicavo",
  "CassaMovimentiCentroRicavo",
  "CassaMovimentiCentroRicavoDescrizione",
]

function emptyIncassiSegTotals(): Record<Exclude<IncassiSegment, "all">, IncassiSegTot> {
  return {
    adulti: { total: 0, count: 0, voci: [] },
    bambini: { total: 0, count: 0, voci: [] },
    agonismo: { total: 0, count: 0, voci: [] },
    danza: { total: 0, count: 0, voci: [] },
    ticket: { total: 0, count: 0, voci: [] },
    altro: { total: 0, count: 0, voci: [] },
  }
}

function incassiDateCol(cols: string[]): string {
  return (
    pickExistingCol(cols, [
      "CassaMovimentiDataOperazioneData",
      "CassaMovimentiDataOperazione",
      "CassaMovimentiData",
      "DataOperazione",
      "DataPagamento",
      "Data",
      "DataOra",
    ]) ?? "CassaMovimentiDataOperazione"
  )
}

function incassiAmount(row: Record<string, unknown>): number {
  const value =
    row.CassaMovimentiImporto ?? row.Importo ?? row.importo ?? row.Totale ?? row.totale ?? 0
  if (typeof value === "number") return Number.isFinite(value) ? value : 0
  const text = String(value ?? "").trim()
  if (!text) return 0
  const parsed = Number(
    text
      .replace(/[€\s]/g, "")
      .replace(/\.(?=\d{3}(\D|$))/g, "")
      .replace(",", ".")
  )
  return Number.isFinite(parsed) ? parsed : 0
}

function incassiRowId(row: Record<string, unknown>): string | null {
  for (const key of [
    "IdCassaMovimento",
    "IDCassaMovimento",
    "idCassaMovimento",
    "CassaMovimentiID",
    "CassaMovimentiId",
    "IDCassaMovimenti",
    "IdCassaMovimenti",
    "IDMovimento",
    "IdMovimento",
    "MovimentoID",
    "MovimentoId",
    "ID",
    "Id",
  ]) {
    const value = String(row[key] ?? "").trim()
    if (value && value !== "0" && value.toLowerCase() !== "null" && value.toLowerCase() !== "undefined") {
      return `${key}:${value}`
    }
  }
  return null
}

function incassiDateKey(row: Record<string, unknown>): string {
  const rawDate = String(
    row.CassaMovimentiDataOperazione ??
      row.CassaMovimentiData ??
      row.DataOperazione ??
      row.Data ??
      ""
  ).trim()
  const date = rawDate.replace(" ", "T")
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(date)
  return match
    ? `${match[1]}T${match[2]}`
    : rawDate.replace(/\.\d+Z?$/i, "").replace(/\.\d+$/i, "")
}

/** Stesso movimento di cassa anche se la view duplica la riga (causale diversa). */
function incassiNaturalKey(row: Record<string, unknown>): string {
  return [
    incassiDateKey(row),
    incassiAmount(row).toFixed(2),
    String(row.Cognome ?? row.cognome ?? "").trim().toLowerCase(),
    String(row.Nome ?? row.nome ?? "").trim().toLowerCase(),
  ].join("|")
}

function incassiFallbackKey(row: Record<string, unknown>): string {
  return `${incassiNaturalKey(row)}|${incassiCausale(row).toLowerCase()}`
}

function incassiCausale(row: Record<string, unknown>): string {
  return String(
    firstNonEmpty(row, [
      "CassaMovimentiCausale",
      "Causale",
      "Descrizione",
      "CasseMovimentiCausale",
      "CassaMovimentiCausa",
      "CassaMovimentiDescrizione",
    ]) ?? ""
  ).trim()
}

function isPagamentoRataIncassoRow(row: Record<string, unknown>): boolean {
  return /^PAGAMENTO\s+RATA\b/i.test(incassiCausale(row))
}

function incassiHasCategory(row: Record<string, unknown>): boolean {
  const value = String(row.CategoriaDescrizione ?? "").trim()
  return Boolean(value) && value !== "—"
}

function incassiRowScore(row: Record<string, unknown>): number {
  return [
    row.NomeVenditore,
    row.VenditoreNome,
    row.Venditore,
    row.Operatore,
    row.Cognome,
    row.Nome,
    row.CassaMovimentiCausale,
    row.AbbonamentiCategorieDescrizione,
    row.AbbonamentoDescrizione,
    row.AbbonamentiDescrizione,
  ].filter((value) => String(value ?? "").trim()).length
}

function incassiRowQuality(row: Record<string, unknown>): number {
  let score = incassiRowScore(row)
  if (incassiHasCategory(row)) score += 10
  if (
    String(row.AbbonamentiCategorieDescrizione ?? row.AbbonamentoDescrizione ?? row.AbbonamentiDescrizione ?? "").trim()
  ) {
    score += 5
  }
  if (isPagamentoRataIncassoRow(row)) score -= 8
  return score
}

function preferIncassoRow(current: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  const previousHasCategory = incassiHasCategory(previous)
  const currentHasCategory = incassiHasCategory(current)
  if (!previousHasCategory && currentHasCategory) return true
  if (previousHasCategory && !currentHasCategory) return false
  return incassiRowQuality(current) > incassiRowQuality(previous)
}

function pickBestIncassoRow(rows: Record<string, unknown>[]): Record<string, unknown> {
  return rows.reduce((best, row) => (preferIncassoRow(row, best) ? row : best))
}

export function dedupeIncassiRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const bestByKey = new Map<string, Record<string, unknown>>()
  for (const row of rows) {
    if (incassiAmount(row) === 0) continue
    const key = incassiRowId(row) ?? incassiFallbackKey(row)
    const previous = bestByKey.get(key)
    if (!previous) {
      bestByKey.set(key, row)
      continue
    }
    if (preferIncassoRow(row, previous)) bestByKey.set(key, row)
  }

  const byNatural = new Map<string, Record<string, unknown>[]>()
  for (const row of bestByKey.values()) {
    const nk = incassiNaturalKey(row)
    const list = byNatural.get(nk) ?? []
    list.push(row)
    byNatural.set(nk, list)
  }

  const out: Record<string, unknown>[] = []
  for (const group of byNatural.values()) {
    if (group.length === 1) {
      out.push(group[0]!)
      continue
    }
    const hasRata = group.some(isPagamentoRataIncassoRow)
    if (!hasRata) {
      out.push(...group)
      continue
    }
    const nonRata = group.filter((r) => !isPagamentoRataIncassoRow(r))
    const rate = group.filter(isPagamentoRataIncassoRow)
    const byProdotto = new Map<string, Record<string, unknown>[]>()
    for (const row of rate) {
      const key = incassiRataProdottoKey(row)
      const list = byProdotto.get(key) ?? []
      list.push(row)
      byProdotto.set(key, list)
    }
    if (byProdotto.size <= 1) {
      out.push(nonRata.length ? pickBestIncassoRow(nonRata) : pickBestIncassoRow(group))
      continue
    }
    out.push(...nonRata)
    for (const [prodotto, list] of byProdotto) {
      const giaCoperto = nonRata.some((row) => incassiProdottoCopreRata(row, prodotto))
      if (!giaCoperto) out.push(pickBestIncassoRow(list))
    }
  }
  return out
}

function incassiRataProdottoKey(row: Record<string, unknown>): string {
  const causale = incassiCausale(row)
  return incassiNormText(titoloProdottoDaCausaleIncasso(causale) ?? causale) || "rata"
}

function incassiProdottoCopreRata(row: Record<string, unknown>, prodottoRata: string): boolean {
  if (!prodottoRata) return false
  const blob = incassiNormText(
    [
      row.AbbonamentiCategorieDescrizione,
      row.CategoriaAbbonamentoDescrizione,
      row.AbbonamentiDescrizione,
      row.AbbonamentoDescrizione,
      incassiCausale(row),
    ]
      .map((value) => String(value ?? "").trim())
      .filter(Boolean)
      .join(" ")
  )
  if (!blob) return false
  if (blob.includes(prodottoRata) || prodottoRata.includes(blob)) return true
  const a = blob.split(" ")[0] ?? ""
  const b = prodottoRata.split(" ")[0] ?? ""
  return a.length >= 3 && a === b
}

/** Estrae il prodotto da causale «PAGAMENTO RATA del …: …» (senza data rata né periodo abbonamento). */
export function titoloProdottoDaCausaleIncasso(causale: string): string | null {
  const m = /^PAGAMENTO\s+RATA\s+del\s+\d{1,2}\/\d{1,2}\/\d{4}\s*:\s*(.+)$/i.exec(causale.trim())
  if (!m?.[1]) return null
  const body = m[1].trim()
  const senzaPeriodo = body.replace(/\s+dal\s+\d{1,2}\/\d{1,2}\/\d{4}\s+al\s+\d{1,2}\/\d{1,2}\/\d{4}\s*$/i, "").trim()
  return senzaPeriodo || body
}

export async function queryIncassiCassaDedup(params: {
  from: string
  to: string
}): Promise<Record<string, unknown>[]> {
  return dedupeIncassiRows(await queryIncassiRange({ ...params, segment: "all" }))
}

export async function queryIncassiRange(params: {
  from: string
  to: string
  segment?: IncassiSegment
}): Promise<Record<string, unknown>[]> {
  const p = await getPool()
  if (!p) return []
  const view = getIncassiViewName()
  const vq = qualifySqlObject(view).query
  const cols = await prenGetCols(view)
  const dateCol = incassiDateCol(cols)
  const selectList = selectExistingCols(cols, [
    "IdCassaMovimento",
    "IDCassaMovimento",
    "idCassaMovimento",
    "CassaMovimentiID",
    "CassaMovimentiId",
    "IDCassaMovimenti",
    "IdCassaMovimenti",
    "IDMovimento",
    "IdMovimento",
    "MovimentoID",
    "MovimentoId",
    "ID",
    "Id",
    "CassaMovimentiImporto",
    "Importo",
    "CassaMovimentiCausale",
    "CassaMovimentiDataOperazione",
    "CassaMovimentiDataOperazioneData",
    "CategoriaDescrizione",
    "Cognome",
    "Nome",
    "IDUtente",
    "IdUtente",
    "IDCliente",
    "IdCliente",
    "MacroCategoriaAbbonamentoDescrizione",
    "MacroCategoriaDescrizione",
    "AbbonamentiDescrizione",
    "AbbonamentiCategorieDescrizione",
    "AbbonamentoDescrizione",
    "AbbonamentiCategoriaDescrizione",
    "CategoriaAbbonamentoDescrizione",
    "AbbonamentiDurataDescrizioneLunga",
    "VenditoreAbbonamento",
    "NomeVenditore",
    "VenditoreNome",
    "Venditore",
    "Operatore",
    "RicevuteAziendeNome",
    "IDRicevuteAzienda",
    "IdRicevuteAzienda",
    "IDRicevutaAzienda",
    ...INCASSI_CENTRO_RICAVO_COLS,
  ])

  const r = await p
    .request()
    .input("from", sql.VarChar(10), params.from)
    .input("to", sql.VarChar(10), params.to)
    .query(
      `SELECT ${selectList} FROM ${vq}
       WHERE ${sqlDateRangeSargable(dateCol, "@from", "@to")}
       ORDER BY ${bracketCol(dateCol)} DESC;`
    )
  const rows = (r.recordset ?? []) as Record<string, unknown>[]
  const seg = params.segment ?? "all"
  if (seg === "all") return rows
  return rows.filter((row) => classifyIncassiSegment(row) === seg)
}

export async function queryIncassiRiepilogo(params: { from: string; to: string }): Promise<{
  total: number
  count: number
  segments: Record<Exclude<IncassiSegment, "all">, IncassiSegTot>
}> {
  const empty = { total: 0, count: 0, segments: emptyIncassiSegTotals() }
  const rows = await queryIncassiCassaDedup(params)
  const segments = emptyIncassiSegTotals()
  const voceMaps: Record<Exclude<IncassiSegment, "all">, Map<string, { euro: number; n: number }>> = {
    adulti: new Map(),
    bambini: new Map(),
    agonismo: new Map(),
    danza: new Map(),
    ticket: new Map(),
    altro: new Map(),
  }
  let total = 0
  let count = 0
  for (const row of rows) {
    const seg = classifyIncassiSegment(row)
    const euro = incassiAmount(row)
    segments[seg].count += 1
    segments[seg].total += euro
    const voce = incassiVoceLabel(row)
    const cur = voceMaps[seg].get(voce) ?? { euro: 0, n: 0 }
    cur.euro += euro
    cur.n += 1
    voceMaps[seg].set(voce, cur)
    count += 1
    total += euro
  }
  for (const seg of Object.keys(voceMaps) as Exclude<IncassiSegment, "all">[]) {
    segments[seg].voci = [...voceMaps[seg].entries()]
      .map(([voce, v]) => ({ voce, euro: Math.round(v.euro * 100) / 100, n: v.n }))
      .sort((a, b) => b.euro - a.euro || a.voce.localeCompare(b.voce, "it"))
  }
  return { total, count, segments }
}

/** Riconosce gli abbonamenti Danza anche quando il nome della voce non contiene la parola Danza. */
export function isDanzaIncassoRow(row: Record<string, unknown>): boolean {
  const descriptors = [
    row.CategoriaDescrizione,
    row.AbbonamentiCategorieDescrizione,
    row.CategoriaAbbonamentoDescrizione,
    row.AbbonamentiCategoriaDescrizione,
    row.AbbonamentiDescrizione,
    row.AbbonamentoDescrizione,
    row.AbbonamentiDurataDescrizioneLunga,
    row.CassaMovimentiCausale,
  ]
    .map((value) =>
      String(value ?? "")
        .toUpperCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/[^A-Z0-9]+/g, " ")
        .trim()
    )
    .join(" ")
  const danceCategories = [
    row.AbbonamentiCategorieDescrizione,
    row.CategoriaAbbonamentoDescrizione,
    row.AbbonamentiCategoriaDescrizione,
    row.CategoriaDescrizione,
  ]
    .map((value) =>
      String(value ?? "")
        .toUpperCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/[^A-Z0-9]+/g, " ")
        .trim()
    )
    .join(" ")
  if (/\bBADGE\b/.test(descriptors) && /\bMERCHANDISING\b/.test(descriptors)) return false
  return (
    /\bDANZA\b|\bGIOCODANZA\b/.test(descriptors) ||
    /\b1\s*M MENSILE 2VS\b/.test(descriptors) ||
    (/\b3 GRADO\b/.test(descriptors) && /\b1\s*M MENSILE\b/.test(descriptors)) ||
    /\b(PROFESSIONALE|PREPROFESSIONALE|ALTA FORMAZIONE|CORSO ACCADEMICO|CORSO INTERMEDIO|PROPEDEUTICA|HEEL)\b/.test(
      danceCategories
    )
  )
}

function incassiAziendaNome(row: Record<string, unknown>): string {
  return String(row.RicevuteAziendeNome ?? row.RicevuteAziendaNome ?? "").trim()
}

/** Centro Arte Danza: in Amministrazione si esclude, in Incassi resta. */
export function isIncassoAziendaArteDanza(row: Record<string, unknown>): boolean {
  const nome = incassiAziendaNome(row)
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
  return /ARTE DANZA/.test(nome)
}

/** Movimento con ricevuta intestata a un'azienda (come «Fatturati all'azienda» in cassa). */
export function isIncassoFatturatoAzienda(row: Record<string, unknown>): boolean {
  if (incassiAziendaNome(row)) return true
  for (const key of ["IDRicevuteAzienda", "IdRicevuteAzienda", "IDRicevutaAzienda"]) {
    const value = String(row[key] ?? "").trim()
    if (value && value !== "0" && value.toLowerCase() !== "null") return true
  }
  return false
}

function incassiClienteKey(row: Record<string, unknown>): string {
  for (const key of ["IDUtente", "IdUtente", "IDCliente", "IdCliente"]) {
    const value = String(row[key] ?? "").trim()
    if (value && value !== "0" && value.toLowerCase() !== "null") return `id:${value}`
  }
  const cognome = String(row.Cognome ?? row.cognome ?? "").trim().toLowerCase()
  const nome = String(row.Nome ?? row.nome ?? "").trim().toLowerCase()
  if (cognome || nome) return `n:${cognome}|${nome}`
  return ""
}

/** Tesseramenti / ASI / badge / BeActive: da attribuire al reparto dell’abbonamento dello stesso cliente. */
export function isIncassoVoceAccessoria(voce: string, contesto: string, causale = ""): boolean {
  const u = `${voce} ${contesto} ${causale}`
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
  if (!u) return false
  if (/TESSERAMENT/.test(u)) return true
  if (/\bBADGE\b/.test(u) && /MERCHANDISING/.test(u)) return true
  if (/BE ?ACTIVE/.test(u)) return true
  if (/SOSPENSIONI AGGIUNT/.test(u)) return true
  if (/QUOTA ASSOCIATIVA/.test(u)) return true
  if (/GYMPAY/.test(u)) return true
  if (/\bASI\b/.test(u) && /ISCRIZIONE|STAFF/.test(u)) return true
  if (/\bUISP\b/.test(u)) return true
  if (/\bFITRI\b/.test(u)) return true
  if (/\bFIN\b/.test(u) && /(ISCRIZIONE|QUOTA)/.test(u)) return true
  if (/\bPHON\b/.test(u) || /BORSELLINO/.test(u) || /RICARICA/.test(u)) return true
  return false
}

/** Incassi di cassa aggregati per voce (categoria abbonamento / causale), per il P&L amministrazione. */
export async function queryIncassiPerVoce(
  params: { from: string; to: string }
): Promise<{ voce: string; contesto: string; euro: number; n: number; danza: boolean }[]> {
  const parsed: {
    voce: string
    contesto: string
    causale: string
    cliente: string
    accessoria: boolean
    danza: boolean
    euro: number
  }[] = []
  for (const row of await queryIncassiCassaDedup(params)) {
    if (isDanzaIncassoRow(row) || isIncassoAziendaArteDanza(row) || !isIncassoFatturatoAzienda(row)) continue
    const ticketing = isTicketingIncasso(row)
    const causale = String(
      firstNonEmpty(row, [
        "CassaMovimentiCausale",
        "Causale",
        "Descrizione",
        "CasseMovimentiCausale",
        "CassaMovimentiCausa",
        "CassaMovimentiDescrizione",
      ]) ?? ""
    ).trim()
    const categoryFields = [
      row.AbbonamentiCategorieDescrizione,
      row.CategoriaAbbonamentoDescrizione,
      row.AbbonamentiCategoriaDescrizione,
      row.MacroCategoriaAbbonamentoDescrizione,
      row.MacroCategoriaDescrizione,
    ]
    const subscriptionFields = [
      row.AbbonamentiDescrizione,
      row.AbbonamentoDescrizione,
    ]
    const hierarchy = [...categoryFields, ...subscriptionFields]
      .map((value) => String(value ?? "").trim())
      .filter((value, index, values) => value && values.indexOf(value) === index)
    const prodottoRata = !ticketing ? titoloProdottoDaCausaleIncasso(causale) : null
    const voce =
      (ticketing ? causale : hierarchy.join(" › ")) ||
      prodottoRata ||
      causale ||
      String(row.CategoriaDescrizione ?? "").trim() ||
      "Altro"
    const contesto = ticketing
      ? causale
      : [
          row.AbbonamentiDurataDescrizioneLunga,
          ...subscriptionFields,
          ...categoryFields,
          causale,
        ]
          .map((value) => String(value ?? "").trim())
          .filter((value, index, values) => value && values.indexOf(value) === index)
          .join(" ")
    const danza = !ticketing && isDanzaIncassoRow(row)
    parsed.push({
      voce,
      contesto,
      causale,
      cliente: incassiClienteKey(row),
      accessoria: !ticketing && isIncassoVoceAccessoria(voce, contesto, causale),
      danza,
      euro: incassiAmount(row),
    })
  }

  const prodottiPerCliente = new Map<string, string[]>()
  for (const row of parsed) {
    if (row.danza || row.accessoria || !row.cliente) continue
    const blob = `${row.voce} ${row.contesto}`.trim()
    if (!blob) continue
    const list = prodottiPerCliente.get(row.cliente) ?? []
    list.push(blob)
    prodottiPerCliente.set(row.cliente, list)
  }
  for (const row of parsed) {
    if (!row.accessoria || !row.cliente) continue
    const linked = prodottiPerCliente.get(row.cliente)
    if (linked?.length) row.contesto = `${row.contesto} ${linked.join(" ")}`.trim()
  }

  const grouped = new Map<string, { euro: number; n: number; danza: boolean }>()
  for (const row of parsed) {
    const key = `${row.voce}\u001f${row.contesto}\u001f${row.danza ? "danza" : "altro"}`
    const current = grouped.get(key) ?? { euro: 0, n: 0, danza: row.danza }
    current.euro = Math.round((current.euro + row.euro) * 100) / 100
    current.n += 1
    grouped.set(key, current)
  }
  return [...grouped.entries()]
    .map(([key, value]) => {
      const [voce, contesto] = key.split("\u001f")
      return { voce: voce ?? "Altro", contesto: contesto ?? "", ...value }
    })
    .sort((a, b) => b.euro - a.euro)
}

function isTicketingIncasso(row: Record<string, unknown>): boolean {
  const caus = String(
    firstNonEmpty(row, [
      "CassaMovimentiCausale",
      "Causale",
      "Descrizione",
      "CasseMovimentiCausale",
      "CassaMovimentiCausa",
      "CassaMovimentiDescrizione",
    ]) ?? ""
  )
    .trim()
    .toUpperCase()
  if (caus.startsWith("TICKETING")) return true
  const nomeSolo = String(
    firstNonEmpty(row, ["Nome", "nome", "NomeUtente", "UtenteNome", "Nome_Utente", "Nome utente", "RagioneSociale"]) ?? ""
  )
    .trim()
    .toLowerCase()
  if (nomeSolo === "ticketing") return true
  const cognome = String(firstNonEmpty(row, ["Cognome", "cognome", "CognomeUtente", "UtenteCognome"]) ?? "")
    .trim()
    .toLowerCase()
  const nome = String(firstNonEmpty(row, ["Nome", "nome", "NomeUtente", "UtenteNome"]) ?? "")
    .trim()
    .toLowerCase()
  const full = [cognome, nome].filter(Boolean).join(" ").trim()
  return full === "ticketing"
}

function isMerchandisingBraccialeIncasso(row: Record<string, unknown>): boolean {
  const caus = String(
    firstNonEmpty(row, [
      "CassaMovimentiCausale",
      "Causale",
      "Descrizione",
      "CasseMovimentiCausale",
      "CassaMovimentiCausa",
      "CassaMovimentiDescrizione",
    ]) ?? ""
  )
    .trim()
    .toUpperCase()
  if (caus.includes("BRACCIALE")) return true
  if (caus.includes("BADGE") && caus.includes("MERCHANDISING")) return true
  return false
}

function incassiNormText(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
}

/** Testo del prodotto/abbonamento, senza categoria cliente (CLIENTE/KIDS/DANZA = età o anagrafica). */
function incassiProductBlob(row: Record<string, unknown>): string {
  const causale = incassiCausale(row)
  return incassiNormText(
    [
      firstNonEmpty(row, INCASSI_CENTRO_RICAVO_COLS),
      row.AbbonamentiCategorieDescrizione,
      row.CategoriaAbbonamentoDescrizione,
      row.AbbonamentiCategoriaDescrizione,
      row.MacroCategoriaAbbonamentoDescrizione,
      row.MacroCategoriaDescrizione,
      row.AbbonamentiDescrizione,
      row.AbbonamentoDescrizione,
      row.AbbonamentiDurataDescrizioneLunga,
      titoloProdottoDaCausaleIncasso(causale),
      causale,
    ]
      .map((value) => String(value ?? "").trim())
      .filter(Boolean)
      .join(" ")
  )
}

function isIncassoDanzaProdotto(blob: string): boolean {
  if (/POLE DANCE/.test(blob) && !/\bDANZA ADULTI\b|\bDANZA BAMBINI\b|\bQUOTE DANZA\b/.test(blob)) return false
  return (
    /\bDANZA\b|\bGIOCODANZA\b/.test(blob) ||
    /\bQUOTE DANZA\b|\bARTE DANZA\b/.test(blob) ||
    /\b1\s*M MENSILE 2VS\b/.test(blob) ||
    (/\b3 GRADO\b/.test(blob) && /\b1\s*M MENSILE\b/.test(blob)) ||
    /\b(PROFESSIONALE|PREPROFESSIONALE|ALTA FORMAZIONE|CORSO ACCADEMICO|CORSO INTERMEDIO|PROPEDEUTICA|HEEL)\b/.test(blob)
  )
}

function isIncassoAgonismoProdotto(blob: string): boolean {
  if (!/\bAGONISM/.test(blob)) return false
  if (/\b(MASTER|SENIOR)\b/.test(blob)) return false
  return true
}

/** Dettaglio voci del gruppo Bambini (listino: scuola nuoto, acquaticità, private, campus). */
function incassiVoceBambiniLabel(blob: string): string {
  if (/PACCHETTO PRIVATE BAMBINI|PRIVATE BAMBINI|PACCHETTO PRIVATE SPECIAL/.test(blob) && !/ADULTI/.test(blob)) {
    return "LEZIONI PRIVATE"
  }
  if (/LEZIONI PRIVATE/.test(blob) && !/ADULTI/.test(blob)) return "LEZIONI PRIVATE"
  if (/ACQUATICIT/.test(blob)) return "ACQUATICITÀ"
  if (/CAMPUS/.test(blob) && !/ACCOMPAGNATORE/.test(blob)) return "CAMPUS SPORTIVI"
  if (/SCUOLA NUOTO/.test(blob) && !/ADULTI/.test(blob)) return "SCUOLA NUOTO"
  if (/(BUONO|BORSELLINO)/.test(blob) && /(SCUOLA NUOTO|CORSI DI NUOTO|\bNUOTO\b)/.test(blob)) return "SCUOLA NUOTO"
  if (/\bBAMBINI\b/.test(blob)) return "SCUOLA NUOTO"
  return "SCUOLA NUOTO"
}

/** Orari «BAMBINI Gio/Sab», acquaticità, buoni nuoto: stesso gruppo Bambini. */
function isIncassoScuolaNuotoProdotto(blob: string): boolean {
  if (/NUOTO ADULTI|SCUOLA NUOTO ADULTI|AGONISMO MASTER|MASTER ADULTI/.test(blob)) return false
  if (isIncassoDanzaProdotto(blob)) return false
  if (isIncassoAgonismoProdotto(blob) && !/SCUOLA NUOTO|ACQUATICIT/.test(blob)) return false
  if (/SCUOLA NUOTO/.test(blob) && !/ADULTI/.test(blob)) return true
  if (/ACQUATICIT/.test(blob)) return true
  if (/CAMPUS/.test(blob) && !/ACCOMPAGNATORE/.test(blob)) return true
  if (/PACCHETTO PRIVATE BAMBINI|PRIVATE BAMBINI/.test(blob)) return true
  if (
    /\bBAMBINI\b/.test(blob) &&
    /\b(LUNEDI|LUN|MARTEDI|MAR|MERCOLEDI|MER|GIOVEDI|GIOVED|GIO|VENERDI|VEN|SABATO|SAB|DOMENICA|DOM)\b/.test(blob)
  ) {
    return true
  }
  if (/\bBAMBINI\b/.test(blob) && /(\d{1,2}[.:]\d{2}|\b\d{1,2}\s+\d{2}\b|\b\dV\b|\b\d+\s*P\b|VOLTE A SETTIMANA)/.test(blob)) {
    return true
  }
  if (/(BUONO|BORSELLINO)/.test(blob) && /(SCUOLA NUOTO|CORSI DI NUOTO|\bNUOTO\b)/.test(blob)) return true
  return false
}

function isIncassoAdultiProdotto(blob: string): boolean {
  if (isIncassoDanzaProdotto(blob) || isIncassoScuolaNuotoProdotto(blob) || isIncassoAgonismoProdotto(blob)) return false
  return (
    /\bGYM\b/.test(blob) ||
    /SMILE FIT|SMILE H2O|SMILE H20/.test(blob) ||
    /\bOPEN\b/.test(blob) ||
    /\bGOLD\b/.test(blob) ||
    /\bPREMIUM\b/.test(blob) ||
    /NUOTO LIBERO/.test(blob) ||
    /ABBONAMENTI ADULTI/.test(blob) ||
    /PERSONAL TRAIN/.test(blob) ||
    /GESTANTI/.test(blob) ||
    /PACCHETTO PRIVATE ADULTI|PRIVATE ADULTI/.test(blob) ||
    /POLE DANCE/.test(blob) ||
    /PACCHETTI INGRESSI/.test(blob) ||
    /PERCORSO SPA/.test(blob) ||
    /\bROSSI\b/.test(blob) ||
    /\bVERDI\b/.test(blob) ||
    /ORARIO LIBERO|ORARIO RIDOTTO/.test(blob) ||
    /PISCINA ESTERNA/.test(blob) ||
    /MAMME FIT/.test(blob)
  )
}

function incassiVoceRaw(row: Record<string, unknown>): string {
  const centro = firstNonEmpty(row, INCASSI_CENTRO_RICAVO_COLS)
  const centroN = incassiNormText(centro ?? "")
  if (
    centro &&
    /SCUOLA NUOTO|ACQUATIC|AGONISM|\bDANZA\b|CAMPUS|INGRESSI|TICKET|QUOTE ANNUALI|PERSONAL|SHOP|BADGE/.test(centroN) &&
    !/^H2SPORT$/.test(centroN)
  ) {
    return centro.trim()
  }
  if (isTicketingIncasso(row)) return incassiCausale(row) || "Ticket"
  const cat = firstNonEmpty(row, [
    "AbbonamentiCategorieDescrizione",
    "CategoriaAbbonamentoDescrizione",
    "AbbonamentiCategoriaDescrizione",
    "MacroCategoriaAbbonamentoDescrizione",
    "MacroCategoriaDescrizione",
  ])
  if (cat) return cat.trim()
  const piano = firstNonEmpty(row, ["AbbonamentiDescrizione", "AbbonamentoDescrizione", "AbbonamentiDurataDescrizioneLunga"])
  if (piano) return piano.trim()
  const causale = incassiCausale(row)
  const prodotto = titoloProdottoDaCausaleIncasso(causale)
  if (prodotto) return prodotto
  if (causale) return causale
  return "Altro"
}

function incassiClassificaBlob(row: Record<string, unknown>): string {
  return incassiNormText(`${incassiProductBlob(row)} ${incassiVoceRaw(row)}`)
}

function incassiVoceLabel(row: Record<string, unknown>): string {
  if (isTicketingIncasso(row)) return incassiVoceRaw(row)
  const blob = incassiClassificaBlob(row)
  if (isIncassoDanzaProdotto(blob)) {
    const raw = incassiVoceRaw(row)
    const u = incassiNormText(raw)
    if (/\bDANZA\b|\bPROFESSIONALE\b|\b3 GRADO\b|\bPROPEDEUTICA\b|\bQUOTE DANZA\b/.test(u)) return raw.trim()
    return "DANZA"
  }
  if (isIncassoScuolaNuotoProdotto(blob)) {
    return incassiVoceBambiniLabel(blob)
  }
  if (isIncassoAgonismoProdotto(blob)) return "AGONISMO"
  if (isIncassoVoceAccessoria(blob, "", incassiCausale(row)) || /QUOTE ANNUALI|QUOTA ANNUALE/.test(blob)) {
    return "TESSERAMENTI"
  }
  if (/PERSONAL TRAIN/.test(blob)) return "PERSONAL TRAINER"
  if (/LEZIONI PRIVATE|PACCHETTO PRIVATE/.test(blob)) return "LEZIONI PRIVATE"
  if (/NUOTO LIBERO/.test(blob)) return "NUOTO LIBERO"
  if (/\bGYM\b/.test(blob)) return "GYM"
  return incassiVoceRaw(row)
}

/**
 * Gruppi per tipologia di abbonamento, non per età (CLIENTE/KIDS).
 * Bambini = scuola nuoto, acquaticità, private bambini, campus, orari BAMBINI e buoni nuoto.
 */
export function classifyIncassiSegment(row: Record<string, unknown>): Exclude<IncassiSegment, "all"> {
  if (isTicketingIncasso(row)) return "ticket"
  const blob = incassiClassificaBlob(row)
  if (isIncassoDanzaProdotto(blob)) return "danza"
  if (isMerchandisingBraccialeIncasso(row) || isIncassoVoceAccessoria(blob, "", incassiCausale(row)) || /QUOTE ANNUALI|QUOTA ANNUALE/.test(blob)) {
    return "altro"
  }
  if (isIncassoAgonismoProdotto(blob)) return "agonismo"
  if (isIncassoScuolaNuotoProdotto(blob)) return "bambini"
  if (isIncassoAdultiProdotto(blob)) return "adulti"
  if (/LEZIONI PRIVATE|PACCHETTO PRIVATE/.test(blob)) {
    return /ADULTI|PERSONAL TRAIN/.test(blob) ? "adulti" : "bambini"
  }
  return "altro"
}

/**
 * Imposta "Blocca prenotazioni fino al" nel gestionale.
 *
 * Implementazione configurabile via env perché la tabella/colonna cambiano tra installazioni.
 *
 * Env:
 * - GESTIONALE_BLOCK_PRENOT_TABLE (target, es. dbo.UtentiWeb oppure dbo.UtenteCustom)
 * - GESTIONALE_BLOCK_PRENOT_COL_EMAIL (default: Email)  (solo se la target contiene l'email)
 * - GESTIONALE_BLOCK_PRENOT_COL_UNTIL (default: BloccaPrenotazioniFinoAl)
 *
 * Modalità JOIN (per target senza email, es. dbo.UtenteCustom.PrenotazioniDataBlocco):
 * - GESTIONALE_BLOCK_PRENOT_JOIN_TABLE (es. dbo.Utenti)
 * - GESTIONALE_BLOCK_PRENOT_TARGET_COL_ID (default: IDUtente)
 * - GESTIONALE_BLOCK_PRENOT_JOIN_COL_ID (default: IDUtente)
 * - GESTIONALE_BLOCK_PRENOT_JOIN_COL_EMAIL (default: Email)
 *
 * untilIso: YYYY-MM-DD
 */
export async function setBloccaPrenotazioniFinoAlByEmail(params: { email: string; untilIso: string }): Promise<{ ok: true; rowsAffected: number } | { ok: false; message: string }> {
  const p = await getPoolWrite()
  if (!p) return { ok: false, message: "DB gestionale write non configurato (SQL_CONNECTION_STRING_WRITE)" }

  const table = String(process.env.GESTIONALE_BLOCK_PRENOT_TABLE ?? "").trim()
  if (!table) return { ok: false, message: "GESTIONALE_BLOCK_PRENOT_TABLE mancante" }
  const colEmail = String(process.env.GESTIONALE_BLOCK_PRENOT_COL_EMAIL ?? "Email").trim()
  const colUntil = String(process.env.GESTIONALE_BLOCK_PRENOT_COL_UNTIL ?? "BloccaPrenotazioniFinoAl").trim()
  const joinTable = String(process.env.GESTIONALE_BLOCK_PRENOT_JOIN_TABLE ?? "").trim()
  const targetIdCol = String(process.env.GESTIONALE_BLOCK_PRENOT_TARGET_COL_ID ?? "IDUtente").trim()
  const joinIdCol = String(process.env.GESTIONALE_BLOCK_PRENOT_JOIN_COL_ID ?? "IDUtente").trim()
  const joinEmailCol = String(process.env.GESTIONALE_BLOCK_PRENOT_JOIN_COL_EMAIL ?? "Email").trim()

  if (!/^[A-Za-z0-9_.\[\]]+$/.test(colEmail)) return { ok: false, message: "Colonna email non valida" }
  if (!/^[A-Za-z0-9_.\[\]]+$/.test(colUntil)) return { ok: false, message: "Colonna until non valida" }
  if (joinTable) {
    if (!/^[A-Za-z0-9_.\[\]]+$/.test(targetIdCol)) return { ok: false, message: "Colonna target id non valida" }
    if (!/^[A-Za-z0-9_.\[\]]+$/.test(joinIdCol)) return { ok: false, message: "Colonna join id non valida" }
    if (!/^[A-Za-z0-9_.\[\]]+$/.test(joinEmailCol)) return { ok: false, message: "Colonna join email non valida" }
  }

  const q = qualifySqlObject(table).query
  const jq = joinTable ? qualifySqlObject(joinTable).query : null
  const email = String(params.email ?? "").trim()
  const untilIso = String(params.untilIso ?? "").trim()
  if (!email) return { ok: false, message: "Email vuota" }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(untilIso)) return { ok: false, message: "untilIso non valido" }

  try {
    const req = p.request().input("email", sql.NVarChar(320), email).input("until", sql.VarChar(10), untilIso)
    const r = jq
      ? await req.query(
          `UPDATE T
           SET T.[${colUntil}] = TRY_CONVERT(date, @until)
           FROM ${q} AS T
           JOIN ${jq} AS U ON T.[${targetIdCol}] = U.[${joinIdCol}]
           WHERE LOWER(LTRIM(RTRIM(COALESCE(U.[${joinEmailCol}], N'')))) = LOWER(LTRIM(RTRIM(@email)));`
        )
      : await req.query(
          `UPDATE ${q}
           SET [${colUntil}] = TRY_CONVERT(date, @until)
           WHERE LOWER(LTRIM(RTRIM(COALESCE([${colEmail}], N'')))) = LOWER(LTRIM(RTRIM(@email)));`
        )
    const affected = Array.isArray((r as any)?.rowsAffected) ? Number((r as any).rowsAffected?.[0] ?? 0) : 0
    return { ok: true, rowsAffected: affected }
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
}

export async function clearBloccaPrenotazioniFinoAlByEmail(params: { email: string }): Promise<{ ok: true; rowsAffected: number } | { ok: false; message: string }> {
  const p = await getPoolWrite()
  if (!p) return { ok: false, message: "DB gestionale write non configurato (SQL_CONNECTION_STRING_WRITE)" }

  const table = String(process.env.GESTIONALE_BLOCK_PRENOT_TABLE ?? "").trim()
  if (!table) return { ok: false, message: "GESTIONALE_BLOCK_PRENOT_TABLE mancante" }
  const colEmail = String(process.env.GESTIONALE_BLOCK_PRENOT_COL_EMAIL ?? "Email").trim()
  const colUntil = String(process.env.GESTIONALE_BLOCK_PRENOT_COL_UNTIL ?? "BloccaPrenotazioniFinoAl").trim()
  const joinTable = String(process.env.GESTIONALE_BLOCK_PRENOT_JOIN_TABLE ?? "").trim()
  const targetIdCol = String(process.env.GESTIONALE_BLOCK_PRENOT_TARGET_COL_ID ?? "IDUtente").trim()
  const joinIdCol = String(process.env.GESTIONALE_BLOCK_PRENOT_JOIN_COL_ID ?? "IDUtente").trim()
  const joinEmailCol = String(process.env.GESTIONALE_BLOCK_PRENOT_JOIN_COL_EMAIL ?? "Email").trim()

  if (!/^[A-Za-z0-9_.\[\]]+$/.test(colEmail)) return { ok: false, message: "Colonna email non valida" }
  if (!/^[A-Za-z0-9_.\[\]]+$/.test(colUntil)) return { ok: false, message: "Colonna until non valida" }
  if (joinTable) {
    if (!/^[A-Za-z0-9_.\[\]]+$/.test(targetIdCol)) return { ok: false, message: "Colonna target id non valida" }
    if (!/^[A-Za-z0-9_.\[\]]+$/.test(joinIdCol)) return { ok: false, message: "Colonna join id non valida" }
    if (!/^[A-Za-z0-9_.\[\]]+$/.test(joinEmailCol)) return { ok: false, message: "Colonna join email non valida" }
  }

  const q = qualifySqlObject(table).query
  const jq = joinTable ? qualifySqlObject(joinTable).query : null
  const email = String(params.email ?? "").trim()
  if (!email) return { ok: false, message: "Email vuota" }

  try {
    const req = p.request().input("email", sql.NVarChar(320), email)
    const r = jq
      ? await req.query(
          `UPDATE T
           SET T.[${colUntil}] = NULL
           FROM ${q} AS T
           JOIN ${jq} AS U ON T.[${targetIdCol}] = U.[${joinIdCol}]
           WHERE LOWER(LTRIM(RTRIM(COALESCE(U.[${joinEmailCol}], N'')))) = LOWER(LTRIM(RTRIM(@email)));`
        )
      : await req.query(
          `UPDATE ${q}
           SET [${colUntil}] = NULL
           WHERE LOWER(LTRIM(RTRIM(COALESCE([${colEmail}], N'')))) = LOWER(LTRIM(RTRIM(@email)));`
        )
    const affected = Array.isArray((r as any)?.rowsAffected) ? Number((r as any).rowsAffected?.[0] ?? 0) : 0
    return { ok: true, rowsAffected: affected }
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
}

export async function setBloccaPrenotazioniFinoAlByIdUtente(params: { idUtente: string; untilIso: string }): Promise<{ ok: true; rowsAffected: number } | { ok: false; message: string }> {
  const p = await getPoolWrite()
  if (!p) return { ok: false, message: "DB gestionale write non configurato (SQL_CONNECTION_STRING_WRITE)" }

  const table = String(process.env.GESTIONALE_BLOCK_PRENOT_TABLE ?? "").trim()
  if (!table) return { ok: false, message: "GESTIONALE_BLOCK_PRENOT_TABLE mancante" }
  const colUntil = String(process.env.GESTIONALE_BLOCK_PRENOT_COL_UNTIL ?? "BloccaPrenotazioniFinoAl").trim()
  const targetIdCol = String(process.env.GESTIONALE_BLOCK_PRENOT_TARGET_COL_ID ?? "IDUtente").trim()

  if (!/^[A-Za-z0-9_.\[\]]+$/.test(colUntil)) return { ok: false, message: "Colonna until non valida" }
  if (!/^[A-Za-z0-9_.\[\]]+$/.test(targetIdCol)) return { ok: false, message: "Colonna target id non valida" }

  const q = qualifySqlObject(table).query
  const idUtente = String(params.idUtente ?? "").trim()
  const untilIso = String(params.untilIso ?? "").trim()
  if (!idUtente) return { ok: false, message: "idUtente vuoto" }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(untilIso)) return { ok: false, message: "untilIso non valido" }

  try {
    const req = p.request().input("idUtente", sql.NVarChar(64), idUtente).input("until", sql.VarChar(10), untilIso)
    const r = await req.query(
      `UPDATE ${q}
       SET [${colUntil}] = TRY_CONVERT(date, @until)
       WHERE LTRIM(RTRIM(COALESCE(CAST([${targetIdCol}] AS NVARCHAR(64)), N''))) = LTRIM(RTRIM(@idUtente));`
    )
    const affected = Array.isArray((r as any)?.rowsAffected) ? Number((r as any).rowsAffected?.[0] ?? 0) : 0
    return { ok: true, rowsAffected: affected }
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
}

export async function clearBloccaPrenotazioniFinoAlByIdUtente(params: { idUtente: string }): Promise<{ ok: true; rowsAffected: number } | { ok: false; message: string }> {
  const p = await getPoolWrite()
  if (!p) return { ok: false, message: "DB gestionale write non configurato (SQL_CONNECTION_STRING_WRITE)" }

  const table = String(process.env.GESTIONALE_BLOCK_PRENOT_TABLE ?? "").trim()
  if (!table) return { ok: false, message: "GESTIONALE_BLOCK_PRENOT_TABLE mancante" }
  const colUntil = String(process.env.GESTIONALE_BLOCK_PRENOT_COL_UNTIL ?? "BloccaPrenotazioniFinoAl").trim()
  const targetIdCol = String(process.env.GESTIONALE_BLOCK_PRENOT_TARGET_COL_ID ?? "IDUtente").trim()

  if (!/^[A-Za-z0-9_.\[\]]+$/.test(colUntil)) return { ok: false, message: "Colonna until non valida" }
  if (!/^[A-Za-z0-9_.\[\]]+$/.test(targetIdCol)) return { ok: false, message: "Colonna target id non valida" }

  const q = qualifySqlObject(table).query
  const idUtente = String(params.idUtente ?? "").trim()
  if (!idUtente) return { ok: false, message: "idUtente vuoto" }

  try {
    const req = p.request().input("idUtente", sql.NVarChar(64), idUtente)
    const r = await req.query(
      `UPDATE ${q}
       SET [${colUntil}] = NULL
       WHERE LTRIM(RTRIM(COALESCE(CAST([${targetIdCol}] AS NVARCHAR(64)), N''))) = LTRIM(RTRIM(@idUtente));`
    )
    const affected = Array.isArray((r as any)?.rowsAffected) ? Number((r as any).rowsAffected?.[0] ?? 0) : 0
    return { ok: true, rowsAffected: affected }
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
}

export function isGestionaleConfigured(): boolean {
  return !!getConnectionString()
}

export type PrenotazioneCorsoRow = {
  /** Chiave utente/anagrafica (se presente nella vista) */
  idUtente?: string
  giorno?: string
  servizio?: string
  oraInizio?: string
  oraFine?: string
  partecipanti?: number
  cognome?: string
  nome?: string
  prenotatoIl?: string
  note?: string
  /** Colonna Email dalla vista (se presente) */
  email?: string
  /** Colonna SMS / cellulare dalla vista (es. per WhatsApp) */
  sms?: string
  /** Ultimo accesso (se la vista espone una colonna tipo DataUltimoAcesso) */
  dataUltimoAcesso?: string
  /** true se proviene dalla lista d'attesa (RVW_PrenotazioniListaAttesaUtenti) */
  inAttesa?: boolean
  /** Posizione in coda (lista attesa), se la vista la espone */
  ordineListaAttesa?: number
  /** Ordine righe lista attesa dalla query SQL (fallback se manca Nr/progressivo) */
  waitlistSeq?: number
  // lasciamo anche le colonne originali, perché la vista può variare per DB
  raw: Record<string, unknown>
}

function rawValIgnoreCase(raw: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] != null) return raw[key]
  const lk = key.toLowerCase()
  for (const rk of Object.keys(raw)) {
    if (rk.toLowerCase() === lk && raw[rk] != null) return raw[rk]
  }
  return undefined
}

function firstNonEmpty(raw: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = rawValIgnoreCase(raw, k)
    if (v == null) continue
    const s = String(v).trim()
    if (s) return s
  }
  return undefined
}

/** Nr / progressivo coda lista attesa (colonna «Nr» del gestionale). */
function scanWaitlistOrderFromRaw(raw: Record<string, unknown>): number | undefined {
  const keys = [
    "Nr",
    "PrenotazioniListaAttesaNr",
    "PrenotazioniListaAttesaProgressivo",
    "ProgressivoListaAttesa",
    "NrListaAttesa",
    "NumeroListaAttesa",
    "PosizioneListaAttesa",
    "Posizione",
    "Progressivo",
    "Numero",
  ]
  for (const k of keys) {
    const v = rawValIgnoreCase(raw, k)
    if (v == null || v === "") continue
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return n
  }
  for (const k of Object.keys(raw)) {
    if (!/listaattesa.*(?:nr|progressivo|numero|posizione)/i.test(k)) continue
    if (/inizio|fine|data|utente|id/i.test(k)) continue
    const n = Number(raw[k])
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

function scoreWaitlistOrderCol(name: string): number {
  const l = name.toLowerCase()
  if (l === "nr") return 1000
  if (/listaattesa.*nr/.test(l)) return 950
  if (/listaattesa.*progressivo/.test(l)) return 900
  if (/progressivolistaattesa|nrlistaattesa|numerolistaattesa|posizionelistaattesa/.test(l)) return 850
  if (l === "posizione") return 400
  if (l === "progressivo") return 200
  if (l === "numero") return 100
  return 0
}

async function pickWaitlistOrderCol(view: string): Promise<string | null> {
  const idx = await sqlObjectCols(view)
  let best: { col: string; score: number } | null = null
  for (const col of idx.exact.values()) {
    const score = scoreWaitlistOrderCol(col)
    if (score > 0 && (!best || score > best.score)) best = { col, score }
  }
  return best?.col ?? null
}

function toIsoTimeHHmm(val: unknown): string | undefined {
  if (val == null) return undefined
  // Alcune view usano "13.30" o "13:30" o datetime.
  if (typeof val === "string") {
    const t = val.trim()
    const m1 = /^(\d{1,2})[:\.](\d{2})/.exec(t)
    if (m1) return `${String(Number(m1[1])).padStart(2, "0")}:${m1[2]}`
    const d = new Date(t)
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(11, 16)
    return undefined
  }
  if (val instanceof Date) return val.toISOString().slice(11, 16)
  const d = new Date(val as any)
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(11, 16)
  return undefined
}

function toIsoDay(val: unknown): string | undefined {
  if (val == null || val === "") return undefined
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return undefined
    const y = val.getFullYear()
    const m = String(val.getMonth() + 1).padStart(2, "0")
    const d = String(val.getDate()).padStart(2, "0")
    return `${y}-${m}-${d}`
  }
  const s = String(val).trim()
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const it = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s)
  if (it) {
    const dd = String(Number(it[1])).padStart(2, "0")
    const mm = String(Number(it[2])).padStart(2, "0")
    return `${it[3]}-${mm}-${dd}`
  }
  const d = new Date(val as any)
  if (Number.isNaN(d.getTime())) return undefined
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function toIsoDateTime(val: unknown): string | undefined {
  if (val == null) return undefined
  if (val instanceof Date) return val.toISOString()
  if (typeof val === "string") {
    const s = val.trim()
    if (!s) return undefined
    // Supporta: "DD/MM/YYYY" o "DD/MM/YYYY HH:mm" (alcune viste esportano in formato italiano).
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s)
    if (m) {
      const dd = Number(m[1])
      const mm = Number(m[2])
      const yyyy = Number(m[3])
      const hh = m[4] != null ? Number(m[4]) : 0
      const mi = m[5] != null ? Number(m[5]) : 0
      const ss = m[6] != null ? Number(m[6]) : 0
      if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12 && yyyy >= 1900 && yyyy <= 2100) {
        // Nota: costruiamo UTC per avere confronto coerente.
        const d = new Date(Date.UTC(yyyy, mm - 1, dd, hh, mi, ss))
        return d.toISOString()
      }
    }
    const d = new Date(s)
    if (!Number.isNaN(d.getTime())) return d.toISOString()
    return undefined
  }
  const d = new Date(val as any)
  if (!Number.isNaN(d.getTime())) return d.toISOString()
  return undefined
}

type SqlColIndex = { lower: Set<string>; exact: Map<string, string> }
const sqlColsCache = new Map<string, SqlColIndex>()

async function sqlObjectCols(objName: string): Promise<SqlColIndex> {
  const clean = qualifySqlObject(objName).objectId
  const cached = sqlColsCache.get(clean)
  if (cached) return cached
  const pool = await getPool()
  const empty: SqlColIndex = { lower: new Set(), exact: new Map() }
  if (!pool) return empty
  try {
    const r = await pool.request().input("obj", sql.NVarChar, clean).query(
      `SELECT c.name AS name
       FROM sys.columns c
       WHERE c.object_id = OBJECT_ID(@obj);`
    )
    const exact = new Map<string, string>()
    const lower = new Set<string>()
    for (const row of (r.recordset ?? []) as { name?: string }[]) {
      const name = String(row?.name ?? "").trim()
      if (!name) continue
      lower.add(name.toLowerCase())
      exact.set(name.toLowerCase(), name)
    }
    const out = { lower, exact }
    sqlColsCache.set(clean, out)
    return out
  } catch {
    return empty
  }
}

function pickSqlCol(idx: SqlColIndex, candidates: string[]): string | null {
  for (const c of candidates) {
    const ex = idx.exact.get(c.toLowerCase())
    if (ex) return ex
  }
  return null
}

function lessonIdFromPrenRow(r: PrenotazioneCorsoRow): number | null {
  const raw = (r.raw ?? {}) as Record<string, unknown>
  const v =
    firstNonEmpty(raw, ["IDPrenotazioneLezione", "IdPrenotazioneLezione", "IDLezione", "LezioneId"]) ?? undefined
  const n = v != null ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function buildWeekdaySqlForAlias(idx: SqlColIndex, giornoParam: string, alias: string): string[] {
  const parts: string[] = []
  const dayFlags: { cols: string[]; dow: number }[] = [
    { cols: ["Lunedi", "Lunedì", "LUN", "FlagLunedi", "Lun", "GG_Lunedi"], dow: 1 },
    { cols: ["Martedi", "Martedì", "MAR", "FlagMartedi", "Mar", "GG_Martedi"], dow: 2 },
    { cols: ["Mercoledi", "Mercoledì", "MER", "FlagMercoledi", "Mer", "GG_Mercoledi"], dow: 3 },
    { cols: ["Giovedi", "Giovedì", "GIO", "FlagGiovedi", "Gio", "GG_Giovedi"], dow: 4 },
    { cols: ["Venerdi", "Venerdì", "VEN", "FlagVenerdi", "Ven", "GG_Venerdi"], dow: 5 },
    { cols: ["Sabato", "SAB", "FlagSabato", "Sab", "GG_Sabato"], dow: 6 },
    { cols: ["Domenica", "DOM", "FlagDomenica", "Dom", "GG_Domenica"], dow: 7 },
  ]
  for (const d of dayFlags) {
    const col = pickSqlCol(idx, d.cols)
    if (!col) continue
    parts.push(
      `(DATEPART(weekday, CAST(${giornoParam} AS date)) = ${d.dow} AND TRY_CAST(${alias}.[${col}] AS int) NOT IN (0) AND ${alias}.[${col}] IS NOT NULL)`
    )
  }
  const gs = pickSqlCol(idx, ["GiornoSettimana", "GGWeek", "Weekday", "WeekDay", "IDGiorno", "Giorno", "Giorni"])
  if (gs) {
    parts.push(`TRY_CAST(${alias}.[${gs}] AS int) = DATEPART(weekday, CAST(${giornoParam} AS date))`)
  }
  return parts
}

function buildIsoWeekdayExpr(giornoParam: string): string {
  return `((DATEPART(WEEKDAY, CAST(${giornoParam} AS date)) + @@DATEFIRST - 2) % 7) + 1`
}

function buildLezionePlDateRangeSql(plIdx: SqlColIndex, giornoParam: string, alias = "pl"): string | null {
  const di = pickSqlCol(plIdx, ["DataInizio", "Datainizio", "DataDa", "InizioValidita"])
  const df = pickSqlCol(plIdx, ["DataFine", "Datafine", "DataA", "FineValidita"])
  if (di && df) {
    return `(CAST(${giornoParam} AS date) BETWEEN CAST(${alias}.[${di}] AS date) AND CAST(${alias}.[${df}] AS date))`
  }
  if (di) return `(CAST(${alias}.[${di}] AS date) <= CAST(${giornoParam} AS date))`
  return null
}

function buildGgWeekMatchSql(plIdx: SqlColIndex, giornoParam: string, alias = "pl"): string | null {
  const gg = pickSqlCol(plIdx, ["GGWeek", "GiornoSettimana", "Weekday", "WeekDay"])
  if (!gg) return null
  const iso = buildIsoWeekdayExpr(giornoParam)
  return `(TRY_CAST(${alias}.[${gg}] AS int) = ${iso} OR TRY_CAST(${alias}.[${gg}] AS int) = DATEPART(weekday, CAST(${giornoParam} AS date)))`
}

const LEZIONE_DOW_FLAGS: { cols: string[]; dow: number; alias: string }[] = [
  { cols: ["Lunedi", "Lunedì", "LUN", "FlagLunedi", "Lun", "GG_Lunedi"], dow: 1, alias: "Lunedi" },
  { cols: ["Martedi", "Martedì", "MAR", "FlagMartedi", "Mar", "GG_Martedi"], dow: 2, alias: "Martedi" },
  { cols: ["Mercoledi", "Mercoledì", "MER", "FlagMercoledi", "Mer", "GG_Mercoledi"], dow: 3, alias: "Mercoledi" },
  { cols: ["Giovedi", "Giovedì", "GIO", "FlagGiovedi", "Gio", "GG_Giovedi"], dow: 4, alias: "Giovedi" },
  { cols: ["Venerdi", "Venerdì", "VEN", "FlagVenerdi", "Ven", "GG_Venerdi"], dow: 5, alias: "Venerdi" },
  { cols: ["Sabato", "SAB", "FlagSabato", "Sab", "GG_Sabato"], dow: 6, alias: "Sabato" },
  { cols: ["Domenica", "DOM", "FlagDomenica", "Dom", "GG_Domenica"], dow: 7, alias: "Domenica" },
]

/** Flag giorno settimana su PrenotazioniLezioni: solo colonne presenti nello schema (no Domenica se assente). */
function buildWeekdayFlagsSql(plIdx: SqlColIndex | undefined, giornoParam: string, alias: string): string | null {
  const hasIdx = Boolean(plIdx && plIdx.lower.size > 0)
  const iso = buildIsoWeekdayExpr(giornoParam)
  const parts: string[] = []
  const usedCols: string[] = []
  for (const d of LEZIONE_DOW_FLAGS) {
    let col: string | null = null
    if (hasIdx && plIdx) {
      col = pickSqlCol(plIdx, d.cols)
      if (!col) continue
    } else {
      // Fallback senza sys.columns: FitCenter usa Lun–Ven (no Sabato/Domenica).
      if (d.dow >= 6) continue
      col = d.cols[0]!
    }
    usedCols.push(col)
    parts.push(
      `(${iso} = ${d.dow} AND ${alias}.[${col}] IS NOT NULL AND TRY_CAST(${alias}.[${col}] AS int) NOT IN (0))`
    )
  }
  if (parts.length === 0) return null
  // Se Lun–Ven sono tutti -1 (default Access) non è un calendario, è rumore.
  const notAllOn = usedCols
    .map((c) => `(${alias}.[${c}] IS NULL OR TRY_CAST(${alias}.[${c}] AS int) IN (0))`)
    .join(" OR ")
  return `((${parts.join(" OR ")}) AND (${notAllOn}))`
}

/** Giorno settimana: GGWeek ISO oppure flag Lun/Mar/… (schema FitCenter). */
function buildLezioneGiornoMatchSql(plIdx: SqlColIndex, giornoParam: string, alias = "pl"): string | null {
  const parts: string[] = []
  const ggIso = buildGgWeekMatchSql(plIdx, giornoParam, alias)
  if (ggIso) parts.push(ggIso)
  parts.push(...buildWeekdaySqlForAlias(plIdx, giornoParam, alias))
  const flags = buildWeekdayFlagsSql(plIdx.lower.size > 0 ? plIdx : undefined, giornoParam, alias)
  if (flags) parts.push(flags)
  if (parts.length === 0) return null
  return `(${parts.join(" OR ")})`
}

function buildLezionePlExactDaySql(plIdx: SqlColIndex, giornoParam: string, alias = "pl"): string | null {
  const parts: string[] = []
  for (const logical of ["DataInizio", "Datainizio", "DataLezione", "GiornoLezione", "Giorno"]) {
    const col = pickSqlCol(plIdx, [logical])
    if (!col) continue
    parts.push(`(TRY_CONVERT(date, ${alias}.[${col}]) = CAST(${giornoParam} AS date))`)
  }
  if (parts.length === 0) {
    parts.push(`(TRY_CONVERT(date, ${alias}.[DataInizio]) = CAST(${giornoParam} AS date))`)
  }
  return parts.length ? `(${parts.join(" OR ")})` : null
}

/** Lunedì=1 … domenica=7 da YYYY-MM-DD, senza fuso. */
function isoWeekdayMonday1FromYmd(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!m) return 0
  const js = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()
  return js === 0 ? 7 : js
}

function flagYes(v: unknown): boolean | null {
  if (v == null || v === "") return null
  const n = Number(v)
  if (Number.isFinite(n)) return n !== 0
  const s = String(v).trim().toLowerCase()
  if (["1", "si", "sì", "true", "yes", "-1"].includes(s)) return true
  if (["0", "no", "false"].includes(s)) return false
  return null
}

/**
 * Lezione vuota: deve cadere nel giorno scelto.
 * Se i flag Lun/Mar sono selettivi (non tutti accesi), valgono quelli — anche se GGWeek è sbagliato.
 * Altrimenti GGWeek 1–7 (lun=1).
 */
function lezioneCadeNelGiornoIso(raw: Record<string, unknown>, giorno: string): boolean {
  const want = isoWeekdayMonday1FromYmd(giorno)
  if (want < 1) return false

  const flags = LEZIONE_DOW_FLAGS.map((d) => {
    for (const k of [d.alias, ...d.cols]) {
      const v = rawValIgnoreCase(raw, k)
      if (v == null || v === "") continue
      return flagYes(v)
    }
    return null
  })
  const known = flags.filter((v) => v != null) as boolean[]
  if (known.length > 0 && !known.every(Boolean)) {
    return flags[want - 1] === true
  }

  const gg = Number(
    rawValIgnoreCase(raw, "GGWeek") ??
      rawValIgnoreCase(raw, "GiornoSettimana") ??
      rawValIgnoreCase(raw, "Weekday") ??
      rawValIgnoreCase(raw, "WeekDay")
  )
  if (Number.isFinite(gg) && gg >= 1 && gg <= 7) return gg === want
  return false
}

/**
 * Giorno settimana: flag selettivi hanno priorità su GGWeek
 * (GGWeek a volte resta 1 per slot che in realtà sono martedì).
 */
function buildLezioneDayOfWeekSql(plIdx: SqlColIndex | undefined, giornoParam: string, alias = "pl"): string {
  const iso = buildIsoWeekdayExpr(giornoParam)
  const hasIdx = Boolean(plIdx && plIdx.lower.size > 0)
  const ggCol =
    hasIdx && plIdx
      ? pickSqlCol(plIdx, ["GGWeek", "GiornoSettimana", "Weekday", "WeekDay"])
      : "GGWeek"
  const flagCols: { col: string; dow: number }[] = []
  for (const d of LEZIONE_DOW_FLAGS) {
    if (hasIdx && plIdx) {
      const col = pickSqlCol(plIdx, d.cols)
      if (!col) continue
      flagCols.push({ col, dow: d.dow })
    } else if (d.dow < 6) {
      flagCols.push({ col: d.cols[0]!, dow: d.dow })
    }
  }
  const ggN = ggCol ? `TRY_CAST(${alias}.[${ggCol}] AS int)` : null
  const ggMatch = ggN ? `(${ggN} BETWEEN 1 AND 7 AND ${ggN} = ${iso})` : null
  if (flagCols.length > 0) {
    const todayFlags = flagCols
      .map(
        (f) =>
          `(${iso} = ${f.dow} AND ${alias}.[${f.col}] IS NOT NULL AND TRY_CAST(${alias}.[${f.col}] AS int) NOT IN (0))`
      )
      .join(" OR ")
    const notAllOn = flagCols
      .map((f) => `(${alias}.[${f.col}] IS NULL OR TRY_CAST(${alias}.[${f.col}] AS int) IN (0))`)
      .join(" OR ")
    const selective = `((${todayFlags}) AND (${notAllOn}))`
    if (ggMatch) return `(${selective} OR ((NOT (${notAllOn})) AND ${ggMatch}))`
    return selective
  }
  return ggMatch ?? `(1 = 0)`
}

/** Ricorrenza settimanale SEMPRE dentro DataInizio–DataFine della serie lezione. */
function buildLezioneScheduleWhereSql(plIdx: SqlColIndex, giornoParam: string): string {
  const plDateRangeSql = buildLezionePlDateRangeSql(plIdx, giornoParam, "pl")
  const dateRange =
    plDateRangeSql ??
    `(CAST(${giornoParam} AS date) BETWEEN CAST(pl.[DataInizio] AS date) AND CAST(pl.[DataFine] AS date))`
  const dayMatch = buildLezioneDayOfWeekSql(plIdx, giornoParam, "pl")
  return `(${dateRange} AND ${dayMatch})`
}

function buildHardcodedPlScheduleSql(giornoParam: string, plIdx?: SqlColIndex): string {
  const datePart = `(CAST(${giornoParam} AS date) BETWEEN CAST(pl.[DataInizio] AS date) AND CAST(pl.[DataFine] AS date))`
  const dayMatch = buildLezioneDayOfWeekSql(plIdx, giornoParam, "pl")
  return `(${datePart} AND ${dayMatch})`
}

function buildPrenotazioniWeekdaySql(prenIdx: SqlColIndex, plIdx: SqlColIndex, giornoParam: string): string | null {
  const parts = [
    ...buildWeekdaySqlForAlias(prenIdx, giornoParam, "p"),
    ...buildWeekdaySqlForAlias(plIdx, giornoParam, "pl"),
  ]
  if (parts.length === 0) return null
  return `(${parts.join(" OR ")})`
}

function buildPrenotazioniDateRangeSql(prenIdx: SqlColIndex, giornoParam: string, alias = "p"): string | null {
  const di = pickSqlCol(prenIdx, ["DataInizio", "Datainizio", "DataDa", "InizioValidita"])
  const df = pickSqlCol(prenIdx, ["DataFine", "Datafine", "DataA", "FineValidita"])
  if (di && df) {
    return `(CAST(${alias}.[${di}] AS date) <= CAST(${giornoParam} AS date) AND (${alias}.[${df}] IS NULL OR CAST(${alias}.[${df}] AS date) >= CAST(${giornoParam} AS date)))`
  }
  if (di) return `(CAST(${alias}.[${di}] AS date) <= CAST(${giornoParam} AS date))`
  return null
}

/** Flag attivo/visibile: ogni colonna presente deve essere NULL o diverso da 0 (H2 usa spesso -1 = true). */
function buildRecordEnabledSql(
  idx: SqlColIndex,
  alias: string,
  enabledCandidates: string[],
  disabledCandidates: string[] = ["Disattivo", "Disabilitato", "Eliminato", "Cancellato", "Annullato"]
): string[] {
  const parts: string[] = []
  for (const logical of enabledCandidates) {
    const col = pickSqlCol(idx, [logical])
    if (col) parts.push(`(${alias}.[${col}] IS NULL OR TRY_CAST(${alias}.[${col}] AS int) NOT IN (0))`)
  }
  for (const logical of disabledCandidates) {
    const col = pickSqlCol(idx, [logical])
    if (col) parts.push(`(${alias}.[${col}] IS NULL OR TRY_CAST(${alias}.[${col}] AS int) IN (0))`)
  }
  return parts
}

function isCorsoPrenotazioneAttivo(row: PrenotazioneCorsoRow, giorno?: string): boolean {
  const raw = row.raw ?? {}
  for (const key of ["Attivo", "LezioneAttivo", "AttivoLezione"]) {
    const v = rawValIgnoreCase(raw, key)
    if (v == null || v === "") continue
    const n = Number(v)
    if (Number.isFinite(n) && n === 0) return false
  }
  for (const key of ["Disattivo", "Disabilitato", "Eliminato", "Cancellato", "Annullato"]) {
    const v = rawValIgnoreCase(raw, key)
    if (v == null || v === "") continue
    const n = Number(v)
    if (Number.isFinite(n) && n !== 0) return false
  }
  if (giorno && /^\d{4}-\d{2}-\d{2}$/.test(giorno)) {
    const lessonDi = toIsoDay(
      rawValIgnoreCase(raw, "LezioneDataInizio") ?? rawValIgnoreCase(raw, "DataInizioLezione")
    )
    const lessonDf = toIsoDay(
      rawValIgnoreCase(raw, "LezioneDataFine") ?? rawValIgnoreCase(raw, "DataFineLezione")
    )
    const emptyLesson = !!rawValIgnoreCase(raw, "__lezioniSenzaIscritti")
    // Lezione vuota: vale solo Inizio/Fine DELLA SERIE (griglia gestionale). Non usare DataFine della scheda Prenotazioni
    // (può arrivare al 2027 mentre la singola lezione è scaduta nel 2022).
    if (emptyLesson) {
      if (!lessonDf || giorno > lessonDf) return false
      if (lessonDi && giorno < lessonDi) return false
      return true
    }
    const di =
      lessonDi ??
      toIsoDay(
        rawValIgnoreCase(raw, "DataInizio") ??
          rawValIgnoreCase(raw, "PrenotazioneDataInizio") ??
          rawValIgnoreCase(raw, "InizioValidita")
      )
    const df =
      lessonDf ??
      toIsoDay(
        rawValIgnoreCase(raw, "DataFine") ??
          rawValIgnoreCase(raw, "PrenotazioneDataFine") ??
          rawValIgnoreCase(raw, "FineValidita")
      )
    if (di && giorno < di) return false
    if (df && giorno > df) return false
  }
  return true
}

/** Chiave slot: titolo corso + giorno + ora inizio (per togliere lezioni vuote doppie). */
function corsoSlotKey(row: PrenotazioneCorsoRow): string {
  const raw = (row.raw ?? {}) as Record<string, unknown>
  const titolo = String(
    row.servizio ??
      rawValIgnoreCase(raw, "PrenotazioneDescrizione") ??
      rawValIgnoreCase(raw, "Descrizione") ??
      ""
  )
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
  const giorno = String(row.giorno ?? "").slice(0, 10)
  let ora = String(row.oraInizio ?? "").trim()
  if (!ora || ora === "00:00") {
    for (const k of ["OraInizio", "PrenotazioniIscrizioneOraInizio", "DataInizioPrenotazioneIscrizione"]) {
      const v = rawValIgnoreCase(raw, k)
      if (v == null) continue
      const iso = toIsoDateTime(v)
      if (iso && iso.length >= 16) {
        ora = iso.slice(11, 16)
        if (ora !== "00:00") break
      }
      const s = String(v)
      const m = s.match(/\b([01]?\d|2[0-3])[:\.]([0-5]\d)/)
      if (m) {
        ora = `${m[1]!.padStart(2, "0")}:${m[2]}`
        break
      }
    }
  }
  return `${titolo}|${giorno}|${ora}`
}

/**
 * Se esiste già una lezione con iscritti nello stesso slot (titolo+ora),
 * scarta le «lezioni vuote» duplicate (serie parallele nel gestionale).
 */
function dropDuplicateEmptyLessons(rows: PrenotazioneCorsoRow[]): PrenotazioneCorsoRow[] {
  const occupied = new Set<string>()
  for (const r of rows) {
    const raw = (r.raw ?? {}) as Record<string, unknown>
    if (raw.__lezioniSenzaIscritti) continue
    occupied.add(corsoSlotKey(r))
  }
  if (occupied.size === 0) return rows
  return rows.filter((r) => {
    const raw = (r.raw ?? {}) as Record<string, unknown>
    if (!raw.__lezioniSenzaIscritti) return true
    return !occupied.has(corsoSlotKey(r))
  })
}

/** Testo unificato macro/categoria/descrizione prenotazione (pagina Corsi vs Scuola nuoto). */
function prenotazioneScopeText(raw: Record<string, unknown>): string {
  const keys = [
    "PrenotazioneDescrizione",
    "Descrizione",
    "PrenotazioniCategorieDescrizione",
    "MacroCategoriaDescrizione",
    "MacroCategoria",
    "CategoriaDescrizione",
    "Categoria",
    "CategoriaAbbonamentoDescrizione",
    "ServizioDescrizione",
    "Servizio",
    "TipoServizio",
    "TipoServizioDescrizione",
    "Note",
  ]
  const parts: string[] = []
  for (const k of keys) {
    const v = rawValIgnoreCase(raw, k)
    if (v != null && String(v).trim()) parts.push(String(v).trim())
  }
  return parts
    .join(" ")
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

function normCorsoCatalogTitle(s: string): string {
  return String(s ?? "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

type PrenCatJoin = { joinSql: string; catDescExpr: string }

let corsiFitnessH2oCatalog: { at: number; titles: Set<string> } | null = null
const CORSI_CATALOG_TTL_MS = 5 * 60_000

function isFitnessH2oCategoriaLabel(s: string): boolean {
  const t = normCorsoCatalogTitle(s)
  if (!t) return false
  // Nel gestionale la categoria acqua è «H20» (zero), non «H2O».
  if (t === "FITNESS" || t === "H2O" || t === "H20") return true
  if (/\bFITNESS\b/.test(t) || /\bH2O\b/.test(t) || /\bH20\b/.test(t)) return true
  return false
}

function corsoPrenotazioneCategoriaRaw(raw: Record<string, unknown>): string {
  return String(
    rawValIgnoreCase(raw, "PrenotazioniCategorieDescrizione") ??
      rawValIgnoreCase(raw, "CategoriaPrenotazioneDescrizione") ??
      ""
  ).trim()
}

function corsoPrenotazioneTitoloRaw(raw: Record<string, unknown>): string {
  return String(
    rawValIgnoreCase(raw, "PrenotazioneDescrizione") ??
      rawValIgnoreCase(raw, "Descrizione") ??
      rawValIgnoreCase(raw, "ServizioDescrizione") ??
      ""
  ).trim()
}

/** Serie fantasma nel gestionale: titolo tutto minuscolo (es. «sbarra a terra») vs corso attivo «SBARRA A TERRA». */
function isTitoloCorsoTuttoMinuscolo(s: string): boolean {
  const t = String(s ?? "").trim()
  if (!t) return false
  const letters = t.replace(/[^A-Za-zÀ-ÿ]/g, "")
  if (letters.length < 3) return false
  return t === t.toLocaleLowerCase("it-IT") && t !== t.toLocaleUpperCase("it-IT")
}

function hhmmToMinuti(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? "").trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/** Lezione vuota 08:00–23:00 (es. Total Flex): fascia aperta, non un corso. */
function isLezioneVuotaOrarioNonCorso(oraInizio: string, oraFine: string): boolean {
  const a = hhmmToMinuti(oraInizio)
  const b = hhmmToMinuti(oraFine)
  if (a == null || b == null) return false
  const dur = b - a
  return dur <= 0 || dur >= 180
}

/** Titoli fuori da FITNESS/H2O: scuola nuoto, danza, spa, tesseramenti, prove. Non escludere corsi acqua/terra attivi. */
function isCorsoPaginaCorsiTitleExcluded(t: string): boolean {
  if (!t) return false
  // H2O attivi = ACQUA BELT/BIKE/GYM/…, GESTANTI, NUOTO ADULTI. Acquaticità/AQ è scuola nuoto, non elenco Corsi.
  if (/ACQUATICIT/.test(t)) return true
  if (/^AQ(\s|$)/.test(t)) return true
  if (/TOTAL\s*FLEX/.test(t)) return true
  if (/\b0\s*[-–\/]\s*12\b/.test(t)) return true
  if (t.includes("SCUOLA NUOTO") || t.includes("SCUOLANUOTO")) return true
  if (t.includes("AGONISMO")) return true
  if (t.includes("BISETTIMANALE") || t.includes("TRISETTIMANALE")) return true
  if (/\b(LUNEDI|MARTEDI|MERCOLEDI|GIOVEDI|VENERDI|SABATO|DOMENICA)\b/.test(t)) return true
  // MART. 17.45 LIV. D / MERC.17.45 LI. E (scuola nuoto): MART≠MAR, MERC≠MER.
  if (/\b(LUN|MART?|MERC?|GIOV?|VEN|SAB|DOM)\.?\s*\d/.test(t)) return true
  if (/\d{1,2}[.,:]\d{2}.*\b(LUN|MART?|MERC?|GIOV?|VEN|SAB|DOM)\b/.test(t)) return true
  if (/\bLIV\.?\s*[A-G]\b/.test(t) || /\bLI\.\s*[A-G]\b/.test(t)) return true
  if (/\b\d{1,2}\s*[-–\/]\s*\d{1,2}\s*ANNI\b/.test(t)) return true
  if (/\b(BIMBI|BAMBINI|PROPEDEUTICA|KIDS|ESORDIENTI|7-10 ANNI|5-7 ANNI|3-5 ANNI)\b/.test(t)) return true
  if (/\b(JU-?JITSU|JU\s*-?\s*JITSU|SQUADRA|APP\.?\s*TO|APPUNTAMENTI?)\b/.test(t)) return true
  if (/\bUISP\b/.test(t)) return true
  if (/\bPROVA\b/.test(t) || t === "PROVE") return true
  if (/\bSPA\b/.test(t) && !/\bSPARTAN\b/.test(t)) return true
  if (/\bCOUNTRY\s*DANCE\b/.test(t)) return true
  if (/\bDANZA\b/.test(t) && !/\bZUMBA\b/.test(t)) return true
  if (/\bDANCE\b/.test(t) && !/\bPOLE\b/.test(t)) return true
  const water = /\b(ACQUA|AQUA|H2O|H20|NUOTO ADULTI|GESTANTI)\b/.test(t)
  if (!water) {
    if (/\bLIV\b/.test(t)) return true
    if (/\b(CLASSICO|PROFESSIONALE|GRADO|MUSICAL|CAPOEIRA|CAPOERIRA|KIZOMBA|HIP HOP|HIP-HOP|LATINO|MODERN JAZZ)\b/.test(t)) return true
    if (/PERSONAL/.test(t)) return true
    if (/\bPERCORSO\b/.test(t)) return true
    if (/^(BABY|CATEGORIA|CORSO ADULTI)$/.test(t)) return true
  }
  return false
}

async function resolvePrenotazioniCategoriaJoin(prenIdx: SqlColIndex, prenAlias = "p"): Promise<PrenCatJoin | null> {
  const denorm = pickSqlCol(prenIdx, [
    "PrenotazioniCategorieDescrizione",
    "CategoriaPrenotazioneDescrizione",
  ])
  const idCat = pickSqlCol(prenIdx, [
    "IDCategoriaPrenotazione",
    "IDCategoria",
    "IdCategoria",
    "IDCategorie",
    "IDPrenotazioniCategoria",
    "IDPrenotazioneCategoria",
  ])
  const envCat = String(process.env.GESTIONALE_TABLE_PRENOTAZIONI_CATEGORIE ?? "").trim()
  const catTables = [
    envCat,
    "dbo.PrenotazioniCategorie",
    "dbo.CategoriePrenotazioni",
    "dbo.PrenotazioneCategorie",
  ].filter((x) => x && isSafeSqlIdentifierLoose(x))

  if (idCat) {
    for (const tbl of catTables) {
      const idx = await sqlObjectCols(tbl)
      if (idx.lower.size === 0) continue
      const catId = pickSqlCol(idx, [
        "IDCategoriaPrenotazione",
        "IDCategoria",
        "IdCategoria",
        "IDCategorie",
        "IDPrenotazioniCategoria",
      ])
      const catDesc = pickSqlCol(idx, ["Descrizione", "CategoriaDescrizione", "Nome", "Categoria"])
      if (!catId || !catDesc) continue
      const q = qualifySqlObject(tbl).query
      return {
        joinSql: `LEFT JOIN ${q} cat ON ${prenAlias}.[${idCat}] = cat.[${catId}]`,
        catDescExpr: `cat.[${catDesc}]`,
      }
    }
  }
  if (denorm) {
    return { joinSql: "", catDescExpr: `${prenAlias}.[${denorm}]` }
  }
  return null
}

async function refreshCorsiFitnessH2oCatalog(): Promise<void> {
  if (corsiFitnessH2oCatalog && Date.now() - corsiFitnessH2oCatalog.at < CORSI_CATALOG_TTL_MS) return
  const titles = new Set<string>()
  const pool = await getPool()
  if (!pool) {
    corsiFitnessH2oCatalog = { at: Date.now(), titles }
    return
  }
  try {
    const rawPren = (process.env.GESTIONALE_TABLE_PRENOTAZIONI ?? "dbo.Prenotazioni").trim()
    if (!isSafeSqlIdentifierLoose(rawPren)) {
      corsiFitnessH2oCatalog = { at: Date.now(), titles }
      return
    }
    const prenQ = qualifySqlObject(rawPren).query
    const prenIdx = await sqlObjectCols(rawPren)
    const descCol = pickSqlCol(prenIdx, ["Descrizione", "PrenotazioneDescrizione", "Nome", "Titolo"]) ?? "Descrizione"
    const catJoin = await resolvePrenotazioniCategoriaJoin(prenIdx, "p")
    const attivoCol = pickSqlCol(prenIdx, ["Attivo"])
    const attivoSql = attivoCol
      ? `AND (p.[${attivoCol}] IS NULL OR TRY_CAST(p.[${attivoCol}] AS int) NOT IN (0))`
      : ""
    const catSelect = catJoin ? `, ${catJoin.catDescExpr} AS Categoria` : `, CAST(NULL AS nvarchar(200)) AS Categoria`
    const sqlText = `
      SELECT DISTINCT p.[${descCol}] AS Descrizione${catSelect}
      FROM ${prenQ} p
      ${catJoin?.joinSql ?? ""}
      WHERE p.[${descCol}] IS NOT NULL AND LTRIM(RTRIM(p.[${descCol}])) <> ''
      ${attivoSql}
    `
    const rs = ((await pool.request().query(sqlText)).recordset ?? []) as {
      Descrizione?: string
      Categoria?: string
    }[]
    for (const row of rs) {
      const cat = String(row.Categoria ?? "")
      const desc = String(row.Descrizione ?? "")
      if (!isFitnessH2oCategoriaLabel(cat) && !isFitnessH2oCategoriaLabel(desc)) continue
      const descU = desc
        .toUpperCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/\s+/g, " ")
        .trim()
      if (isCorsoPaginaCorsiTitleExcluded(descU)) continue
      const n = normCorsoCatalogTitle(desc.replace(/^\s*(FITNESS|H2O|H20)\s*[-–:]\s*/i, ""))
      if (n && n !== "FITNESS" && n !== "H2O" && n !== "H20" && n.length >= 3) titles.add(n)
    }
  } catch (e) {
    console.warn("[corsi] catalogo FITNESS/H2O:", (e as Error)?.message ?? e)
  }
  corsiFitnessH2oCatalog = { at: Date.now(), titles }
  if (titles.size) console.info("[corsi] catalogo FITNESS/H2O:", titles.size, "titoli")
}

function corsoTitleInFitnessH2oCatalog(rawTitle: string): boolean {
  const titles = corsiFitnessH2oCatalog?.titles
  if (!titles || titles.size === 0) return false
  const n = normCorsoCatalogTitle(rawTitle.replace(/^\s*(FITNESS|H2O|H20)\s*[-–:]\s*/i, ""))
  if (!n) return false
  if (titles.has(n)) return true
  // Evita che "AQ" matchi "ACQUATICITA" / "ACQUA TABATA" (titoli corti ⊂ catalogo).
  if (n.length < 6) return false
  for (const c of titles) {
    if (c.length >= 6 && (n.includes(c) || c.includes(n))) return true
  }
  return false
}

/**
 * Pagina Corsi: corsi della categoria FITNESS / H20 del gestionale (elenco dinamico).
 * Esclude danza, bimbi, scuola nuoto, ju-jitsu, squadre, prove, ecc.
 */
function isCorsoPaginaCorsiFitnessH2o(raw: Record<string, unknown>): boolean {
  const titolo = corsoPrenotazioneTitoloRaw(raw)
  const titoloU = titolo
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
  if (titoloU && isCorsoPaginaCorsiTitleExcluded(titoloU)) return false

  const cat = corsoPrenotazioneCategoriaRaw(raw)
  if (isFitnessH2oCategoriaLabel(cat)) return true

  const t = prenotazioneScopeText(raw)
  if (!t) return false
  if (isCorsoPaginaCorsiTitleExcluded(t)) return false

  if (/\bH2O\b/.test(t) || /\bH20\b/.test(t) || /\bFITNESS\b/.test(t)) return true
  if (/\bACQUA\b|\bAQUA\b/.test(t)) return true
  if (/NUOTO ADULTI/.test(t)) return true
  if (/\bGESTANTI\b/.test(t)) return true

  const desc = titolo || t
  if (corsoTitleInFitnessH2oCatalog(desc) || corsoTitleInFitnessH2oCatalog(t)) return true

  return false
}

/** @deprecated alias — stessa regola di scope FITNESS/H2O */
function isLezioneVuotaPaginaCorsi(raw: Record<string, unknown>): boolean {
  return isCorsoPaginaCorsiFitnessH2o(raw)
}

function buildPrenotazioniLezioniVuoteSql(
  prenIdx: SqlColIndex,
  alias = "p",
  catDescExpr?: string | null
): string[] {
  const descCol = pickSqlCol(prenIdx, ["Descrizione", "PrenotazioneDescrizione"]) ?? "Descrizione"
  const n = `UPPER(LTRIM(RTRIM(COALESCE(CAST(${alias}.[${descCol}] AS NVARCHAR(512)), ''))))`
  const cat = catDescExpr
    ? `UPPER(LTRIM(RTRIM(COALESCE(CAST(${catDescExpr} AS NVARCHAR(512)), ''))))`
    : null
  const catOk = cat
    ? `(${cat} IN (N'FITNESS', N'H2O', N'H20') OR ${cat} LIKE N'%FITNESS%' OR ${cat} LIKE N'%H2O%' OR ${cat} LIKE N'%H20%')`
    : null
  // "ACQUA " (con spazio) = ACQUA BELT/GYM/TABATA… Non "%ACQUA%" altrimenti entra ACQUATICITA.
  const titleH2o = `(${n} LIKE N'%H2O%' OR ${n} LIKE N'ACQUA %' OR ${n} LIKE N'% ACQUA %' OR ${n} LIKE N'AQUA %' OR ${n} LIKE N'%NUOTO ADULTI%' OR ${n} LIKE N'%GESTANTI%')`
  const titleFitness = `(${n} LIKE N'%FITNESS%')`
  const catalogTitles = [...(corsiFitnessH2oCatalog?.titles ?? [])].slice(0, 80)
  const catalogOk =
    catalogTitles.length > 0
      ? `(${catalogTitles
          .map((t) => {
            const safe = t.replace(/'/g, "''")
            return `${n} LIKE N'%${safe}%'`
          })
          .join(" OR ")})`
      : null
  const scope = [catOk, titleH2o, titleFitness, catalogOk].filter(Boolean).join(" OR ")
  return [
    `(${scope})`,
    `${n} NOT LIKE N'%SCUOLA NUOTO%'`,
    `${n} NOT LIKE N'%BAMBINI%'`,
    `${n} NOT LIKE N'%BIMBI%'`,
    `${n} NOT LIKE N'%PROPEDEUTICA%'`,
    `${n} NOT LIKE N'%DANZA%'`,
    `${n} NOT LIKE N'%JU-JITSU%'`,
    `${n} NOT LIKE N'%JUJITSU%'`,
    `${n} NOT LIKE N'%AGONISMO%'`,
    `${n} NOT LIKE N'%BISETTIMANALE%'`,
    `${n} NOT LIKE N'%TRISETTIMANALE%'`,
    `${n} NOT LIKE N'%UISP%'`,
    `${n} NOT LIKE N'%APPUNTAMENT%'`,
    `${n} NOT LIKE N'%ESORDIENTI%'`,
    `${n} NOT LIKE N'%COUNTRY DANCE%'`,
    `${n} NOT LIKE N'MART.%'`,
    `${n} NOT LIKE N'MERC.%'`,
    `${n} NOT LIKE N'MER.%'`,
    `${n} NOT LIKE N'LUN.%'`,
    `${n} NOT LIKE N'GIOV.%'`,
    `${n} NOT LIKE N'VEN.%'`,
    `${n} NOT LIKE N'SAB.%'`,
    `${n} NOT LIKE N'DOM.%'`,
    `${n} NOT LIKE N'%ANNI%'`,
    `${n} NOT LIKE N'%ACQUATICIT%'`,
    `${n} NOT LIKE N'AQ'`,
    `${n} NOT LIKE N'AQ %'`,
    `${n} NOT LIKE N'%TOTAL FLEX%'`,
    `${n} NOT LIKE N'%TOTALFLEX%'`,
    `${n} NOT LIKE N'SPA %'`,
  ]
}

/**
 * Lezioni programmate (PrenotazioniLezioni + Prenotazioni) senza iscritti nel giorno.
 * Restano sempre in elenco (anche a 0) per controllarle da casa e bloccarle se mancano iscritti.
 * Solo serie ancora in vigore: DataInizio <= giorno <= DataFine, Attivo, giorno della settimana.
 * Non filtrare sull'Excel planning: un corso attivo in gestionale va mostrato comunque.
 */
async function queryLezioniCorsiSenzaIscritti(
  giorno: string,
  base: PrenotazioneCorsoRow[],
  enrich: (raw: Record<string, unknown>) => PrenotazioneCorsoRow
): Promise<PrenotazioneCorsoRow[]> {
  lastLezioniVuoteError = null
  lastLezioniVuoteCount = 0
  if (process.env.GESTIONALE_CORSI_INCLUDE_LEZIONI_VUOTE === "false") return []
  const pool = await getPool()
  if (!pool) {
    lastLezioniVuoteError = "pool SQL non disponibile"
    return []
  }

  const seenLez = new Set<number>()
  for (const r of base) {
    const id = lessonIdFromPrenRow(r)
    if (id) seenLez.add(id)
  }

  const rawPl = (process.env.GESTIONALE_TABLE_PRENOTAZIONI_LEZIONI ?? "dbo.PrenotazioniLezioni").trim()
  const rawPren = (process.env.GESTIONALE_TABLE_PRENOTAZIONI ?? "dbo.Prenotazioni").trim()
  if (!isSafeSqlIdentifierLoose(rawPl) || !isSafeSqlIdentifierLoose(rawPren)) {
    lastLezioniVuoteError = "nome tabella PrenotazioniLezioni/Prenotazioni non valido"
    return []
  }

  const plQ = qualifySqlObject(rawPl).query
  const prenQ = qualifySqlObject(rawPren).query
  const plIdx = await sqlObjectCols(rawPl)
  const prenIdx = await sqlObjectCols(rawPren)
  await refreshCorsiFitnessH2oCatalog()
  const catJoin = await resolvePrenotazioniCategoriaJoin(prenIdx, "p")

  const colPlIdRaw = pickSqlCol(plIdx, ["IDPrenotazioneLezione", "IdPrenotazioneLezione"])
  const colPlPrenRaw = pickSqlCol(plIdx, ["IDPrenotazione", "IdPrenotazione"])
  const colPlOiRaw = pickSqlCol(plIdx, ["OraInizio", "OraIn"])
  const colPlOfRaw = pickSqlCol(plIdx, ["OraFine", "OraFin"])
  const colPlVisRaw = pickSqlCol(plIdx, ["WebVisibile", "TotemVisibile"])
  const colPrenIdRaw = pickSqlCol(prenIdx, ["IDPrenotazione", "IdPrenotazione"])
  const colPrenDescRaw = pickSqlCol(prenIdx, [
    "Descrizione",
    "PrenotazioneDescrizione",
    "Titolo",
    "Nome",
    "Note",
    "ServizioDescrizione",
  ])

  // Se sys.columns non è leggibile (permessi READ), usa schema FitCenter standard.
  const colPlId = colPlIdRaw ?? "IDPrenotazioneLezione"
  const colPlPren = colPlPrenRaw ?? "IDPrenotazione"
  const colPlOi = colPlOiRaw ?? "OraInizio"
  const colPlOf = colPlOfRaw ?? "OraFine"
  const colPlVis = colPlVisRaw ?? "WebVisibile"
  const colPlDi = pickSqlCol(plIdx, ["DataInizio", "Datainizio", "DataDa", "InizioValidita"]) ?? "DataInizio"
  const colPlDf = pickSqlCol(plIdx, ["DataFine", "Datafine", "DataA", "FineValidita"]) ?? "DataFine"
  const colPrenId = colPrenIdRaw ?? "IDPrenotazione"
  const colPrenDesc = colPrenDescRaw ?? "Descrizione"

  if (!colPlIdRaw && !colPlPrenRaw && !colPrenIdRaw) {
    /* sys.columns non disponibile: usiamo nomi colonna standard FitCenter */
  }

  const lezOccupati = new Set<number>()
  for (const r of base) {
    const id = lessonIdFromPrenRow(r)
    if (id) lezOccupati.add(id)
  }

  const prenDateRangeSql = buildPrenotazioniDateRangeSql(prenIdx, "@giorno", "p")

  const scheduleSql = buildLezioneScheduleWhereSql(plIdx, "@giorno")

  const appendPrenFilters = (
    where: string[],
    opts?: { skipPrenDate?: boolean; skipAttivo?: boolean }
  ) => {
    if (!opts?.skipPrenDate && prenDateRangeSql) where.push(prenDateRangeSql)
    if (!opts?.skipAttivo) {
      // Corso disattivato nel gestionale (Attivo=0 / flag eliminazione). Non usare WebVisibile: 0 = blocco giornaliero.
      where.push(...buildRecordEnabledSql(prenIdx, "p", ["Attivo"]))
      where.push(...buildRecordEnabledSql(prenIdx, "p", [], ["Disattivo", "Disabilitato", "Eliminato", "Cancellato", "Annullato"]))
      where.push(...buildRecordEnabledSql(plIdx, "pl", ["Attivo"]))
      where.push(...buildRecordEnabledSql(plIdx, "pl", [], ["Disattivo", "Disabilitato", "Eliminato", "Cancellato", "Annullato"]))
    }
    where.push(...buildPrenotazioniLezioniVuoteSql(prenIdx, "p", catJoin?.catDescExpr))
    return where
  }

  const attemptWheres: string[][] = [
    appendPrenFilters([scheduleSql]),
    appendPrenFilters([buildHardcodedPlScheduleSql("@giorno", plIdx)]),
    // Fallback: se sys.columns non ha DataInizio/DataFine, forza range standard FitCenter.
    (() => {
      const base = [scheduleSql]
      if (!prenDateRangeSql) {
        base.push(
          `(CAST(p.[DataInizio] AS date) <= CAST(@giorno AS date) AND (p.[DataFine] IS NULL OR CAST(p.[DataFine] AS date) >= CAST(@giorno AS date)))`
        )
      }
      base.push(...buildRecordEnabledSql(prenIdx, "p", ["Attivo"]))
      base.push(...buildRecordEnabledSql(plIdx, "pl", ["Attivo"]))
      base.push(...buildPrenotazioniLezioniVuoteSql(prenIdx, "p", catJoin?.catDescExpr))
      return base
    })(),
    (() => {
      const base = [buildHardcodedPlScheduleSql("@giorno", plIdx)]
      if (!prenDateRangeSql) {
        base.push(
          `(CAST(p.[DataInizio] AS date) <= CAST(@giorno AS date) AND (p.[DataFine] IS NULL OR CAST(p.[DataFine] AS date) >= CAST(@giorno AS date)))`
        )
      }
      base.push(...buildRecordEnabledSql(prenIdx, "p", ["Attivo"]))
      base.push(...buildRecordEnabledSql(plIdx, "pl", ["Attivo"]))
      base.push(...buildPrenotazioniLezioniVuoteSql(prenIdx, "p", catJoin?.catDescExpr))
      return base
    })(),
  ]

  const selectDesc = `p.[${colPrenDesc}] AS PrenotazioneDescrizione`
  const extraPrenSelects: string[] = []
  const colPrenAttivo = pickSqlCol(prenIdx, ["Attivo"]) ?? "Attivo"
  extraPrenSelects.push(`p.[${colPrenAttivo}] AS Attivo`)
  const colPrenDi = pickSqlCol(prenIdx, ["DataInizio", "Datainizio", "DataDa", "InizioValidita"]) ?? "DataInizio"
  extraPrenSelects.push(`p.[${colPrenDi}] AS DataInizio`)
  const colPrenDf = pickSqlCol(prenIdx, ["DataFine", "Datafine", "DataA", "FineValidita"]) ?? "DataFine"
  extraPrenSelects.push(`p.[${colPrenDf}] AS DataFine`)
  const colPrenMacro = pickSqlCol(prenIdx, [
    "MacroCategoriaDescrizione",
    "MacroCategorieDescrizione",
    "MacroCategoria",
    "MacroCategorie",
    "PrenotazioneMacroCategoria",
  ])
  if (colPrenMacro) extraPrenSelects.push(`p.[${colPrenMacro}] AS MacroCategoriaDescrizione`)
  const colPrenCat = pickSqlCol(prenIdx, [
    "CategoriaDescrizione",
    "CategorieDescrizione",
    "Categoria",
    "PrenotazioneCategoria",
    "PrenotazioniCategorieDescrizione",
  ])
  if (colPrenCat) extraPrenSelects.push(`p.[${colPrenCat}] AS CategoriaDescrizione`)
  if (catJoin) extraPrenSelects.push(`${catJoin.catDescExpr} AS PrenotazioniCategorieDescrizione`)
  else if (!colPrenCat) extraPrenSelects.push(`CAST(NULL AS nvarchar(200)) AS PrenotazioniCategorieDescrizione`)
  const extraPrenSql = extraPrenSelects.length ? `,\n      ${extraPrenSelects.join(",\n      ")}` : ""

  const extraPlSelects: string[] = []
  const colPlAttivo = pickSqlCol(plIdx, ["Attivo"])
  if (colPlAttivo) extraPlSelects.push(`pl.[${colPlAttivo}] AS LezioneAttivo`)
  const colPlGg = pickSqlCol(plIdx, ["GGWeek", "GiornoSettimana", "Weekday", "WeekDay"])
  if (colPlGg) extraPlSelects.push(`pl.[${colPlGg}] AS GGWeek`)
  for (const d of LEZIONE_DOW_FLAGS) {
    const col = pickSqlCol(plIdx, d.cols)
    if (col) extraPlSelects.push(`pl.[${col}] AS ${d.alias}`)
  }
  const extraPlSql = extraPlSelects.length ? `,\n      ${extraPlSelects.join(",\n      ")}` : ""

  const buildQuery = (where: string[]) => `
    SET DATEFIRST 1;
    SELECT
      pl.[${colPlId}] AS IDPrenotazioneLezione,
      pl.[${colPlPren}] AS IDPrenotazione,
      pl.[${colPlOi}] AS OraInizio,
      pl.[${colPlOf}] AS OraFine,
      pl.[${colPlVis}] AS WebVisibile,
      pl.[${colPlDi}] AS LezioneDataInizio,
      pl.[${colPlDf}] AS LezioneDataFine,
      ${selectDesc}${extraPrenSql}${extraPlSql}
    FROM ${plQ} pl
    INNER JOIN ${prenQ} p ON pl.[${colPlPren}] = p.[${colPrenId}]
    ${catJoin?.joinSql ?? ""}
    WHERE ${where.join(" AND ")}
      AND pl.[${colPlDf}] IS NOT NULL
      AND CAST(@giorno AS date) BETWEEN CAST(pl.[${colPlDi}] AS date) AND CAST(pl.[${colPlDf}] AS date)
    ORDER BY pl.[${colPlOi}] ASC;
  `

  const mapRows = (recordset: Record<string, unknown>[] | undefined): PrenotazioneCorsoRow[] => {
    const out: PrenotazioneCorsoRow[] = []
    for (const raw0 of recordset ?? []) {
      const idLez = Number(raw0.IDPrenotazioneLezione)
      if (!Number.isFinite(idLez) || idLez <= 0 || seenLez.has(idLez) || lezOccupati.has(idLez)) continue
      if (!isLezioneVuotaPaginaCorsi(raw0)) continue
      if (!lezioneCadeNelGiornoIso(raw0, giorno)) continue
      const raw: Record<string, unknown> = {
        ...raw0,
        __lezioniSenzaIscritti: true,
        DataInizioPrenotazioneIscrizione: `${giorno}T00:00:00`,
      }
      const row = enrich(raw)
      row.giorno = giorno
      // Esclude corsi scaduti / disattivati (es. DataFine 2019 ancora in calendario settimanale).
      if (!isCorsoPrenotazioneAttivo(row, giorno)) continue
      const oi = String(row.oraInizio ?? "").trim()
      const of = String(row.oraFine ?? "").trim()
      if (oi && of && (oi === of || isLezioneVuotaOrarioNonCorso(oi, of))) continue
      const titolo = String(row.servizio ?? "").trim()
      const titoloU = titolo
        .toUpperCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/\s+/g, " ")
        .trim()
      if (titoloU && isCorsoPaginaCorsiTitleExcluded(titoloU)) continue
      if (isTitoloCorsoTuttoMinuscolo(titolo)) continue
      seenLez.add(idLez)
      out.push(row)
    }
    return out
  }

  try {
    let out: PrenotazioneCorsoRow[] = []
    const errors: string[] = []
    for (const whereParts of attemptWheres) {
      try {
        const recordset = ((await pool.request().input("giorno", sql.VarChar(10), giorno).query(buildQuery(whereParts)))
          .recordset ?? []) as Record<string, unknown>[]
        const mapped = mapRows(recordset)
        out = [...out, ...mapped]
        // Prima query utile: non continuare con fallback senza filtri (lenti e rumore).
        if (mapped.length > 0) break
      } catch (e) {
        errors.push((e as Error)?.message ?? String(e))
      }
    }
    if (out.length === 0 && errors.length) lastLezioniVuoteError = errors[errors.length - 1] ?? null
    lastLezioniVuoteCount = out.length
    return out
  } catch (e) {
    lastLezioniVuoteError = (e as Error)?.message ?? String(e)
    return []
  }
}

/**
 * Prenotazioni corsi (SRVW_PrenotazioniUtenti o vista configurata).
 * - Filtro opzionale per giorno: YYYY-MM-DD
 * - Numero partecipanti:
 *   - Se la vista espone già una colonna (NumeroPartecipanti/Partecipanti/Iscritti) la usiamo.
 *   - Altrimenti, se la vista è una riga-per-utente, calcoliamo COUNT(*) per gruppo tramite window function
 *     quando esistono colonne chiave per raggruppare.
 */
export async function queryPrenotazioniCorsi(params?: { giorno?: string }): Promise<PrenotazioneCorsoRow[]> {
  const p = await getPool()
  if (!p) return []
  await refreshCorsiFitnessH2oCatalog()
  const view = await resolvePrenotazioniViewName()
  const vq = qualifySqlObject(view).query
  const giorno = params?.giorno?.trim()

  const giornoOk = giorno ? /^\d{4}-\d{2}-\d{2}$/.test(giorno) : false
  const whereGiorno = giornoOk ? " WHERE CAST([Data] AS DATE) = CAST(@giorno AS DATE)" : ""

  // Scelta colonna data: NON usare "Giorno" se è testo (es. "martedì").
  // Preferiamo colonne data/ora reali e scegliamo quella convertibile.
  const dateCandidates = [
    // Prenotazioni corsi (gestionale): colonne viste in RVW_PrenotazioniUtentiAbbonamento
    "DataInizioPrenotazioneIscrizione",
    "InizioPrenotazioneIscrizione",
    "PrenotazioniListaAttesaDataInizio",
    "DataFinePrenotazioneIscrizione",
    "PrenotazioniIscrizioneOraInizio",
    "PrenotazioniIscrizioneOraFine",
    "DataOraInizio",
    "DataInizio",
    "DataLezione",
    "DataCorso",
    "DataAppuntamento",
    "DataOra",
    "Data",
  ]
  const dateCol = giornoOk ? await pickBestDateColForView(view, dateCandidates) : (await pickBestDateColForView(view, dateCandidates))
  // Se non troviamo la colonna data non possiamo filtrare in modo affidabile → evita query enorme.
  const where =
    giornoOk && dateCol
      ? ` WHERE (${sqlDateEqualsFastExpr(dateCol, "@giorno")} OR ${sqlDateEqualsExpr(dateCol, "@giorno")})`
      : ""

  // Se esiste già una colonna partecipanti, la esponiamo.
  const partecipantiCols = ["NumeroPartecipanti", "Partecipanti", "NumeroIscritti", "Iscritti"]
  let partecipantiCol: string | null = null
  for (const c of partecipantiCols) {
    if (await prenHasCol(view, c)) {
      partecipantiCol = c
      break
    }
  }

  // Tentativo di raggruppamento: colonne tipiche per identificare "una lezione/corso".
  const groupCandidates: string[] = []
  const groupTry = ["IDCorso", "CorsoId", "IDAttivita", "IDLezione", "LezioneId", "IDAppuntamento", "AppuntamentoId", "IDSchedaCorso"]
  for (const c of groupTry) {
    if (await prenHasCol(view, c)) groupCandidates.push(c)
  }
  // Se non abbiamo chiavi, proviamo a raggruppare per (nome corso + data/ora) se presenti.
  const nameTry = ["Corso", "NomeCorso", "CorsoDescrizione", "Attivita", "DescrizioneCorso"]
  for (const c of nameTry) {
    if (await prenHasCol(view, c)) groupCandidates.push(c)
  }
  if (dateCol) groupCandidates.push(dateCol)

  // De-dup dei group cols mantenendo ordine.
  const groupCols = [...new Set(groupCandidates)]

  const req = p.request()
  if (giornoOk) req.input("giorno", sql.VarChar(32), giorno)

  const filterCorsiAttivi = (rows: PrenotazioneCorsoRow[]): PrenotazioneCorsoRow[] => {
    if (!giornoOk || !giorno) return rows
    return rows.filter((r) => {
      const raw = (r.raw ?? {}) as Record<string, unknown>
      // Solo FITNESS + H2O (anche con iscritti: evita bimbi/danza/ju-jitsu in elenco)
      if (!isCorsoPaginaCorsiFitnessH2o(raw)) return false
      if (raw.__lezioniSenzaIscritti && isTitoloCorsoTuttoMinuscolo(String(r.servizio ?? ""))) return false
      return isCorsoPrenotazioneAttivo(r, giorno)
    })
  }

  const enrich = (
    raw: Record<string, unknown>,
    partecipanti?: number,
    extra?: {
      inAttesa?: boolean
      dateColOverride?: string
      waitlistSeq?: number
      orderColOverride?: string
      bookedColOverride?: string
    }
  ): PrenotazioneCorsoRow => {
    const servizio = firstNonEmpty(raw, [
      // Tipico titolo in stampa: "FITNESS - PILATES", "CORSI A PAGAMENTO - Pole Dance", ecc.
      "PrenotazioneDescrizione",
      "Servizio",
      "ServizioDescrizione",
      "DescrizioneServizio",
      "NomeServizio",
      "NomeAttivita",
      "AttivitaDescrizione",
      "DescrizioneAttivita",
      "TipoServizio",
      "Attivita",
      "Corso",
      "NomeCorso",
      "CorsoDescrizione",
      "DescrizioneCorso",
      "Lezione",
      "LezioneDescrizione",
      "DescrizioneLezione",
      "Titolo",
      "TitoloCorso",
    ])
    const oraInizio = toIsoTimeHHmm(
      firstNonEmpty(raw, [
        "OraInizio",
        "OraIn",
        "OrarioInizio",
        "PrenotazioniIscrizioneOraInizio",
        "DataOraInizio",
        "InizioPrenotazioneIscrizione",
        "DataInizioPrenotazioneIscrizione",
        "DataInizio",
        "Inizio",
        "Ora",
      ])
    )
    const oraFine = toIsoTimeHHmm(
      firstNonEmpty(raw, [
        "OraFine",
        "OraFin",
        "OrarioFine",
        "PrenotazioniIscrizioneOraFine",
        "DataOraFine",
        "DataFinePrenotazioneIscrizione",
        "DataFine",
        "Fine",
      ])
    )
    const day = toIsoDay(
      extra?.dateColOverride ? raw[extra.dateColOverride] : dateCol ? raw[dateCol] : raw.Data
    )
    const cognome = firstNonEmpty(raw, ["Cognome", "CognomeUtente", "CognomeCliente", "ClienteCognome"])
    const nome = firstNonEmpty(raw, ["Nome", "NomeUtente", "NomeCliente", "ClienteNome"])
    const prenotatoIlRaw = extra?.inAttesa
      ? (extra.bookedColOverride ? rawValIgnoreCase(raw, extra.bookedColOverride) : undefined) ??
        firstNonEmpty(raw, [
          // Ordine coda: timestamp iscrizione/operazione (non la data/ora lezione).
          "PrenotazioniListaAttesaDataOperazione",
          "PrenotazioniListaAttesaDataPrenotazione",
          "PrenotazioniListaAttesaDataInserimento",
          "PrenotazioniListaAttesaDataCreazione",
          "DataPrenotazioneListaAttesa",
          "DataOperazioneListaAttesa",
          "DataInserimentoListaAttesa",
          "DataCreazioneListaAttesa",
          "PrenotazioniListaAttesaCreatoIl",
          "PrenotazioniListaAttesaCreatedAt",
          "DataRichiesta",
          "RichiestoIl",
          "DataPrenotazione",
          "DataOperazione",
          "DataModifica",
          "CreatoIl",
          "CreatedAt",
          // Fallback: spesso coincide con lo slot lezione (stesso valore per tutti)
          "PrenotazioniListaAttesaDataInizio",
        ])
      : firstNonEmpty(raw, [
          // Prenotazione: colonna corretta vista da te
          "DataOperazionePrenotazioneIscrizione",
          "PrenotatoIl",
          "DataPrenotazione",
          "DataPrenotato",
          "PrenotazioneData",
          "DataCreazione",
          "DataCreazionePrenotazione",
          "DataCreazioneIscrizione",
          "DataCreazionePrenotazioneIscrizione",
          "DataCreazionePrenotazioneUtente",
          "DataModifica",
          "DataModificaPrenotazione",
          "CreatoIl",
          "CreatedAt",
        ])
    const prenotatoIl =
      toIsoDateTime(prenotatoIlRaw) ??
      (typeof prenotatoIlRaw === "string" ? prenotatoIlRaw : undefined)
    const note = firstNonEmpty(raw, ["Note", "Nota", "PrenotazioneNote"])
    const email = firstNonEmpty(raw, ["Email", "EMail", "E_mail", "Mail", "IndirizzoEmail"])
    const sms = firstNonEmpty(raw, ["SMS", "Sms", "Cellulare", "Telefono", "Cell", "Mobile", "TelefonoCellulare"])
    const idUtente = firstNonEmpty(raw, [
      // ID utente/anagrafica: alcune viste usano nomi diversi
      "IDUtentePrenotazioneIscrizione",
      "IdUtentePrenotazioneIscrizione",
      "PrenotazioniIscrizioneIDUtente",
      "PrenotazioneIDUtente",
      "IDUtenteIscrizione",
      "IdUtenteIscrizione",
      "IDUtente",
      "IdUtente",
      "UtenteId",
      "IDCliente",
      "IdCliente",
      "ClienteId",
      "IDAnagrafica",
      "IdAnagrafica",
      "AnagraficaId",
      "IDSocio",
      "IdSocio",
      "SocioId",
    ])
    const dataUltimoAcessoRaw = firstNonEmpty(raw, [
      "DataUltimoAccesso",
      "DataUltimoAcesso",
      "UltimoAcesso",
      "DataUltimoIngresso",
      "UltimoIngresso",
      "DataUltimoLogin",
      "UltimoLogin",
      "LastAccess",
      "LastLogin",
    ])
    const dataUltimoAcesso = toIsoDateTime(dataUltimoAcessoRaw) ?? dataUltimoAcessoRaw
    const ordineListaAttesa =
      extra?.inAttesa
        ? (() => {
            if (extra.orderColOverride) {
              const v = rawValIgnoreCase(raw, extra.orderColOverride)
              const n = v != null ? Number(v) : NaN
              if (Number.isFinite(n) && n > 0) return n
            }
            return scanWaitlistOrderFromRaw(raw)
          })()
        : undefined
    return {
      idUtente,
      giorno: day,
      servizio,
      oraInizio,
      oraFine,
      partecipanti,
      cognome,
      nome,
      prenotatoIl,
      note,
      email,
      sms,
      dataUltimoAcesso,
      inAttesa: extra?.inAttesa,
      ordineListaAttesa,
      waitlistSeq: extra?.waitlistSeq,
      raw,
    }
  }

  try {
    lastPrenotazioniQueryError = null
    lastPrenotazioniWaitlistError = null
    lastPrenotazioniWaitlistView = null
    lastPrenotazioniWaitlistDateCol = null
    lastPrenotazioniWaitlistOrderCol = null
    lastPrenotazioniWaitlistBookedCol = null
    // Ritorna sempre righe prenotazione (1 riga = 1 partecipante).
    // Niente window function (può fallire se la view ha colonne non partizionabili).
    let base: PrenotazioneCorsoRow[] = []
    if (!(giornoOk && !dateCol)) {
      const order = dateCol ? ` ORDER BY ${bracketCol(dateCol)} ASC` : ""
      const r = await req.query(`SELECT * FROM ${vq}${where}${order}`)
      const rows = (r.recordset ?? []) as Record<string, unknown>[]
      base = rows.map((raw) => enrich(raw))
    } else {
      lastPrenotazioniQueryError =
        "Colonna data non trovata nella vista prenotazioni; elencate solo lezioni senza iscritti"
    }
    if (giornoOk && giorno) {
      const vuote = await queryLezioniCorsiSenzaIscritti(giorno, base, enrich)
      if (vuote.length) base = [...base, ...vuote]
    }

    const finalize = (rows: PrenotazioneCorsoRow[]) => dropDuplicateEmptyLessons(filterCorsiAttivi(rows))

    // Lista d'attesa (se esiste): RVW_PrenotazioniListaAttesaUtenti
    try {
      const waitView = await resolvePrenotazioniWaitlistViewName()
      const wq = qualifySqlObject(waitView).query
      // Per la lista attesa preferiamo la colonna esplicita se presente.
      const preferredWaitDateCol = (await prenHasCol(waitView, "PrenotazioniListaAttesaDataInizio"))
        ? "PrenotazioniListaAttesaDataInizio"
        : null
      const wDateCol = preferredWaitDateCol ?? (await pickBestDateColForView(waitView, dateCandidates))
      lastPrenotazioniWaitlistView = waitView
      lastPrenotazioniWaitlistDateCol = wDateCol
      const wOrderCol = await pickWaitlistOrderCol(waitView)
      const wBookedCol = await pickFirstPrenCol(waitView, [
        "PrenotazioniListaAttesaDataOperazione",
        "PrenotazioniListaAttesaDataPrenotazione",
        "PrenotazioniListaAttesaDataInserimento",
        "PrenotazioniListaAttesaDataCreazione",
        "DataPrenotazioneListaAttesa",
        "DataOperazioneListaAttesa",
        "DataInserimentoListaAttesa",
        "DataOperazione",
        "DataPrenotazione",
        "CreatoIl",
      ])
      lastPrenotazioniWaitlistOrderCol = wOrderCol
      lastPrenotazioniWaitlistBookedCol = wBookedCol
      if (giornoOk && !wDateCol) return filterCorsiAttivi(base)
      const wWhere =
        giornoOk && wDateCol
          ? ` WHERE (${sqlDateEqualsFastExpr(wDateCol, "@giorno")} OR ${sqlDateEqualsExpr(wDateCol, "@giorno")})`
          : ""
      const wOrderColResolved = wOrderCol
      const wBookedColResolved = wBookedCol
      const wOrder = wOrderColResolved
        ? ` ORDER BY ${bracketCol(wOrderColResolved)} ASC`
        : wBookedColResolved
          ? ` ORDER BY ${bracketCol(wBookedColResolved)} ASC`
          : wDateCol
            ? ` ORDER BY ${bracketCol(wDateCol)} ASC`
            : ""
      const wr = await req.query(`SELECT * FROM ${wq}${wWhere}${wOrder}`)
      const wRows = (wr.recordset ?? []) as Record<string, unknown>[]
      const wait = wRows.map((raw, i) => {
        const row = enrich(raw, undefined, {
          inAttesa: true,
          dateColOverride: wDateCol ?? undefined,
          waitlistSeq: i + 1,
          orderColOverride: wOrderColResolved ?? undefined,
          bookedColOverride: wBookedColResolved ?? undefined,
        })
        // La view lista attesa spesso espone solo una datetime (es. PrenotazioniListaAttesaDataInizio):
        // usiamola anche per l'orario così il grouping combacia col corso.
        if (!row.oraInizio && wDateCol) {
          row.oraInizio = toIsoTimeHHmm(raw[wDateCol])
        }
        return row
      })
      return finalize([...base, ...wait])
    } catch (e) {
      lastPrenotazioniWaitlistError = (e as Error)?.message ?? String(e)
      return finalize(base)
    }
  } catch (e) {
    // Se la vista non esiste o colonne diverse, fallback a vuoto (come le altre query "flessibili").
    lastPrenotazioniQueryError = (e as Error)?.message ?? String(e)
    return []
  }
}
