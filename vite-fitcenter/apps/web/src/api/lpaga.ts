import { getApiBase } from "./baseUrl"
import type { AmmCollabAltraAzienda, AmmCollabReport, AmmCollaboratoreRiga, LpagaMioCompenso } from "./amministrazione"
import type { LibroPagaSnapshot, LpagaLivello, LpagaRuolo } from "./libroPaga"

const API_BASE = getApiBase()
const TOKEN_KEY = "lpaga-token"

export type LpagaMe = {
  id: string
  username: string
  nome: string
  cognome?: string
  ruolo: LpagaRuolo
  livelloId?: string
  livelloIds?: string[]
  repartoIds?: string[]
  nominativo: string
}

export type LpagaPortalSnapshot = LibroPagaSnapshot & {
  me: { id: string; nominativo: string; ruolo: LpagaRuolo; repartoNome: string; livelloId?: string } | null
  livelliInseribili: LpagaLivello[]
  livelliAssegnabili?: LpagaLivello[]
  canValidate?: boolean
  deleghe?: string[]
}

export type TurnoConvalidaStato = "ok" | "sostituzione" | "non_svolta" | "da_verificare"

export type LpagaConvalidaMatch = {
  comparto: string
  date: string
  start: string
  title: string
  staff: string
  note?: string
}

export type LpagaConvalidaPayload = {
  mese: string
  personaleId: string
  personaleNome: string
  rows: {
    turnoId: string
    personaleId?: string
    giorno: string
    livelloNome: string
    personaleNome: string
    quantita: number
    importo: number
    note?: string
    proposto: TurnoConvalidaStato
    calendariAttesi?: string[]
    match?: LpagaConvalidaMatch
    sostitutiPossibili: LpagaConvalidaMatch[]
    salvato?: { stato: TurnoConvalidaStato; nota?: string; sostitutoNome?: string }
    tornello?: { disponibile: boolean; ok: boolean; orario?: string }
  }[]
  fogli: { bagnini: string; desk: string }
}

export type LpagaConvalidaMesePayload = {
  mese: string
  nTurni: number
  nDaFare?: number
  nConfermabili: number
  nAnomalie: number
  nConfermati: number
  confermatiOra?: number
  allineati?: LpagaConvalidaPayload["rows"]
  anomalie: LpagaConvalidaPayload["rows"]
  fogli: { bagnini: string; desk: string }
  settimane?: { id: string; from: string; to: string; label: string }[]
  scopeOpzioni?: { id: string; nome: string }[]
  scopeId?: string
  from?: string
  to?: string
}

function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setLpagaToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {}
}

async function lpagaRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((options.headers as Record<string, string> | undefined) ?? {}),
  }
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers })
  const text = await res.text().catch(() => "")
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  if (res.status === 401) {
    setLpagaToken(null)
    const msg =
      body && typeof body === "object" && "message" in body ? String((body as { message?: string }).message) : "Sessione scaduta"
    throw new Error(msg)
  }
  if (!res.ok) {
    const msg =
      (body && typeof body === "object" && "message" in body ? String((body as { message?: string }).message) : null) ??
      res.statusText ??
      "Errore"
    throw new Error(msg)
  }
  if (body == null) throw new Error("Risposta vuota")
  return body as T
}

export const lpagaApi = {
  hasToken: () => Boolean(getToken()),
  login: (username: string, password: string) =>
    lpagaRequest<{ token: string; user: LpagaMe }>("/lpaga/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  logout: () => lpagaRequest<{ ok: boolean }>("/lpaga/logout", { method: "POST", body: "{}" }),
  me: () => lpagaRequest<{ user: LpagaMe }>("/lpaga/me"),
  get: (mese: string, reparto?: string, meseA?: string) => {
    const q = new URLSearchParams({ mese })
    if (reparto) q.set("reparto", reparto)
    if (meseA && meseA !== mese) q.set("meseA", meseA)
    return lpagaRequest<LpagaPortalSnapshot>(`/lpaga?${q.toString()}`, { method: "GET", cache: "no-store" })
  },
  createLivello: (body: {
    nome: string
    parentId?: string
    retribuzione: number
    fissa: boolean
    retribuibile?: boolean
    attivo?: boolean
  }) => lpagaRequest<{ livello: LpagaLivello }>("/lpaga/livelli", { method: "POST", body: JSON.stringify(body) }),
  patchLivello: (id: string, body: Partial<LpagaLivello>) =>
    lpagaRequest<{ livello: LpagaLivello }>(`/lpaga/livelli/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteLivello: (id: string) =>
    lpagaRequest<{ ok: boolean }>(`/lpaga/livelli/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createTurno: (body: { personaleId: string; livelloId: string; giorno: string; quantita: number; note?: string }) =>
    lpagaRequest<{ turno: unknown }>("/lpaga/turni", { method: "POST", body: JSON.stringify(body) }),
  patchTurno: (
    id: string,
    body: { personaleId: string; livelloId: string; giorno: string; quantita: number; note?: string }
  ) =>
    lpagaRequest<{ turno: unknown }>(`/lpaga/turni/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  importTurniExcel: (righe: {
    riga: number
    personaleId: string
    livelloId: string
    giorno: string
    quantita: number
    note: string
  }[]) =>
    lpagaRequest<{ inseriti: number; saltati: number; errori: { riga: number; message: string }[]; snapshotId: string | null }>(
      "/lpaga/turni/import-excel",
      { method: "POST", body: JSON.stringify({ righe }) }
    ),
  deleteTurno: (id: string) => lpagaRequest<{ ok: boolean }>(`/lpaga/turni/${encodeURIComponent(id)}`, { method: "DELETE" }),
  putMensilita: (body: { personaleId: string; mese: string; bonifico?: number; nota?: string; chiuso: boolean }) =>
    lpagaRequest<{ mensilita: unknown }>("/lpaga/mensilita", { method: "PUT", body: JSON.stringify(body) }),
  createPersonale: (body: {
    nome: string
    cognome?: string
    username: string
    password: string
    ruolo?: LpagaRuolo
    livelloId?: string
    livelloIds?: string[]
    repartoIds?: string[]
    contratto?: string
    iban?: string
    email?: string
    tesseramento?: string
    tesseramentoScadenza?: string
    visitaMedica?: string
    qualifiche?: { id: string; data?: string }[]
    tesserinoTecnico?: {
      qualifica?: string
      sport?: string
      disciplina?: string
      numero?: string
      rilasciataIl?: string
    }
  }) => lpagaRequest<{ personale: unknown }>("/lpaga/personale", { method: "POST", body: JSON.stringify(body) }),
  patchPersonale: (id: string, body: Record<string, unknown>) =>
    lpagaRequest<{ personale: unknown }>(`/lpaga/personale/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deletePersonale: (id: string) =>
    lpagaRequest<{ ok: boolean }>(`/lpaga/personale/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setPersonalePassword: (id: string, password: string) =>
    lpagaRequest<{ ok: boolean }>(`/lpaga/personale/${encodeURIComponent(id)}/password`, {
      method: "PUT",
      body: JSON.stringify({ password }),
    }),
  getConvalida: (mese: string, personaleId: string) =>
    lpagaRequest<LpagaConvalidaPayload>(
      `/lpaga/convalida?mese=${encodeURIComponent(mese)}&personaleId=${encodeURIComponent(personaleId)}`
    ),
  getConvalidaMese: (mese: string, opts?: { scope?: string; from?: string; to?: string }) => {
    const q = new URLSearchParams({ mese })
    if (opts?.scope) q.set("scope", opts.scope)
    if (opts?.from) q.set("from", opts.from)
    if (opts?.to) q.set("to", opts.to)
    return lpagaRequest<LpagaConvalidaMesePayload>(`/lpaga/convalida-mese?${q.toString()}`)
  },
  postConvalidaMese: (mese: string, opts?: { scope?: string; from?: string; to?: string }) =>
    lpagaRequest<LpagaConvalidaMesePayload>("/lpaga/convalida-mese", {
      method: "POST",
      body: JSON.stringify({ mese, ...(opts?.scope ? { scope: opts.scope } : {}), ...(opts?.from ? { from: opts.from } : {}), ...(opts?.to ? { to: opts.to } : {}) }),
    }),
  putConvalidaTurno: (body: {
    turnoId?: string
    turnoIds?: string[]
    stato: TurnoConvalidaStato
    nota?: string
    sostitutoNome?: string
  }) => lpagaRequest<{ convalida: unknown; n?: number }>("/lpaga/convalida/turno", { method: "PUT", body: JSON.stringify(body) }),
  putMeseBlocco: (mese: string, bloccato: boolean) =>
    lpagaRequest<{ mese: string; meseBlocco: import("./libroPaga").LibroPagaSnapshot["meseBlocco"] }>("/lpaga/mese-blocco", {
      method: "PUT",
      body: JSON.stringify({ mese, bloccato }),
    }),
  getDeleghe: (managerId?: string) => {
    const q = managerId ? `?managerId=${encodeURIComponent(managerId)}` : ""
    return lpagaRequest<{ managerId: string; deleghe: string[] }>(`/lpaga/deleghe${q}`)
  },
  putDeleghe: (ids: string[], managerId?: string) =>
    lpagaRequest<{ managerId: string; deleghe: string[] }>("/lpaga/deleghe", {
      method: "PUT",
      body: JSON.stringify({ ids, managerId }),
    }),
  reportCollaboratori: (anno: number) =>
    lpagaRequest<AmmCollabReport>(`/lpaga/collaboratori/report?anno=${encodeURIComponent(String(anno))}`),
  setImportoCollaboratore: (body: { nominativo: string; mese: string; totale: number; tipo?: "sportivo" | "gestionale" }) =>
    lpagaRequest<{ row: AmmCollaboratoreRiga }>("/lpaga/collaboratori/importo", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  eliminaCollaboratoreNominativo: (body: { nominativo: string; anno: number }) =>
    lpagaRequest<{ ok: boolean; rimosse: number; nominativo: string; anno: number }>("/lpaga/collaboratori/elimina", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  setRimanenzeCollaboratore: (body: { nominativo: string; anno: number; importo: number }) =>
    lpagaRequest<{ row: { nominativo: string; anno: number; importo: number } | null }>("/lpaga/collaboratori/rimanenze", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  importCollaboratoriReport: (
    anno: number,
    righe: unknown[],
    rimanenze?: unknown[],
    opts?: { mesi?: string[]; aggiornaRimanenze?: boolean }
  ) =>
    lpagaRequest<import("./amministrazione").AmmImportEsito & { nPersone?: number; rimosse?: number }>("/lpaga/collaboratori/report/import", {
      method: "POST",
      body: JSON.stringify({
        anno,
        righe,
        rimanenze,
        mesi: opts?.mesi,
        aggiornaRimanenze: opts?.aggiornaRimanenze,
      }),
    }),
  parseStipendiPdf: (text: string, filename: string, mese: string) =>
    lpagaRequest<{
      mese: string
      sportivi: import("./amministrazione").AmmStipendiPdfRiga[]
      gestionali: import("./amministrazione").AmmStipendiPdfRiga[]
      dipendenti: import("./amministrazione").AmmStipendiPdfRiga[]
      totSportivi: number
      totGestionali: number
      totDipendenti: number
    }>("/lpaga/stipendi/pdf", {
      method: "POST",
      body: JSON.stringify({ text, filename, mese }),
    }),
  importCollaboratori: (righe: unknown[]) =>
    lpagaRequest<import("./amministrazione").AmmImportEsito>("/lpaga/collaboratori/import", {
      method: "POST",
      body: JSON.stringify({ righe }),
    }),
  mioCompenso: (anno: number) =>
    lpagaRequest<LpagaMioCompenso>(`/lpaga/mio-compenso?anno=${encodeURIComponent(String(anno))}`),
  setMiaAltraAzienda: (body: { anno: number; azienda: string; importo: number; id?: string }) =>
    lpagaRequest<{ row: AmmCollabAltraAzienda }>("/lpaga/mio-compenso/altre-aziende", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteMiaAltraAzienda: (id: string) =>
    lpagaRequest<{ row: AmmCollabAltraAzienda }>(`/lpaga/mio-compenso/altre-aziende/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
}
