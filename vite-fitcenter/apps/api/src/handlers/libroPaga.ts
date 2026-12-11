import type { Request, Response } from "express"
import {
  deleteLivello,
  deletePersonale,
  deleteTurno,
  insertTurno,
  listLivelli,
  updateTurno,
  messaggioQuantitaTurno,
  listMensilita,
  listPersonale,
  listTurni,
  nominativo,
  upsertLivello,
  upsertMensilita,
  upsertPersonale,
  upsertPresenza,
} from "../store/libro-paga-db.js"
import { importLibroPagaDumpFromBuffer, importLibroPagaDumpPersonaFromBuffer } from "../services/libro-paga-import.js"
import { repairLibroPagaRuoliFromDeleghe } from "../services/libro-paga-repair.js"
import {
  listLibroPagaSnapshots,
  loadLibroPagaSnapshot,
  saveLibroPagaSnapshot,
} from "../services/libro-paga-backup.js"
import { exportFullFileDb, replaceImportedDb } from "../store/libro-paga-db.js"
import { livelloSottoAlbero, personaleVisibile } from "../services/libro-paga-scope.js"
import { buildLibroPagaSnapshot, defaultMeseLpaga, isYmLpaga } from "../services/libro-paga-snapshot.js"
import {
  applicaAutoOkConvalida,
  arricchisciTornelloConvalida,
  FOGLI_ORARI_CONVALIDA,
  optionsScopeConvalida,
  payloadConvalidaMese,
  proponeConvalidaMese,
  treePerScopeConvalida,
  turniNelMesePerConvalida,
  turnoIdsFromBody,
  upsertTurnoConvalida,
  getDeleghe,
  setDeleghe,
  removePersonaleDaDeleghe,
  isMeseBloccato,
  maybeAutoBloccaMese,
  meseTurniCompletamenteConvalidati,
  setMeseBloccato,
  statoMeseBlocco,
  type TurnoConvalidaStato,
} from "../services/libro-paga-convalida.js"
import { deletePersonaleCredentials, setPersonalePassword } from "../store/libro-paga-auth.js"
import { mergePersonaleLivelli, parseLpagaRuolo, parseQualifichePersonale, parseTesserinoTecnico } from "../store/libro-paga-db.js"

function livelliFromBody(body: Record<string, unknown>) {
  const ids = Array.isArray(body.livelloIds)
    ? body.livelloIds.map((x) => String(x).trim()).filter(Boolean)
    : undefined
  const livelloId = body.livelloId != null ? String(body.livelloId).trim() : undefined
  return mergePersonaleLivelli(livelloId, ids)
}

function repartiFromBody(body: Record<string, unknown>): { repartoIds?: string[] } {
  if (body.repartoIds == null) return {}
  const ids = Array.isArray(body.repartoIds)
    ? body.repartoIds.map((x) => String(x).trim()).filter(Boolean)
    : []
  return { repartoIds: [...new Set(ids)] }
}
import { enrichPersonaleHr, syncIstruttoreCalendarioHr } from "../services/libro-paga-hr.js"
import {
  applyLibroPagaRepartiDaTurni,
  previewLibroPagaRepartiDaTurni,
} from "../services/libro-paga-reparti-da-turni.js"

function statusOf(e: unknown): number {
  const n = (e as { status?: number })?.status
  return typeof n === "number" && n >= 400 && n < 600 ? n : 500
}

function fail(res: Response, e: unknown) {
  const msg = (e as Error)?.message ?? "Errore"
  return res.status(statusOf(e)).json({ message: msg })
}

function isYmd(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s)
}

function isYm(s: string): boolean {
  return isYmLpaga(s)
}

function defaultMese(): string {
  return defaultMeseLpaga()
}

export async function getLibroPaga(req: Request, res: Response) {
  try {
    const meseRaw = String(req.query.mese ?? "").trim()
    const mese = isYm(meseRaw) ? meseRaw : defaultMese()
    const meseARaw = String(req.query.meseA ?? "").trim()
    const meseA = isYm(meseARaw) ? meseARaw : undefined
    const repartoId = String(req.query.reparto ?? "").trim()
    const livelli = await listLivelli()
    const livelloTree = repartoId ? livelloSottoAlbero(livelli, repartoId) : undefined
    res.json(await buildLibroPagaSnapshot({ mese, meseA, livelloTree }))
  } catch (e) {
    fail(res, e)
  }
}

export async function postImportDump(req: Request, res: Response) {
  try {
    const file = (req as Request & { file?: Express.Multer.File }).file
    if (!file?.buffer?.length) {
      return res.status(400).json({ message: "Seleziona un file dump Payroll (.sql o .gz)" })
    }
    const result = await importLibroPagaDumpFromBuffer(file.buffer, file.originalname || "dump.sql")
    res.json(result)
  } catch (e) {
    fail(res, e)
  }
}

export async function postImportDumpPersona(req: Request, res: Response) {
  try {
    const file = (req as Request & { file?: Express.Multer.File }).file
    if (!file?.buffer?.length) {
      return res.status(400).json({ message: "Seleziona un file dump Payroll (.sql o .gz)" })
    }
    const q = String(req.body?.q ?? req.query.q ?? "").trim()
    const mese = String(req.body?.mese ?? req.query.mese ?? "").trim()
    const result = await importLibroPagaDumpPersonaFromBuffer(file.buffer, file.originalname || "dump.sql", {
      q,
      mese: /^\d{4}-\d{2}$/.test(mese) ? mese : undefined,
    })
    res.json(result)
  } catch (e) {
    fail(res, e)
  }
}

export async function getLibroPagaSnapshots(_req: Request, res: Response) {
  try {
    res.json({ snapshots: listLibroPagaSnapshots() })
  } catch (e) {
    fail(res, e)
  }
}

export async function getLibroPagaRepartiDaTurniPreview(req: Request, res: Response) {
  try {
    const month = String(req.query.mese ?? "2026-09").trim()
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ message: "Mese non valido (YYYY-MM)" })
    }
    res.json(await previewLibroPagaRepartiDaTurni(month))
  } catch (e) {
    fail(res, e)
  }
}

export async function postLibroPagaRepartiDaTurni(req: Request, res: Response) {
  try {
    const month = String(req.body?.mese ?? "").trim()
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ message: "Mese non valido (YYYY-MM)" })
    }
    const snapshot = saveLibroPagaSnapshot(
      await exportFullFileDb(),
      `prima assegnazione reparti da turni ${month}`,
    )
    res.json({ ...(await applyLibroPagaRepartiDaTurni(month)), snapshotId: snapshot.id })
  } catch (e) {
    fail(res, e)
  }
}

export async function postLibroPagaSnapshotNow(_req: Request, res: Response) {
  try {
    const db = await exportFullFileDb()
    const meta = saveLibroPagaSnapshot(db, "manuale")
    res.json({ snapshot: meta })
  } catch (e) {
    fail(res, e)
  }
}

export async function postLibroPagaRestoreSnapshot(req: Request, res: Response) {
  try {
    const id = String(req.body?.id ?? "").trim()
    if (!id) return res.status(400).json({ message: "Id snapshot obbligatorio" })
    const db = loadLibroPagaSnapshot(id)
    if (!db) return res.status(404).json({ message: "Snapshot non trovato" })
    const storage = await replaceImportedDb(db)
    res.json({ ok: true, storage, snapshotId: id })
  } catch (e) {
    fail(res, e)
  }
}

export async function postLibroPagaRepairRuoli(req: Request, res: Response) {
  try {
    const adminUsernames = Array.isArray(req.body?.adminUsernames)
      ? req.body.adminUsernames.map((x: unknown) => String(x))
      : undefined
    const result = await repairLibroPagaRuoliFromDeleghe({ adminUsernames })
    res.json(result)
  } catch (e) {
    fail(res, e)
  }
}

export async function postLivello(req: Request, res: Response) {
  try {
    const nome = String(req.body?.nome ?? "").trim()
    if (!nome) return res.status(400).json({ message: "Nome obbligatorio" })
    const retribuzione = Number(req.body?.retribuzione)
    if (!Number.isFinite(retribuzione) || retribuzione < 0) {
      return res.status(400).json({ message: "Retribuzione non valida" })
    }
    const row = await upsertLivello({
      nome,
      parentId: String(req.body?.parentId ?? "").trim() || undefined,
      retribuzione,
      fissa: Boolean(req.body?.fissa),
      retribuibile: req.body?.retribuibile !== false,
      statistica: Boolean(req.body?.statistica),
      speciale: Boolean(req.body?.speciale),
      attivo: req.body?.attivo !== false,
    })
    res.status(201).json({ livello: row })
  } catch (e) {
    fail(res, e)
  }
}

export async function patchLivello(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").trim()
    const all = await listLivelli()
    const cur = all.find((x) => x.id === id)
    if (!cur) return res.status(404).json({ message: "Livello non trovato" })
    const nome = req.body?.nome != null ? String(req.body.nome).trim() : cur.nome
    if (!nome) return res.status(400).json({ message: "Nome obbligatorio" })
    const retribuzione = req.body?.retribuzione != null ? Number(req.body.retribuzione) : cur.retribuzione
    if (!Number.isFinite(retribuzione) || retribuzione < 0) {
      return res.status(400).json({ message: "Retribuzione non valida" })
    }
    const row = await upsertLivello({
      id,
      nome,
      parentId: req.body?.parentId != null ? String(req.body.parentId).trim() : cur.parentId,
      retribuzione,
      fissa: req.body?.fissa != null ? Boolean(req.body.fissa) : cur.fissa,
      retribuibile: req.body?.retribuibile != null ? Boolean(req.body.retribuibile) : cur.retribuibile,
      statistica: req.body?.statistica != null ? Boolean(req.body.statistica) : cur.statistica,
      speciale: req.body?.speciale != null ? Boolean(req.body.speciale) : cur.speciale,
      attivo: req.body?.attivo != null ? Boolean(req.body.attivo) : cur.attivo,
    })
    res.json({ livello: row })
  } catch (e) {
    fail(res, e)
  }
}

export async function removeLivello(req: Request, res: Response) {
  try {
    await deleteLivello(String(req.params.id ?? "").trim())
    res.json({ ok: true })
  } catch (e) {
    fail(res, e)
  }
}

export async function postPersonale(req: Request, res: Response) {
  try {
    const nome = String(req.body?.nome ?? "").trim()
    if (!nome) return res.status(400).json({ message: "Nome obbligatorio" })
    const username = String(req.body?.username ?? "").trim().toLowerCase()
    const password = String(req.body?.password ?? "")
    if (username) {
      const all = await listPersonale()
      if (all.some((p) => (p.username ?? "").toLowerCase() === username)) {
        return res.status(409).json({ message: "Username già in uso" })
      }
      if (!password) return res.status(400).json({ message: "Password obbligatoria per l'accesso a Libro paga" })
    }
    const ruolo = parseLpagaRuolo(req.body?.ruolo)
    const livelli = livelliFromBody(req.body ?? {})
    const visibilita = repartiFromBody(req.body ?? {})
    const row = await upsertPersonale({
      nome,
      cognome: String(req.body?.cognome ?? "").trim(),
      username,
      ruolo,
      ...livelli,
      ...visibilita,
      contratto: String(req.body?.contratto ?? "").trim(),
      iban: String(req.body?.iban ?? "").trim(),
      email: String(req.body?.email ?? "").trim().toLowerCase(),
      tesseramento: String(req.body?.tesseramento ?? "").trim(),
      tesseramentoScadenza: String(req.body?.tesseramentoScadenza ?? "").trim(),
      visitaMedica: String(req.body?.visitaMedica ?? "").trim(),
      qualifiche: parseQualifichePersonale(req.body?.qualifiche),
      tesserinoTecnico: parseTesserinoTecnico(req.body?.tesserinoTecnico),
      attivo: req.body?.attivo !== false,
    })
    syncIstruttoreCalendarioHr(row)
    if (username && password) await setPersonalePassword(row.id, username, password)
    const [enriched] = await enrichPersonaleHr([row])
    res.status(201).json({ personale: enriched ?? row })
  } catch (e) {
    fail(res, e)
  }
}

export async function patchPersonale(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").trim()
    const all = await listPersonale()
    const cur = all.find((x) => x.id === id)
    if (!cur) return res.status(404).json({ message: "Persona non trovata" })
    const nome = req.body?.nome != null ? String(req.body.nome).trim() : cur.nome
    if (!nome) return res.status(400).json({ message: "Nome obbligatorio" })
    const ruolo = req.body?.ruolo != null ? parseLpagaRuolo(req.body.ruolo) : cur.ruolo
    const username =
      req.body?.username != null ? String(req.body.username).trim().toLowerCase() : cur.username ?? ""
    const password = req.body?.password != null ? String(req.body.password) : ""
    if (username && username !== (cur.username ?? "").toLowerCase()) {
      if (all.some((p) => p.id !== id && (p.username ?? "").toLowerCase() === username)) {
        return res.status(409).json({ message: "Username già in uso" })
      }
    }
    const livelli =
      req.body?.livelloIds != null || req.body?.livelloId != null ? livelliFromBody(req.body ?? {}) : {}
    const visibilita = repartiFromBody(req.body ?? {})
    const row = await upsertPersonale({
      id,
      nome,
      cognome: req.body?.cognome != null ? String(req.body.cognome).trim() : cur.cognome,
      username,
      ruolo,
      ...livelli,
      ...visibilita,
      contratto: req.body?.contratto != null ? String(req.body.contratto).trim() : cur.contratto,
      iban: req.body?.iban != null ? String(req.body.iban).trim() : cur.iban,
      email: req.body?.email != null ? String(req.body.email).trim().toLowerCase() : cur.email,
      tesseramento:
        req.body?.tesseramento != null ? String(req.body.tesseramento).trim() : cur.tesseramento,
      tesseramentoScadenza:
        req.body?.tesseramentoScadenza != null
          ? String(req.body.tesseramentoScadenza).trim()
          : cur.tesseramentoScadenza,
      visitaMedica: req.body?.visitaMedica != null ? String(req.body.visitaMedica).trim() : cur.visitaMedica,
      qualifiche: req.body?.qualifiche != null ? parseQualifichePersonale(req.body.qualifiche) : cur.qualifiche,
      tesserinoTecnico:
        req.body?.tesserinoTecnico != null
          ? parseTesserinoTecnico(req.body.tesserinoTecnico)
          : cur.tesserinoTecnico,
      attivo: req.body?.attivo != null ? Boolean(req.body.attivo) : cur.attivo,
    })
    if (req.body?.tesseramento != null || req.body?.tesseramentoScadenza != null || req.body?.qualifiche != null) {
      syncIstruttoreCalendarioHr(row)
    }
    if (password) {
      if (!row.username) return res.status(400).json({ message: "Username obbligatorio per la password" })
      await setPersonalePassword(row.id, row.username, password)
    }
    const [enriched] = await enrichPersonaleHr([row])
    res.json({ personale: enriched ?? row })
  } catch (e) {
    fail(res, e)
  }
}

export async function putPersonalePassword(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").trim()
    const password = String(req.body?.password ?? "")
    const all = await listPersonale()
    const cur = all.find((x) => x.id === id)
    if (!cur) return res.status(404).json({ message: "Persona non trovata" })
    if (!cur.username) return res.status(400).json({ message: "Username obbligatorio per la password" })
    await setPersonalePassword(cur.id, cur.username, password)
    res.json({ ok: true })
  } catch (e) {
    fail(res, e)
  }
}

export async function removePersonale(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").trim()
    if (!id) return res.status(400).json({ message: "Persona mancante" })
    await deletePersonale(id)
    deletePersonaleCredentials(id)
    removePersonaleDaDeleghe(id)
    res.json({ ok: true })
  } catch (e) {
    fail(res, e)
  }
}

export async function postTurno(req: Request, res: Response) {
  try {
    const personaleId = String(req.body?.personaleId ?? "").trim()
    const livelloId = String(req.body?.livelloId ?? "").trim()
    const giorno = String(req.body?.giorno ?? "").trim()
    const quantita = Number(String(req.body?.quantita ?? "").replace(",", "."))
    if (!personaleId || !livelloId) return res.status(400).json({ message: "Persona e livello obbligatori" })
    if (!isYmd(giorno)) return res.status(400).json({ message: "Data non valida" })
    const livello = (await listLivelli()).find((x) => x.id === livelloId)
    if (!livello) return res.status(400).json({ message: "Mansione non trovata" })
    const qErr = messaggioQuantitaTurno(livello, quantita)
    if (qErr) return res.status(400).json({ message: qErr })
    const row = await insertTurno({
      personaleId,
      livelloId,
      giorno,
      quantita,
      note: String(req.body?.note ?? "").trim(),
      creatoDa: req.user?.nome || req.user?.username || "admin",
    })
    res.status(201).json({ turno: row })
  } catch (e) {
    fail(res, e)
  }
}

export async function importaTurniExcel(
  rows: unknown[],
  createdBy: string,
  scope?: { personaleIds?: ReadonlySet<string>; livelloIds?: ReadonlySet<string>; skipMesiBloccati?: boolean }
) {
    if (!rows.length) {
      const error = new Error("Nessun turno valido da importare") as Error & { status?: number }
      error.status = 400
      throw error
    }
    if (rows.length > 1000) {
      const error = new Error("Puoi importare al massimo 1000 turni per volta") as Error & { status?: number }
      error.status = 400
      throw error
    }
    const [personale, livelli, turni] = await Promise.all([listPersonale(), listLivelli(), listTurni()])
    const peopleById = new Map(personale.filter((row) => row.attivo).map((row) => [row.id, row]))
    const levelsById = new Map(livelli.filter((row) => row.attivo && row.retribuibile).map((row) => [row.id, row]))
    const duplicateKey = (row: {
      giorno: string
      personaleId: string
      livelloId: string
      quantita: number
      note?: string
    }) =>
      [
        row.giorno.slice(0, 10),
        row.personaleId,
        row.livelloId,
        row.quantita.toFixed(2),
        String(row.note ?? "")
          .trim()
          .toLocaleLowerCase("it")
          .normalize("NFD")
          .replace(/\p{M}/gu, "")
          .replace(/[^a-z0-9]+/g, " ")
          .trim(),
      ].join("|")
    const seen = new Set(turni.map(duplicateKey))
    const pronte: {
      riga: number
      personaleId: string
      livelloId: string
      giorno: string
      quantita: number
      note: string
    }[] = []
    const errori: { riga: number; message: string }[] = []
    let saltati = 0

    rows.forEach((raw: unknown, index: number) => {
      const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
      const riga = Number(input.riga) || index + 2
      const personaleId = String(input.personaleId ?? "").trim()
      const livelloId = String(input.livelloId ?? "").trim()
      const giorno = String(input.giorno ?? "").trim()
      const quantita = Number(String(input.quantita ?? "").replace(",", "."))
      const note = String(input.note ?? "").trim()
      const errors: string[] = []
      if (!peopleById.has(personaleId)) errors.push("Collaboratore non attivo o non trovato")
      if (!levelsById.has(livelloId)) errors.push("Mansione non attiva o non retribuibile")
      if (scope?.personaleIds && !scope.personaleIds.has(personaleId)) errors.push("Collaboratore fuori dalle deleghe")
      if (scope?.livelloIds && !scope.livelloIds.has(livelloId)) errors.push("Mansione fuori dalle deleghe")
      if (scope?.skipMesiBloccati && isYmd(giorno) && isMeseBloccato(giorno.slice(0, 7))) {
        errors.push("Mese chiuso dopo le convalide")
      }
      const parsedDate = isYmd(giorno) ? new Date(`${giorno}T12:00:00`) : null
      if (!parsedDate || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== giorno) {
        errors.push("Data non valida")
      }
      const level = levelsById.get(livelloId)
      const qErr = level
        ? messaggioQuantitaTurno(level, quantita)
        : !Number.isFinite(quantita) || quantita <= 0
          ? "Quantità non valida"
          : null
      if (qErr) errors.push(qErr)
      if (note.length > 500) errors.push("Le note superano il limite di 500 caratteri")
      if (errors.length) {
        errori.push({ riga, message: errors.join("; ") })
        return
      }
      const row = { personaleId, livelloId, giorno, quantita, note }
      const key = duplicateKey(row)
      if (seen.has(key)) {
        saltati += 1
        return
      }
      seen.add(key)
      pronte.push({ riga, ...row })
    })

    if (!pronte.length) return { inseriti: 0, saltati, errori, snapshotId: null }

    const snapshot = saveLibroPagaSnapshot(await exportFullFileDb(), "prima import turni Excel")
    let inseriti = 0
    for (const row of pronte) {
      try {
        await insertTurno({
          personaleId: row.personaleId,
          livelloId: row.livelloId,
          giorno: row.giorno,
          quantita: row.quantita,
          note: row.note,
          creatoDa: createdBy,
        })
        inseriti += 1
      } catch (e) {
        errori.push({ riga: row.riga, message: (e as Error)?.message ?? "Turno non importato" })
      }
    }
    return { inseriti, saltati, errori, snapshotId: snapshot.id }
}

export async function postImportTurniExcel(req: Request, res: Response) {
  try {
    const rows = Array.isArray(req.body?.righe) ? req.body.righe : []
    res.json(await importaTurniExcel(rows, req.user?.nome || req.user?.username || "admin"))
  } catch (e) {
    fail(res, e)
  }
}

export async function patchTurno(req: Request, res: Response) {
  try {
    const id = String(req.params.id ?? "").trim()
    if (!id) return res.status(400).json({ message: "Turno mancante" })
    const personaleId = String(req.body?.personaleId ?? "").trim()
    const livelloId = String(req.body?.livelloId ?? "").trim()
    const giorno = String(req.body?.giorno ?? "").trim()
    const quantita = Number(String(req.body?.quantita ?? "").replace(",", "."))
    if (!personaleId || !livelloId) return res.status(400).json({ message: "Persona e livello obbligatori" })
    if (!isYmd(giorno)) return res.status(400).json({ message: "Data non valida" })
    const livello = (await listLivelli()).find((x) => x.id === livelloId)
    if (!livello) return res.status(400).json({ message: "Mansione non trovata" })
    const qErr = messaggioQuantitaTurno(livello, quantita)
    if (qErr) return res.status(400).json({ message: qErr })
    const row = await updateTurno(id, {
      personaleId,
      livelloId,
      giorno,
      quantita,
      note: String(req.body?.note ?? "").trim(),
    })
    res.json({ turno: row })
  } catch (e) {
    fail(res, e)
  }
}

export async function removeTurno(req: Request, res: Response) {
  try {
    await deleteTurno(String(req.params.id ?? "").trim())
    res.json({ ok: true })
  } catch (e) {
    fail(res, e)
  }
}

export async function putPresenza(req: Request, res: Response) {
  try {
    const turnoId = String(req.params.id ?? "").trim()
    const valore = Number(req.body?.valore)
    if (!turnoId) return res.status(400).json({ message: "Turno mancante" })
    if (!Number.isFinite(valore) || valore < 0 || valore > 24) {
      return res.status(400).json({ message: "Valore presenza non valido" })
    }
    const row = await upsertPresenza({
      turnoId,
      valore,
      controllatoDa: req.user?.nome || req.user?.username || "admin",
    })
    res.json({ presenza: row })
  } catch (e) {
    fail(res, e)
  }
}

export async function putMensilita(req: Request, res: Response) {
  try {
    const personaleId = String(req.body?.personaleId ?? "").trim()
    const mese = String(req.body?.mese ?? "").trim()
    if (!personaleId) return res.status(400).json({ message: "Persona obbligatoria" })
    if (!isYm(mese)) return res.status(400).json({ message: "Mese non valido" })
    const saved = (await listMensilita(mese)).find((m) => m.personaleId === personaleId)
    const rawBonifico = req.body?.bonifico
    const bonifico =
      rawBonifico === undefined || rawBonifico === null || rawBonifico === ""
        ? (saved?.bonifico ?? 0)
        : Number(rawBonifico)
    if (!Number.isFinite(bonifico) || bonifico < 0) {
      return res.status(400).json({ message: "Importo non valido" })
    }
    const row = await upsertMensilita({
      personaleId,
      mese,
      bonifico,
      nota: String(req.body?.nota ?? "").trim(),
      chiuso: Boolean(req.body?.chiuso),
    })
    res.json({ mensilita: row })
  } catch (e) {
    fail(res, e)
  }
}

export async function getLibroPagaConvalida(req: Request, res: Response) {
  try {
    const meseRaw = String(req.query.mese ?? "").trim()
    const mese = isYm(meseRaw) ? meseRaw : defaultMese()
    const personaleId = String(req.query.personaleId ?? "").trim()
    if (!personaleId) return res.status(400).json({ message: "Persona obbligatoria" })
    const [personale, livelli, turniTutti] = await Promise.all([listPersonale(), listLivelli(), listTurni()])
    const pe = personale.find((p) => p.id === personaleId)
    if (!pe) return res.status(404).json({ message: "Persona non trovata" })
    const perBy = new Map(personale.map((p) => [p.id, p]))
    const repartoId = String(req.query.reparto ?? "").trim()
    const tree = repartoId ? livelloSottoAlbero(livelli, repartoId) : undefined
    const turni = turniNelMesePerConvalida({
      mese,
      turni: turniTutti,
      personale,
      livelli,
      tree,
      personaleId,
    })
    const rows = await arricchisciTornelloConvalida(
      mese,
      await proponeConvalidaMese({ mese, turni, personaleById: perBy }),
      perBy
    )
    res.json({
      mese,
      personaleId,
      personaleNome: nominativo(pe),
      rows,
      fogli: FOGLI_ORARI_CONVALIDA,
    })
  } catch (e) {
    fail(res, e)
  }
}

function filtriConvalidaAdmin(req: Request, livelli: Awaited<ReturnType<typeof listLivelli>>) {
  const body = (req.body ?? {}) as Record<string, unknown>
  const scopeId = String(req.query.scope ?? body.scope ?? req.query.reparto ?? body.reparto ?? "").trim()
  const from = String(req.query.from ?? body.from ?? "").trim()
  const to = String(req.query.to ?? body.to ?? "").trim()
  const roots = livelli.filter((l) => !l.parentId).map((l) => l.id)
  const tree = treePerScopeConvalida(livelli, undefined, scopeId)
  return {
    scopeId,
    from,
    to,
    tree,
    scopeOpzioni: optionsScopeConvalida(livelli, roots),
  }
}

export async function getLibroPagaConvalidaMese(req: Request, res: Response) {
  try {
    const meseRaw = String(req.query.mese ?? "").trim()
    const mese = isYm(meseRaw) ? meseRaw : defaultMese()
    const [personale, livelli, turniTutti] = await Promise.all([listPersonale(), listLivelli(), listTurni()])
    const perBy = new Map(personale.map((p) => [p.id, p]))
    const filtri = filtriConvalidaAdmin(req, livelli)
    const turni = turniNelMesePerConvalida({
      mese,
      turni: turniTutti,
      personale,
      livelli,
      tree: filtri.tree,
      from: filtri.from,
      to: filtri.to,
    })
    const rows = await arricchisciTornelloConvalida(
      mese,
      await proponeConvalidaMese({ mese, turni, personaleById: perBy }),
      perBy
    )
    res.json(
      payloadConvalidaMese(mese, rows, {
        scopeId: filtri.scopeId,
        from: filtri.from,
        to: filtri.to,
        scopeOpzioni: filtri.scopeOpzioni,
      })
    )
  } catch (e) {
    fail(res, e)
  }
}

export async function postLibroPagaConvalidaMese(req: Request, res: Response) {
  try {
    const meseRaw = String(req.body?.mese ?? req.query.mese ?? "").trim()
    const mese = isYm(meseRaw) ? meseRaw : defaultMese()
    const [personale, livelli, turniTutti] = await Promise.all([listPersonale(), listLivelli(), listTurni()])
    const perBy = new Map(personale.map((p) => [p.id, p]))
    const filtri = filtriConvalidaAdmin(req, livelli)
    const turni = turniNelMesePerConvalida({
      mese,
      turni: turniTutti,
      personale,
      livelli,
      tree: filtri.tree,
      from: filtri.from,
      to: filtri.to,
    })
    const rows = await arricchisciTornelloConvalida(
      mese,
      await proponeConvalidaMese({ mese, turni, personaleById: perBy }),
      perBy
    )
    const confermatiOra = applicaAutoOkConvalida(rows, String(req.user?.nome || req.user?.username || "admin"))
    maybeAutoBloccaMese(
      mese,
      turniTutti.filter((t) => t.giorno.slice(0, 7) === mese).map((t) => t.id),
      String(req.user?.nome || req.user?.username || "admin")
    )
    const aggiornate = await arricchisciTornelloConvalida(
      mese,
      await proponeConvalidaMese({ mese, turni, personaleById: perBy }),
      perBy
    )
    res.json(
      payloadConvalidaMese(mese, aggiornate, {
        confermatiOra,
        scopeId: filtri.scopeId,
        from: filtri.from,
        to: filtri.to,
        scopeOpzioni: filtri.scopeOpzioni,
      })
    )
  } catch (e) {
    fail(res, e)
  }
}

export async function putLibroPagaConvalidaTurno(req: Request, res: Response) {
  try {
    const ids = turnoIdsFromBody(req.body)
    const statoRaw = String(req.body?.stato ?? "").trim()
    const stato = (["ok", "sostituzione", "non_svolta", "da_verificare"].includes(statoRaw)
      ? statoRaw
      : "") as TurnoConvalidaStato | ""
    if (!ids.length || !stato) return res.status(400).json({ message: "Turno e stato obbligatori" })
    const turni = await listTurni()
    const byId = new Map(turni.map((x) => [x.id, x]))
    const found = ids.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => Boolean(x))
    if (!found.length) return res.status(404).json({ message: "Turno non trovato" })
    const da = String(req.user?.nome || req.user?.username || "admin")
    const nota = String(req.body?.nota ?? "").trim()
    const sostitutoNome = String(req.body?.sostitutoNome ?? "").trim()
    const rows = found.map((t) =>
      upsertTurnoConvalida({
        turnoId: t.id,
        stato,
        nota,
        sostitutoNome,
        da,
      })
    )
    const mesi = new Set(found.map((t) => t.giorno.slice(0, 7)))
    for (const mese of mesi) {
      maybeAutoBloccaMese(
        mese,
        turni.filter((x) => x.giorno.slice(0, 7) === mese).map((x) => x.id),
        da
      )
    }
    res.json({ convalida: rows[0], n: rows.length })
  } catch (e) {
    fail(res, e)
  }
}

export async function putLibroPagaMeseBlocco(req: Request, res: Response) {
  try {
    const meseRaw = String(req.body?.mese ?? "").trim()
    const mese = isYm(meseRaw) ? meseRaw : defaultMese()
    const bloccato = Boolean(req.body?.bloccato)
    const da = String(req.user?.nome || req.user?.username || "admin")
    const ids = (await listTurni()).filter((t) => t.giorno.slice(0, 7) === mese).map((t) => t.id)
    if (bloccato && !meseTurniCompletamenteConvalidati(ids)) {
      return res.status(400).json({
        message: "Prima conferma tutti i turni del mese. Poi il mese si può chiudere.",
      })
    }
    setMeseBloccato(mese, bloccato, da)
    res.json({ mese, meseBlocco: statoMeseBlocco(mese, ids) })
  } catch (e) {
    fail(res, e)
  }
}

export async function getLibroPagaDeleghe(req: Request, res: Response) {
  try {
    const managerId = String(req.query.managerId ?? "").trim()
    if (!managerId) return res.status(400).json({ message: "Responsabile obbligatorio" })
    res.json({ managerId, deleghe: getDeleghe(managerId) })
  } catch (e) {
    fail(res, e)
  }
}

export async function putLibroPagaDeleghe(req: Request, res: Response) {
  try {
    const managerId = String(req.body?.managerId ?? "").trim()
    if (!managerId) return res.status(400).json({ message: "Responsabile obbligatorio" })
    const [personale, livelli] = await Promise.all([listPersonale(), listLivelli()])
    const mgr = personale.find((p) => p.id === managerId)
    if (!mgr || (mgr.ruolo !== "manager" && mgr.ruolo !== "admin")) {
      return res.status(400).json({ message: "Responsabile non valido" })
    }
    const vis = personaleVisibile(mgr, personale, livelli)
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => String(x)) : []).filter(
      (id: string) => id && id !== managerId && vis.has(id)
    )
    const deleghe = setDeleghe(managerId, ids)
    res.json({ managerId, deleghe })
  } catch (e) {
    fail(res, e)
  }
}
