import type { Request, Response } from "express"
import sql from "mssql"
import { getScopedUser } from "../middleware/auth.js"
import * as gestionaleSql from "../services/gestionale-sql.js"

function isIsoDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s)
}

function normHHmm(s: string): string | null {
  const t = String(s ?? "").trim()
  if (!t) return null
  const m = /^(\d{1,2})[:\.](\d{2})/.exec(t)
  if (!m) return null
  const hh = String(Number(m[1])).padStart(2, "0")
  const mm = String(m[2]).padStart(2, "0")
  return /^\d{2}:\d{2}$/.test(`${hh}:${mm}`) ? `${hh}:${mm}` : null
}

function safeIdent(s: string): string | null {
  const t = String(s ?? "").trim()
  if (!t) return null
  // allow dbo.Table, [dbo].[Table], Table
  if (!/^[A-Za-z0-9_.\[\]]+$/.test(t)) return null
  return t
}

function qualifySqlObject(name: string): { query: string; objectId: string } {
  const raw = String(name ?? "").trim()
  const cleaned = raw.replace(/[\[\]]/g, "")
  if (cleaned.includes(".")) {
    const q = raw.includes("[") ? raw : raw.split(".").map((p) => `[${p}]`).join(".")
    return { query: q, objectId: cleaned }
  }
  const safe = cleaned
  return { query: `[dbo].[${safe}]`, objectId: `dbo.${safe}` }
}

async function getColsLower(objName: string): Promise<Set<string>> {
  const p = await gestionaleSql.getPoolWrite()
  if (!p) return new Set()
  try {
    const clean = qualifySqlObject(objName).objectId
    const r = await p.request().input("obj", sql.NVarChar, clean).query(
      `SELECT LOWER(c.name) AS name
       FROM sys.columns c
       WHERE c.object_id = OBJECT_ID(@obj);`
    )
    const cols = new Set<string>(((r.recordset ?? []) as any[]).map((x) => String(x.name ?? "")).filter(Boolean))
    return cols
  } catch {
    return new Set()
  }
}

type ColMeta = { name: string; isIdentity: boolean; isComputed: boolean }
async function getColsMeta(objName: string): Promise<ColMeta[]> {
  const p = await gestionaleSql.getPoolWrite()
  if (!p) return []
  try {
    const clean = qualifySqlObject(objName).objectId
    const r = await p.request().input("obj", sql.NVarChar, clean).query(
      `SELECT
         c.name AS name,
         CAST(COLUMNPROPERTY(c.object_id, c.name, 'IsIdentity') AS int) AS isIdentity,
         CAST(c.is_computed AS int) AS isComputed
       FROM sys.columns c
       WHERE c.object_id = OBJECT_ID(@obj)
       ORDER BY c.column_id ASC;`
    )
    return ((r.recordset ?? []) as any[]).map((x) => ({
      name: String(x?.name ?? "").trim(),
      isIdentity: Number(x?.isIdentity ?? 0) === 1,
      isComputed: Number(x?.isComputed ?? 0) === 1,
    })).filter((x) => !!x.name)
  } catch {
    return []
  }
}

function pickFirstCol(colsLower: Set<string>, candidates: string[]): string | null {
  for (const c of candidates) {
    if (colsLower.has(c.toLowerCase())) return c
  }
  return null
}

/** Con 1–2 iscritti si blocca di solito: cancelliamo quelle iscrizioni così i clienti possono prenotare un altro corso. Con 3+ non si toccano. */
const MAX_PRENOTAZIONI_DA_RIMUOVERE_SU_BLOCCO = 2

function rowsAffectedOf(r: { rowsAffected?: number[] } | null | undefined): number {
  const a = r?.rowsAffected
  if (!Array.isArray(a) || a.length === 0) return 0
  return Number(a[a.length - 1] ?? 0) || 0
}

function fmtItHm(sqlDt: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(sqlDt ?? "").trim())
  if (!m) return String(sqlDt ?? "").trim()
  return `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}`
}

function fmtItNow(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Come il gestionale: scala PrenotazioniUsate e annota REINTEGRAZIONE sulla riga omaggio. */
async function reintegraOmaggioPrenotazione(opts: {
  pool: sql.ConnectionPool
  idUtente: number
  idPren: number
  origineTipo: string | null
  origineId: number | null
  dataInizio: string
  dataFine: string
}): Promise<boolean> {
  const { pool, idUtente, idPren, origineTipo, origineId, dataInizio, dataFine } = opts
  const msg =
    `REINTEGRAZIONE: decrementato 1 omaggio usato per eliminazione prenotazione dal ${fmtItHm(dataInizio)} al ${fmtItHm(dataFine)}` +
    ` - Operatore: WEB - Data: ${fmtItNow()}`
  const noteSql = `
    CONVERT(varchar(max),
      ISNULL(CONVERT(varchar(max), [Note]), N'')
      + CASE WHEN NULLIF(CONVERT(varchar(max), [Note]), N'') IS NULL THEN N'' ELSE CHAR(13)+CHAR(10) END
      + @msg
    )`
  const setSql = `
    SET [PrenotazioniUsate] = [PrenotazioniUsate] - 1,
        [Note] = ${noteSql}
    WHERE [PrenotazioniUsate] > 0`

  if (String(origineTipo ?? "").trim().toUpperCase() === "O" && origineId != null && origineId > 0) {
    const rr = await pool
      .request()
      .input("idOm", sql.Int, origineId)
      .input("msg", sql.NVarChar(400), msg)
      .query(`UPDATE dbo.IscrizioniOmaggioPrenotazione ${setSql} AND [IDIscrizioniOmaggio] = @idOm;`)
    if (rowsAffectedOf(rr) > 0) return true
  }

  const fallback = await pool
    .request()
    .input("idUtente", sql.Int, idUtente)
    .input("idPren", sql.Int, idPren)
    .input("inizio", sql.VarChar(19), dataInizio.slice(0, 19).replace("T", " "))
    .input("msg", sql.NVarChar(400), msg)
    .query(`
      UPDATE TOP (1) dbo.IscrizioniOmaggioPrenotazione
      ${setSql}
        AND [IDUtente] = @idUtente
        AND [IDPrenotazione] = @idPren
        AND CAST(TRY_CONVERT(datetime, @inizio, 120) AS date) BETWEEN CAST([DataInizio] AS date) AND CAST(ISNULL([DataFine], '99991231') AS date);
    `)
  return rowsAffectedOf(fallback) > 0
}

async function rimuoviPrenotazioniPocheSuBlocco(opts: {
  pool: sql.ConnectionPool
  piQ: string
  colIdLez: string
  colIdPren: string
  colIdUtente: string | null
  colDataInizio: string
  colDataFine: string
  colOrigineTipo: string | null
  colOrigineId: string | null
  idLez: number
  idPren: number
  giorno: string
  oraInizio: string
  oraFine: string
}): Promise<{ deleted: number; omaggiReintegrati: number }> {
  const {
    pool,
    piQ,
    colIdLez,
    colIdPren,
    colIdUtente,
    colDataInizio,
    colDataFine,
    colOrigineTipo,
    colOrigineId,
    idLez,
    idPren,
    giorno,
    oraInizio,
    oraFine,
  } = opts
  if (!colIdUtente) return { deleted: 0, omaggiReintegrati: 0 }

  const slotParts = (includePren: boolean) => {
    const parts = [
      `[${colIdLez}] = @idLez`,
      `CAST([${colDataInizio}] AS date) = CAST(@giorno AS date)`,
      `LEFT(CONVERT(varchar(8), [${colDataInizio}], 108), 5) = @oi`,
      `LEFT(CONVERT(varchar(8), [${colDataFine}], 108), 5) = @of`,
      `[${colIdUtente}] IS NOT NULL`,
    ]
    if (includePren) parts.splice(1, 0, `[${colIdPren}] = @idPren`)
    return parts
  }

  const bindSlot = (req: sql.Request, includePren: boolean) => {
    req.input("idLez", sql.Int, idLez).input("giorno", sql.Date, giorno).input("oi", sql.VarChar(5), oraInizio).input("of", sql.VarChar(5), oraFine)
    if (includePren) req.input("idPren", sql.Int, idPren)
    return req
  }

  const countWhere = async (includePren: boolean): Promise<{ n: number; where: string[] }> => {
    const where = slotParts(includePren)
    const rr = await bindSlot(pool.request(), includePren).query(`SELECT COUNT(1) AS c FROM ${piQ} WHERE ${where.join(" AND ")};`)
    const n = Number((rr.recordset?.[0] as { c?: number } | undefined)?.c ?? 0) || 0
    return { n, where }
  }

  let includePren = true
  let { n, where } = await countWhere(true)
  if (n === 0) {
    const relaxed = await countWhere(false)
    n = relaxed.n
    where = relaxed.where
    includePren = false
  }
  if (n < 1 || n > MAX_PRENOTAZIONI_DA_RIMUOVERE_SU_BLOCCO) return { deleted: 0, omaggiReintegrati: 0 }

  const selCols = [
    `[${colIdUtente}] AS idUtente`,
    `[${colIdPren}] AS idPren`,
    `CONVERT(varchar(19), [${colDataInizio}], 120) AS dataInizio`,
    `CONVERT(varchar(19), [${colDataFine}], 120) AS dataFine`,
    colOrigineTipo ? `[${colOrigineTipo}] AS origineTipo` : `CAST(NULL AS varchar(4)) AS origineTipo`,
    colOrigineId ? `CAST([${colOrigineId}] AS int) AS origineId` : `CAST(NULL AS int) AS origineId`,
  ]
  const rows = ((
    await bindSlot(pool.request(), includePren).query(`SELECT ${selCols.join(", ")} FROM ${piQ} WHERE ${where.join(" AND ")};`)
  ).recordset ?? []) as Array<{
    idUtente?: number
    idPren?: number
    dataInizio?: string
    dataFine?: string
    origineTipo?: string | null
    origineId?: number | null
  }>

  let omaggiReintegrati = 0
  for (const row of rows) {
    const idU = Number(row.idUtente)
    const idP = Number(row.idPren)
    if (!Number.isFinite(idU) || idU <= 0 || !Number.isFinite(idP) || idP <= 0) continue
    try {
      const ok = await reintegraOmaggioPrenotazione({
        pool,
        idUtente: idU,
        idPren: idP,
        origineTipo: row.origineTipo != null ? String(row.origineTipo) : null,
        origineId: Number(row.origineId) > 0 ? Number(row.origineId) : null,
        dataInizio: String(row.dataInizio ?? ""),
        dataFine: String(row.dataFine ?? ""),
      })
      if (ok) omaggiReintegrati += 1
    } catch {
      // best-effort: la prenotazione va comunque cancellata
    }
  }

  const dr = await bindSlot(pool.request(), includePren).query(`DELETE FROM ${piQ} WHERE ${where.join(" AND ")};`)
  const deleted = rowsAffectedOf(dr)
  return { deleted: deleted > 0 ? deleted : n, omaggiReintegrati }
}

export async function postBloccaCorso(req: Request, res: Response) {
  const u = getScopedUser(req)
  if (u.role !== "admin" && u.role !== "corsi") return res.status(403).json({ message: "Permessi insufficienti" })

  const body = (req.body ?? {}) as any
  // In pagina Corsi, l'ID più affidabile è quello della lezione/prenotazione (IDPrenotazioneLezione).
  const idCorso = Number(body?.idCorso)
  const idPrenotazioneRaw = body?.idPrenotazione != null ? Number(body?.idPrenotazione) : null
  const giorno = String(body?.giorno ?? "").trim()
  const blocked = Boolean(body?.blocked)
  const motivo = String(body?.motivo ?? "").trim()
  const oraInizioRaw = String(body?.oraInizio ?? "").trim()
  const oraFineRaw = String(body?.oraFine ?? "").trim()

  if (!Number.isFinite(idCorso) || idCorso <= 0) return res.status(400).json({ message: "idCorso non valido" })
  if (idPrenotazioneRaw != null && (!Number.isFinite(idPrenotazioneRaw) || idPrenotazioneRaw <= 0)) {
    return res.status(400).json({ message: "idPrenotazione non valido" })
  }
  if (giorno && !isIsoDate(giorno)) return res.status(400).json({ message: "giorno non valido (YYYY-MM-DD)" })

  const p = await gestionaleSql.getPoolWrite()
  if (!p) return res.status(503).json({ message: "DB gestionale write non configurato (SQL_CONNECTION_STRING_WRITE)" })

  // Caso speciale richiesto: blocco SOLO per una data/ora (non tutta la ricorrenza).
  // Sul gestionale questo è rappresentato da righe in dbo.PrenotazioniIscrizione con IDUtente = NULL (blocco temporaneo).
  if (giorno) {
    // Orari: se non arrivano dal client, li ricaviamo da dbo.PrenotazioniLezioni (OraInizio/OraFine).
    let oraInizio = normHHmm(oraInizioRaw)
    let oraFine = normHHmm(oraFineRaw)

    // Se non ci arriva IDPrenotazione dalla view, lo ricaviamo da PrenotazioniLezioni.
    let idPrenotazione: number | null = idPrenotazioneRaw
    // Nota: anche se il client passa oraInizio/oraFine, possono essere sbagliati.
    // Se PrenotazioniLezioni espone gli orari, quelli sono la fonte autorevole.
    if (idPrenotazione == null || oraInizio == null || oraFine == null || true) {
      try {
        const rawPl = safeIdent(process.env.GESTIONALE_TABLE_PRENOTAZIONI_LEZIONI ?? "dbo.PrenotazioniLezioni") ?? "dbo.PrenotazioniLezioni"
        const plQ = qualifySqlObject(rawPl).query
        const plCols = await getColsLower(rawPl)
        const colPlId = pickFirstCol(plCols, ["IDPrenotazioneLezione", "IdPrenotazioneLezione"])
        const colPlPren = pickFirstCol(plCols, ["IDPrenotazione", "IdPrenotazione"])
        const colPlOraInizio = pickFirstCol(plCols, ["OraInizio", "OraIn"])
        const colPlOraFine = pickFirstCol(plCols, ["OraFine", "OraFin"])
        if (colPlId && colPlPren) {
          const rr = await p
            .request()
            .input("idLez", sql.Int, idCorso)
            .query(
              `SELECT TOP (1)
                 CAST([${colPlPren}] AS int) AS idPren
                 ${colPlOraInizio ? `, LEFT(CONVERT(varchar(8), [${colPlOraInizio}], 108), 5) AS oi` : ""}
                 ${colPlOraFine ? `, LEFT(CONVERT(varchar(8), [${colPlOraFine}], 108), 5) AS of` : ""}
               FROM ${plQ}
               WHERE [${colPlId}] = @idLez;`
            )
          const row = (rr.recordset?.[0] as any) ?? {}
          if (idPrenotazione == null) {
            const n = Number(row?.idPren)
            idPrenotazione = Number.isFinite(n) && n > 0 ? n : null
          }
          const oiDb = normHHmm(row?.oi)
          const ofDb = normHHmm(row?.of)
          if (oiDb) oraInizio = oiDb
          if (ofDb) oraFine = ofDb
        } else {
          // Fallback hardcoded: alcune configurazioni non permettono di leggere sys.columns,
          // ma le colonne standard esistono comunque. Proviamo direttamente.
          try {
            const rr = await p
              .request()
              .input("idLez", sql.Int, idCorso)
              .query(
                `SELECT TOP (1)
                   CAST([IDPrenotazione] AS int) AS idPren,
                   LEFT(CONVERT(varchar(8), [OraInizio], 108), 5) AS oi,
                   LEFT(CONVERT(varchar(8), [OraFine], 108), 5) AS of
                 FROM ${plQ}
                 WHERE [IDPrenotazioneLezione] = @idLez;`
              )
            const row = (rr.recordset?.[0] as any) ?? {}
            if (idPrenotazione == null) {
              const n = Number(row?.idPren)
              idPrenotazione = Number.isFinite(n) && n > 0 ? n : null
            }
            const oiDb = normHHmm(row?.oi)
            const ofDb = normHHmm(row?.of)
            if (oiDb) oraInizio = oiDb
            if (ofDb) oraFine = ofDb
          } catch {
            // ignore
          }
        }
      } catch {
        // Non azzerare: potremmo aver già ottenuto id/orari in fallback interni.
      }
    }

    // Fallback forte: se PrenotazioniLezioni non espone IDPrenotazione (o è NULL),
    // ricavalo dalla riga "vera" in PrenotazioniIscrizione (stessa lezione+orari, utente non nullo).
    if (idPrenotazione == null && oraInizio != null && oraFine != null) {
      try {
        const rawPi = safeIdent(process.env.GESTIONALE_TABLE_PRENOTAZIONI_ISCRIZIONE ?? "dbo.PrenotazioniIscrizione") ?? "dbo.PrenotazioniIscrizione"
        const piQ = qualifySqlObject(rawPi).query
        let piCols = await getColsLower(rawPi)
        if (piCols.size === 0) {
          piCols = new Set<string>([
            "idprenotazioneiscrizione",
            "idpiscrizione",
            "idprenotazione",
            "idprenotazionelezione",
            "idutente",
            "datainizio",
            "datafine",
            "originetipo",
            "origineid",
          ])
        }
        const colIdPren = pickFirstCol(piCols, ["IDPrenotazione", "IdPrenotazione"])
        const colIdLez = pickFirstCol(piCols, ["IDPrenotazioneLezione", "IdPrenotazioneLezione"])
        const colIdUtente = pickFirstCol(piCols, ["IDUtente", "IdUtente"])
        const colDataInizio = pickFirstCol(piCols, ["DataInizio", "Datainizio", "DataOraInizio", "DataOra", "Inizio", "OraInizio"])
        const colDataFine = pickFirstCol(piCols, ["DataFine", "Datafine", "DataOraFine", "Fine", "OraFine"])
        if (colIdPren && colIdLez && colDataInizio && colDataFine) {
          const req = p
            .request()
            .input("idLez", sql.Int, idCorso)
            .input("giorno", sql.Date, giorno)
            .input("oi", sql.VarChar(5), oraInizio)
            .input("of", sql.VarChar(5), oraFine)
          const where = [
            `[${colIdLez}] = @idLez`,
            `CAST([${colDataInizio}] AS date) = CAST(@giorno AS date)`,
            `LEFT(CONVERT(varchar(8), [${colDataInizio}], 108), 5) = @oi`,
            `LEFT(CONVERT(varchar(8), [${colDataFine}], 108), 5) = @of`,
            colIdUtente ? `[${colIdUtente}] IS NOT NULL` : "1=1",
            `[${colIdPren}] IS NOT NULL`,
          ]
          const rr = await req.query(
            `SELECT TOP (1) CAST([${colIdPren}] AS int) AS idPren
             FROM ${piQ}
             WHERE ${where.join(" AND ")}
             ORDER BY CAST([${colIdPren}] AS int) DESC;`
          )
          const n = Number((rr.recordset?.[0] as any)?.idPren)
          if (Number.isFinite(n) && n > 0) idPrenotazione = n
        }
      } catch {
        // ignore
      }
    }

    if (idPrenotazione == null) {
      return res.status(400).json({
        message: "Impossibile determinare IDPrenotazione per la lezione selezionata",
        debug: { idCorso, giorno, oraInizio, oraFine, idPrenotazioneRaw },
      })
    }
    if (oraInizio == null || oraFine == null) {
      return res.status(400).json({ message: "Impossibile determinare oraInizio/oraFine per la lezione selezionata" })
    }

    const rawPi = safeIdent(process.env.GESTIONALE_TABLE_PRENOTAZIONI_ISCRIZIONE ?? "dbo.PrenotazioniIscrizione") ?? "dbo.PrenotazioniIscrizione"
    const piQ = qualifySqlObject(rawPi).query
    let piCols = await getColsLower(rawPi)
    // Alcune configurazioni SQL limitano la visibilità metadati (sys.columns) anche con permessi di scrittura.
    // Se non riusciamo a leggere le colonne, proviamo un fallback con nomi "standard" del gestionale.
    if (piCols.size === 0) {
      piCols = new Set<string>([
        "idprenotazioneiscrizione",
        "idpiscrizione",
        "idprenotazione",
        "idprenotazionelezione",
        "idutente",
        "datainizio",
        "datafine",
        "dataoperazione",
        "note",
        "importo",
        "canale",
        "idoperatore",
        "originetipo",
        "origineid",
      ])
    }
    const colIdPren = pickFirstCol(piCols, ["IDPrenotazione", "IdPrenotazione"])
    const colIdLez = pickFirstCol(piCols, ["IDPrenotazioneLezione", "IdPrenotazioneLezione"])
    const colIdUtente = pickFirstCol(piCols, ["IDUtente", "IdUtente"])
    const colDataInizio = pickFirstCol(piCols, ["DataInizio", "Datainizio", "DataOraInizio", "DataOra", "Inizio", "OraInizio"])
    const colDataFine = pickFirstCol(piCols, ["DataFine", "Datafine", "DataOraFine", "Fine", "OraFine"])
    const colDataOp = pickFirstCol(piCols, ["DataOperazione", "DataOperazionePrenotazioneIscrizione", "DataModifica", "UpdatedAt"])
    const colNote = pickFirstCol(piCols, ["Note", "Nota", "Descrizione", "Motivo"])
    const colImporto = pickFirstCol(piCols, ["Importo", "Costo", "Prezzo", "Totale", "ImportoWEB", "ImportoTotem"])
    const colCanale = pickFirstCol(piCols, ["Canale", "Fonte"])
    const colOperatore = pickFirstCol(piCols, ["IDOperatore", "IdOperatore", "OperatoreId"])
    const colOrigineTipo = pickFirstCol(piCols, ["OrigineTipo"])
    const colOrigineId = pickFirstCol(piCols, ["OrigineID", "OrigineId"])

    // Non richiediamo un ID identity (IDPrenotazioneIscrizione): non serve per INSERT/DELETE e può avere nomi diversi.
    if (!colIdPren || !colIdLez || !colDataInizio || !colDataFine) {
      return res.status(503).json({
        message: "Tabella PrenotazioniIscrizione non compatibile (colonne obbligatorie mancanti)",
        debug: {
          table: rawPi,
          missing: {
            idPrenotazione: !colIdPren,
            idPrenotazioneLezione: !colIdLez,
            dataInizio: !colDataInizio,
            dataFine: !colDataFine,
          },
          hint:
            "Se 'cols' è vuoto, al DB user serve VIEW DEFINITION sulla tabella/schema oppure permessi metadata; in alternativa imposta GESTIONALE_TABLE_PRENOTAZIONI_ISCRIZIONE e rinomina colonne candidate nel codice.",
          cols: Array.from(piCols).slice(0, 120),
        },
      })
    }

    // Per allineamento gestionale, evitiamo uguaglianze su DateTime passati da Node (timezone/precisione).
    // Matchiamo per: lezione + prenotazione + giorno + HH:MM (estratto lato SQL).
    const whereParts = [
      `[${colIdLez}] = @idLez`,
      `[${colIdPren}] = @idPren`,
      `CAST([${colDataInizio}] AS date) = CAST(@giorno AS date)`,
      `LEFT(CONVERT(varchar(8), [${colDataInizio}], 108), 5) = @oi`,
      `LEFT(CONVERT(varchar(8), [${colDataFine}], 108), 5) = @of`,
    ]
    if (colIdUtente) whereParts.push(`[${colIdUtente}] IS NULL`)

    const giornoIt = giorno.split("-").reverse().join("/")
    const dtStartIt = `${giornoIt} ${oraInizio}:00`
    const dtEndIt = `${giornoIt} ${oraFine}:00`

    if (blocked) {
      let prenotazioniRimosse = 0
      let omaggiReintegrati = 0
      try {
        const rimossi = await rimuoviPrenotazioniPocheSuBlocco({
          pool: p,
          piQ,
          colIdLez,
          colIdPren,
          colIdUtente,
          colDataInizio,
          colDataFine,
          colOrigineTipo,
          colOrigineId,
          idLez: idCorso,
          idPren: idPrenotazione,
          giorno,
          oraInizio,
          oraFine,
        })
        prenotazioniRimosse = rimossi.deleted
        omaggiReintegrati = rimossi.omaggiReintegrati
      } catch {
        prenotazioniRimosse = 0
        omaggiReintegrati = 0
      }

      // Inserisce blocco se non esiste già.
      //
      // IMPORTANTISSIMO: su molte installazioni il gestionale inserisce un blocco "clonando" una riga reale
      // (stessi campi della prenotazione) e poi sovrascrive solo alcuni campi (IDUtente=NULL, Importo=0, Note, ecc).
      // Questo evita record "incompleti" che non vengono letti correttamente dal gestionale.
      //
      // Nel tuo DB (trace XE) il gestionale fa invece un INSERT "minimo" su PrenotazioniIscrizione:
      // (IDPrenotazione,IDUtente,DataInizio,DataFine,DataOperazione,Totale,IDOperatore,Note,IDPrenotazioneLezione)
      // e lascia NULL gli altri campi. Questo sembra essere ciò che rende il blocco effettivo lato prenotazioni.
      // Quindi: se le colonne standard esistono, preferiamo SEMPRE l'insert minimo (no clone).
      //
      // Strategia:
      // - se troviamo una riga "base" (stessa lezione+prenotazione+orari, con IDUtente NOT NULL) facciamo
      //   INSERT ... SELECT copiando tutte le colonne non identity/non computed, sovrascrivendo i campi noti.
      // - se non troviamo base row, fallback al vecchio INSERT "minimo".

      const meta = await getColsMeta(rawPi)
      const insertable = meta.filter((c) => !c.isIdentity && !c.isComputed).map((c) => c.name)
      const canClone = insertable.length > 0

      const colList = (name: string) => `[${name.replace(/]/g, "]]")}]`

      // Insert minimo "come gestionale"
      const canMinInsert =
        !!colIdPren && !!colIdLez && !!colDataInizio && !!colDataFine && !!colDataOp && !!colOperatore && !!colNote && !!colImporto
      const qInsMin = canMinInsert
        ? `
          IF NOT EXISTS (SELECT 1 FROM ${piQ} WHERE ${whereParts.join(" AND ")})
          BEGIN
            INSERT INTO ${piQ} (${[
              colList(colIdPren),
              colIdUtente ? colList(colIdUtente) : null,
              colList(colDataInizio),
              colList(colDataFine),
              colList(colDataOp),
              colList(colImporto),
              colList(colOperatore),
              colList(colNote),
              colList(colIdLez),
            ]
              .filter(Boolean)
              .join(", ")})
             VALUES (
               @idPren,
               ${colIdUtente ? "NULL" : ""}${colIdUtente ? "," : ""} TRY_CONVERT(datetime, @dtStartIt, 103),
               TRY_CONVERT(datetime, @dtEndIt, 103),
               GETDATE(),
               0,
               5,
               @note,
               @idLez
             );
          END
        `
        : null

      const overrides = new Map<string, string>()
      overrides.set(colIdLez, "@idLez")
      overrides.set(colIdPren, "@idPren")
      overrides.set(colDataInizio, "TRY_CONVERT(datetime, @dtStartIt, 103)")
      overrides.set(colDataFine, "TRY_CONVERT(datetime, @dtEndIt, 103)")
      if (colIdUtente) overrides.set(colIdUtente, "NULL")
      if (colImporto) overrides.set(colImporto, "0")
      if (colNote) overrides.set(colNote, "@note")
      if (colCanale) overrides.set(colCanale, "NULL")
      if (colOperatore) overrides.set(colOperatore, "5")
      if (colDataOp) overrides.set(colDataOp, "GETDATE()")

      const baseWhere = [...whereParts]
      // Base row: non deve essere già un blocco (IDUtente NOT NULL), se la colonna esiste.
      if (colIdUtente) baseWhere.push(`[${colIdUtente}] IS NOT NULL`)

      const cloneInsertSql = (() => {
        if (!canClone) return null
        const cols = insertable.map(colList).join(", ")
        const selectExprs = insertable
          .map((c) => {
            const ov = overrides.get(c)
            return ov ? `${ov} AS ${colList(c)}` : `B.${colList(c)}`
          })
          .join(", ")
        return `
          IF NOT EXISTS (SELECT 1 FROM ${piQ} WHERE ${whereParts.join(" AND ")})
          BEGIN
            IF EXISTS (SELECT 1 FROM ${piQ} B WHERE ${baseWhere.join(" AND ")})
            BEGIN
              INSERT INTO ${piQ} (${cols})
              SELECT TOP (1) ${selectExprs}
              FROM ${piQ} B
              WHERE ${baseWhere.join(" AND ")}
              ORDER BY ${colList(colIdPren)} DESC;
            END
            ELSE
            BEGIN
              -- fallback: insert minimo (senza clone)
              INSERT INTO ${piQ} (${[colIdLez, colIdPren, colDataInizio, colDataFine]
                .filter(Boolean)
                .map(colList)
                .join(", ")}${colIdUtente ? `, ${colList(colIdUtente)}` : ""}${colImporto ? `, ${colList(colImporto)}` : ""}${colNote ? `, ${colList(colNote)}` : ""}${colCanale ? `, ${colList(colCanale)}` : ""}${colOperatore ? `, ${colList(colOperatore)}` : ""}${colDataOp ? `, ${colList(colDataOp)}` : ""})
              VALUES (@idLez, @idPren, @dtStart, @dtEnd${colIdUtente ? ", NULL" : ""}${colImporto ? ", 0" : ""}${colNote ? ", @note" : ""}${colCanale ? ", NULL" : ""}${colOperatore ? ", 5" : ""}${colDataOp ? ", GETDATE()" : ""});
            END
          END
        `
      })()

      const qIns = qInsMin ?? cloneInsertSql ?? `
        IF NOT EXISTS (SELECT 1 FROM ${piQ} WHERE ${whereParts.join(" AND ")})
        BEGIN
          INSERT INTO ${piQ} ([${colIdLez}], [${colIdPren}], [${colDataInizio}], [${colDataFine}]${colIdUtente ? `, [${colIdUtente}]` : ""}${colImporto ? `, [${colImporto}]` : ""}${colNote ? `, [${colNote}]` : ""}${colCanale ? `, [${colCanale}]` : ""}${colOperatore ? `, [${colOperatore}]` : ""}${colDataOp ? `, [${colDataOp}]` : ""})
          VALUES (@idLez, @idPren, @dtStart, @dtEnd${colIdUtente ? ", NULL" : ""}${colImporto ? ", 0" : ""}${colNote ? ", @note" : ""}${colCanale ? ", NULL" : ""}${colOperatore ? ", 5" : ""}${colDataOp ? ", GETDATE()" : ""});
        END
      `

      const rr = await p
        .request()
        .input("idLez", sql.Int, idCorso)
        .input("idPren", sql.Int, idPrenotazione)
        .input("giorno", sql.Date, giorno)
        .input("oi", sql.VarChar(5), oraInizio)
        .input("of", sql.VarChar(5), oraFine)
        .input("dtStartIt", sql.VarChar(19), dtStartIt)
        .input("dtEndIt", sql.VarChar(19), dtEndIt)
        // Allineamento gestionale: per permettere sblocco via interfaccia gestionale,
        // la nota deve essere esattamente quella usata dal gestionale.
        .input("note", sql.NVarChar(200), "Blocco temporaneo")
        .query(qIns)
      const affected = Array.isArray((rr as any)?.rowsAffected) ? Number((rr as any).rowsAffected?.slice(-1)?.[0] ?? 0) : 0
      return res.json({
        ok: true,
        rowsAffected: affected,
        prenotazioniRimosse,
        omaggiReintegrati,
        table: rawPi,
        giorno,
        oraInizio,
        oraFine,
        mode: "iscrizione-insert",
      })
    }

    // Unblock: cancella le righe blocco (IDUtente NULL) per quella data/ora.
    // IMPORTANT: evitare confronti su DateTime passati da Node (timezone/precisione/rounding possono rompere il match).
    // Usiamo confronto deterministico su:
    // - CAST(DataInizio AS date) = @giorno
    // - ora (HH:MM) estratta da SQL = @oi/@of
    const whereDelParts = [
      `[${colIdLez}] = @idLez`,
      `[${colIdPren}] = @idPren`,
      `CAST([${colDataInizio}] AS date) = CAST(@giorno AS date)`,
      `LEFT(CONVERT(varchar(8), [${colDataInizio}], 108), 5) = @oi`,
      `LEFT(CONVERT(varchar(8), [${colDataFine}], 108), 5) = @of`,
    ]
    if (colIdUtente) whereDelParts.push(`[${colIdUtente}] IS NULL`)
    const qDelStrict = `DELETE FROM ${piQ} WHERE ${whereDelParts.join(" AND ")};`
    const rr = await p
      .request()
      .input("idLez", sql.Int, idCorso)
      .input("idPren", sql.Int, idPrenotazione)
      .input("giorno", sql.Date, giorno)
      .input("oi", sql.VarChar(5), oraInizio)
      .input("of", sql.VarChar(5), oraFine)
      .query(qDelStrict)
    let affected = Array.isArray((rr as any)?.rowsAffected) ? Number((rr as any).rowsAffected?.[0] ?? 0) : 0
    let mode: "iscrizione-delete" | "iscrizione-delete-relaxed" = "iscrizione-delete"

    // Se non matcha (spesso per IDPrenotazione diverso/NULL o orari incongruenti), fai fallback:
    // cancella qualsiasi blocco (IDUtente NULL) per quella lezione e quel giorno.
    if (!affected) {
      try {
        const whereRelax = [
          `[${colIdLez}] = @idLez`,
          `CAST([${colDataInizio}] AS date) = CAST(@giorno AS date)`,
        ]
        if (colIdUtente) whereRelax.push(`[${colIdUtente}] IS NULL`)
        const qDelRelax = `DELETE FROM ${piQ} WHERE ${whereRelax.join(" AND ")};`
        const r2 = await p.request().input("idLez", sql.Int, idCorso).input("giorno", sql.Date, giorno).query(qDelRelax)
        affected = Array.isArray((r2 as any)?.rowsAffected) ? Number((r2 as any).rowsAffected?.[0] ?? 0) : 0
        if (affected) mode = "iscrizione-delete-relaxed"
      } catch {
        // ignore
      }
    }
    // Best-effort: quante righe blocco restano (per debug immediato).
    let remaining = 0
    try {
      const rc = await p
        .request()
        .input("idLez", sql.Int, idCorso)
        .input("idPren", sql.Int, idPrenotazione)
        .input("giorno", sql.Date, giorno)
        .input("oi", sql.VarChar(5), oraInizio)
        .input("of", sql.VarChar(5), oraFine)
        .query(`SELECT COUNT(1) AS c FROM ${piQ} WHERE ${whereDelParts.join(" AND ")};`)
      remaining = Number((rc.recordset?.[0] as any)?.c ?? 0) || 0
    } catch {
      remaining = 0
    }
    return res.json({ ok: true, rowsAffected: affected, remaining, table: rawPi, giorno, oraInizio, oraFine, mode })
  }

  // Gestionale H2: blocco visibilità/prenotazioni della lezione su dbo.PrenotazioniLezioni.WebVisibile (o TotemVisibile).
  // Override via env se necessario.
  const rawTable = safeIdent(process.env.GESTIONALE_TABLE_PRENOTAZIONI_LEZIONI ?? "dbo.PrenotazioniLezioni") ?? "dbo.PrenotazioniLezioni"
  const q = qualifySqlObject(rawTable).query
  const colsLower = await getColsLower(rawTable)

  // Colonne possibili su PrenotazioniLezioni
  const colEnabled = pickFirstCol(colsLower, ["WebVisibile", "TotemVisibile"])
  if (!colEnabled) {
    return res.status(503).json({
      message: "Impossibile determinare colonna visibilità su PrenotazioniLezioni (attese: WebVisibile/TotemVisibile).",
    })
  }

  // Proviamo anche una colonna note/motivo se esiste (opzionale).
  const colMotivo = pickFirstCol(colsLower, ["Note"])
  const colDataOp = pickFirstCol(colsLower, ["DataOperazione", "DataModifica", "UpdatedAt", "DataAggiornamento"])

  // NB: IDCorso qui è IDPrenotazioneLezione (lezione specifica).
  try {
    const colId = pickFirstCol(colsLower, ["IDPrenotazioneLezione", "IdPrenotazioneLezione"])
    if (!colId) return res.status(503).json({ message: "Colonna IDPrenotazioneLezione non trovata" })

    // Nel gestionale H2 spesso i flag sono smallint con -1 = true, 0 = false.
    // Per non indovinare, leggiamo il valore attuale e riusiamo il "true" coerente quando sblocchiamo.
    let currentEnabled: number | null = null
    try {
      const rr = await p
        .request()
        .input("idCorso", sql.Int, idCorso)
        .query(`SELECT TOP (1) CAST([${colEnabled}] AS int) AS v FROM ${q} WHERE [${colId}] = @idCorso;`)
      const v = (rr.recordset?.[0] as any)?.v
      const n = Number(v)
      currentEnabled = Number.isFinite(n) ? n : null
    } catch {
      currentEnabled = null
    }

    const enabledValue = blocked ? 0 : currentEnabled != null && currentEnabled !== 0 ? currentEnabled : -1
    const setParts: string[] = [`[${colEnabled}] = @enabled`]
    if (colMotivo && motivo) setParts.push(`[${colMotivo}] = @motivo`)
    if (colDataOp) setParts.push(`[${colDataOp}] = GETDATE()`)

    let rreq = p.request().input("idCorso", sql.Int, idCorso).input("enabled", sql.Int, enabledValue)
    if (colMotivo && motivo) rreq = rreq.input("motivo", sql.NVarChar(500), motivo)
    const r = await rreq.query(`UPDATE ${q} SET ${setParts.join(", ")} WHERE [${colId}] = @idCorso;`)
    const affected = Array.isArray((r as any)?.rowsAffected) ? Number((r as any).rowsAffected?.[0] ?? 0) : 0
    if (!affected) return res.status(404).json({ message: "Corso non trovato o non modificabile" })

    // Opzionale: aggiorna anche la "prenotazione madre" (dbo.Prenotazioni) se ci viene passato l'ID.
    // In alcuni gestionali la visibilità web dipende sia dalla lezione che dalla prenotazione.
    let affectedPren = 0
    if (idPrenotazioneRaw != null) {
      const rawPrenTable = safeIdent(process.env.GESTIONALE_TABLE_PRENOTAZIONI ?? "dbo.Prenotazioni") ?? "dbo.Prenotazioni"
      const pq = qualifySqlObject(rawPrenTable).query
      const prenCols = await getColsLower(rawPrenTable)
      const prenIdCol = pickFirstCol(prenCols, ["IDPrenotazione", "IdPrenotazione"])
      const prenEnabledCol = pickFirstCol(prenCols, ["WebVisibile", "TotemVisibile", "Attivo"])
      if (prenIdCol && prenEnabledCol) {
        const rr = await p
          .request()
          .input("idPren", sql.Int, idPrenotazioneRaw)
          .input("enabled", sql.Int, enabledValue)
          .query(`UPDATE ${pq} SET [${prenEnabledCol}] = @enabled WHERE [${prenIdCol}] = @idPren;`)
        affectedPren = Array.isArray((rr as any)?.rowsAffected) ? Number((rr as any).rowsAffected?.[0] ?? 0) : 0
      }
    }

    return res.json({
      ok: true,
      rowsAffected: affected,
      table: rawTable,
      colEnabled,
      enabledValue,
      giorno: giorno || null,
      ...(idPrenotazioneRaw != null ? { rowsAffectedPrenotazione: affectedPren } : {}),
    })
  } catch (e) {
    return res.status(500).json({ message: (e as Error).message })
  }
}

export async function getBlocchiCorsiGiorno(req: Request, res: Response) {
  const u = getScopedUser(req)
  if (u.role !== "admin" && u.role !== "corsi") return res.status(403).json({ message: "Permessi insufficienti" })

  const giorno = String(req.query.giorno ?? "").trim()
  if (!isIsoDate(giorno)) return res.status(400).json({ message: "Parametro giorno non valido (YYYY-MM-DD)" })

  // Importante: la lista blocchi legge dbo.PrenotazioniIscrizione. Spesso l'utente READ non ha SELECT su questa tabella.
  // Usiamo quindi la connessione WRITE (se configurata) e facciamo fallback alla READ.
  const p = (await gestionaleSql.getPoolWrite()) ?? (await gestionaleSql.getPool())
  if (!p) return res.status(503).json({ message: "DB gestionale non configurato (SQL_CONNECTION_STRING[_WRITE])" })

  const rawPi = safeIdent(process.env.GESTIONALE_TABLE_PRENOTAZIONI_ISCRIZIONE ?? "dbo.PrenotazioniIscrizione") ?? "dbo.PrenotazioniIscrizione"
  const piQ = qualifySqlObject(rawPi).query
  let piCols = await getColsLower(rawPi)
  // Se l'utente DB non ha visibilità metadati (sys.columns), fallback ai nomi standard.
  if (piCols.size === 0) {
    piCols = new Set<string>([
      "idprenotazioneiscrizione",
      "idprenotazione",
      "idprenotazionelezione",
      "idutente",
      "datainizio",
      "datafine",
      "dataoperazione",
      "note",
      "importo",
      "canale",
      "idoperatore",
    ])
  }

  const colIdLez = pickFirstCol(piCols, ["IDPrenotazioneLezione", "IdPrenotazioneLezione"])
  const colIdPren = pickFirstCol(piCols, ["IDPrenotazione", "IdPrenotazione"])
  const colIdUtente = pickFirstCol(piCols, ["IDUtente", "IdUtente"])
  const colDataInizio = pickFirstCol(piCols, ["DataInizio", "Datainizio", "DataOraInizio", "DataOra", "Inizio", "OraInizio"])
  const colDataFine = pickFirstCol(piCols, ["DataFine", "Datafine", "DataOraFine", "Fine", "OraFine"])
  const colNote = pickFirstCol(piCols, ["Note", "Nota", "Descrizione", "Motivo"])

  if (!colIdLez || !colDataInizio) {
    return res.status(503).json({ message: "PrenotazioniIscrizione: colonne non trovate", debug: { table: rawPi } })
  }

  // Blocchi = righe con IDUtente NULL nel giorno richiesto (per data inizio).
  const whereParts = [`CAST([${colDataInizio}] AS date) = CAST(@giorno AS date)`]
  if (colIdUtente) whereParts.push(`[${colIdUtente}] IS NULL`)

  const selectCols = [
    colIdLez ? `[${colIdLez}] AS idPrenotazioneLezione` : "NULL AS idPrenotazioneLezione",
    colIdPren ? `[${colIdPren}] AS idPrenotazione` : "NULL AS idPrenotazione",
    // Importante: serializzare datetime come stringa locale (non Date->ISO Z) per evitare shift timezone sul client.
    colDataInizio
      ? `CONVERT(varchar(19), [${colDataInizio}], 120) AS dataInizioSql`
      : "NULL AS dataInizioSql",
    colDataFine ? `CONVERT(varchar(19), [${colDataFine}], 120) AS dataFineSql` : "NULL AS dataFineSql",
    colDataInizio ? `LEFT(CONVERT(varchar(8), [${colDataInizio}], 108), 5) AS oraInizio` : "NULL AS oraInizio",
    colDataFine ? `LEFT(CONVERT(varchar(8), [${colDataFine}], 108), 5) AS oraFine` : "NULL AS oraFine",
    colNote ? `[${colNote}] AS note` : "NULL AS note",
  ]

  const q = `
    SELECT ${selectCols.join(", ")}
    FROM ${piQ}
    WHERE ${whereParts.join(" AND ")}
  `

  const rr = await p.request().input("giorno", sql.Date, giorno).query(q)
  const rows = (rr.recordset ?? []) as any[]
  return res.json({ ok: true, rows })
}

