import { readJson, writeJson } from "../store/persist.js"
import { listCalendarioPerConvalida } from "../handlers/calendario.js"
import type { LpagaLivello, LpagaPersonale, LpagaTurno } from "../store/libro-paga-db.js"
import { dominioLivello, nominativo } from "../store/libro-paga-db.js"
import {
  alberoCoordinatore,
  alberoDaRootsAssegnati,
  expandScopeTree,
  filtraAlberoPerFamigliaAssegnata,
  isMansionePuliziePiscina,
  livelloAlberoUnion,
  personaleVisibilitaIds,
  resolveLivelloTree,
} from "./libro-paga-scope.js"
import { isGestionaleConfigured, queryAccessiUtenti } from "./gestionale-sql.js"

const FILE = "libro-paga-convalida.json"

export type TurnoConvalidaStato = "ok" | "sostituzione" | "non_svolta" | "da_verificare"

export type TurnoConvalida = {
  turnoId: string
  stato: TurnoConvalidaStato
  nota?: string
  sostitutoNome?: string
  da: string
  at: string
}

type MeseBloccoRow = { at: string; da: string }

type ConvalidaDb = {
  deleghe: Record<string, string[]>
  turni: Record<string, TurnoConvalida>
  mesiBloccati: Record<string, MeseBloccoRow>
}

const EMPTY: ConvalidaDb = { deleghe: {}, turni: {}, mesiBloccati: {} }

function readDb(): ConvalidaDb {
  const raw = readJson<ConvalidaDb>(FILE, EMPTY)
  return {
    deleghe: raw.deleghe && typeof raw.deleghe === "object" ? raw.deleghe : {},
    turni: raw.turni && typeof raw.turni === "object" ? raw.turni : {},
    mesiBloccati: raw.mesiBloccati && typeof raw.mesiBloccati === "object" ? raw.mesiBloccati : {},
  }
}

export type MeseBloccoStato = {
  bloccato: boolean
  at: string | null
  da: string | null
  completo: boolean
  nTurni: number
  nDaFare: number
}

export function meseDaGiorno(giorno: string | undefined | null): string {
  return String(giorno ?? "").slice(0, 7)
}

export function getMeseBlocco(mese: string): { bloccato: boolean; at: string | null; da: string | null } {
  const row = readDb().mesiBloccati[mese]
  if (!row) return { bloccato: false, at: null, da: null }
  return { bloccato: true, at: row.at ?? null, da: row.da ?? null }
}

export function isMeseBloccato(mese: string): boolean {
  return Boolean(mese && readDb().mesiBloccati[mese])
}

export function setMeseBloccato(mese: string, bloccato: boolean, da: string): void {
  if (!/^\d{4}-\d{2}$/.test(mese)) return
  const db = readDb()
  if (bloccato) db.mesiBloccati[mese] = { at: new Date().toISOString(), da: da.trim() || "admin" }
  else delete db.mesiBloccati[mese]
  writeDb(db)
}

export function meseTurniCompletamenteConvalidati(turnoIds: string[]): boolean {
  if (!turnoIds.length) return false
  const db = readDb()
  return turnoIds.every((id) => {
    const s = db.turni[id]?.stato
    return Boolean(s) && s !== "da_verificare"
  })
}

export function statoMeseBlocco(mese: string, turnoIds: string[]): MeseBloccoStato {
  const lock = getMeseBlocco(mese)
  const db = readDb()
  let nDaFare = 0
  for (const id of turnoIds) {
    const s = db.turni[id]?.stato
    if (!s || s === "da_verificare") nDaFare += 1
  }
  return {
    ...lock,
    completo: turnoIds.length > 0 && nDaFare === 0,
    nTurni: turnoIds.length,
    nDaFare,
  }
}

/** Se tutti i turni del mese sono convalidati, chiude il mese (idempotente). */
export function maybeAutoBloccaMese(mese: string, turnoIds: string[], da: string): boolean {
  if (isMeseBloccato(mese)) return false
  if (!meseTurniCompletamenteConvalidati(turnoIds)) return false
  setMeseBloccato(mese, true, da)
  return true
}

export function assertMeseTurniModificabili(mese: string, ruolo: string | undefined | null): void {
  if (ruolo === "admin") return
  if (!isMeseBloccato(mese)) return
  const err = new Error("Mese chiuso dopo le convalide: solo un amministratore può modificare i turni.") as Error & {
    status?: number
  }
  err.status = 403
  throw err
}

function writeDb(db: ConvalidaDb) {
  writeJson(FILE, db)
}

function norm(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

export function namesMatchPersonale(person: Pick<LpagaPersonale, "nome" | "cognome">, staff: string): boolean {
  const staffN = norm(staff)
  if (!staffN || staffN === "-" || staffN === "corso") return false
  const cognome = norm(person.cognome ?? "")
  const nome = norm(person.nome ?? "")
  const tokens = staffN.split(" ").filter(Boolean)
  if (cognome.length >= 3) {
    const cognomeHit = tokens.some((t) => t === cognome || (cognome.length >= 4 && t.startsWith(cognome.slice(0, 4))))
    if (cognomeHit || staffN.includes(cognome)) {
      if (tokens.length === 1) return true
      if (!nome || nome.length < 2) return true
      if (staffN.includes(nome) || tokens.some((t) => t[0] === nome[0])) return true
    }
  }
  const first = (nome.split(" ")[0] ?? "").trim()
  if (first.length >= 3) {
    if (tokens.length === 1) {
      const t = tokens[0]!
      if (t === first || (t.length >= 3 && (first.startsWith(t) || t.startsWith(first)))) return true
    }
    if (tokens.length === 2 && tokens[1]!.length <= 2) {
      if ((tokens[0] === first || first.startsWith(tokens[0]!)) && (!cognome || cognome[0] === tokens[1]![0])) return true
    }
  }
  if (tokens.length === 1 && cognome.length >= 4) {
    const t = tokens[0]!
    if (t === cognome || cognome.startsWith(t) || t.startsWith(cognome.slice(0, 4))) return true
  }
  return Boolean(nome.length >= 4 && (staffN === nome || tokens.includes(nome)))
}

const COMPARTO_LABEL: Record<string, string> = {
  corsi: "Corsi fitness",
  scuola_nuoto: "Scuola nuoto",
  sala_fitness: "Sala pesi",
  piscina: "Bagnini",
  reception: "Desk",
  acquaticita: "Acquaticità",
  spogliatoi: "Spogliatoi",
  squadra: "Squadra",
  pulizie: "Pulizie",
  campus: "Campus",
  danza: "Danza",
}

function isMansioneCorsoFit(t: string): boolean {
  if (/\bscuola nuoto\b|\bsn bambini\b|\bbimbo\b|\bbimbi\b|\bistruttore nuoto/.test(t)) return false
  if (/\bnuoto\b/.test(t) && !/\bfit\b|\bterra\b|\bh ?2 ?0\b/.test(t)) return false
  return (
    /\bcorso\b|\bcorsi\b/.test(t) ||
    (/\bfit\b/.test(t) && /\bh ?2 ?0\b|\bterra\b|\baerob|\bpump\b|\bspinning|\bpilates|\byoga|\bzumba/.test(t)) ||
    /\baerob|\bpump\b|\bspinning|\bpilates|\byoga|\bzumba|\bgap\b|\bfunctional|\btrx\b|\btotem|\bstretch|\bstep\b/.test(t)
  )
}

function isMansioneAssistenza(m: string): boolean {
  return /\bassistenz/.test(m) || /\bspogliat/.test(m)
}

function isMansioneSquadra(m: string): boolean {
  return /\bsquadra\b/.test(m) || /\bagonist/.test(m) || /\besordient/.test(m) || /\bpropaganda/.test(m)
}

function isMansioneScuolaNuoto(m: string): boolean {
  if (isMansioneAssistenza(m) || isMansioneSquadra(m)) return false
  return (
    /\bscuola nuoto\b/.test(m) ||
    /\bs n\b/.test(m) ||
    /\bsn bambini\b/.test(m) ||
    /\bistruttore nuoto/.test(m) ||
    /\bbimbo\b/.test(m) ||
    /\bbimbi\b/.test(m) ||
    /\bbambin/.test(m)
  )
}

/** Mansione Libro paga → calendari FitCenter da usare (mai tutti insieme). */
export function compartiPerMansione(mansione: string, dominio?: string): string[] {
  const m = norm(mansione)
  const d = norm(dominio ?? "")
  const t = `${m} ${d}`.trim()
  if (!t) return []
  if (isMansioneAssistenza(m)) return ["spogliatoi"]
  if (isMansioneSquadra(m)) return ["squadra"]
  if (/\bsala pesi\b|\bsala fitness\b|\bpalestr/.test(t) && !/\bcorso\b|\bcorsi\b|\bscuola nuoto\b/.test(t)) {
    return ["sala_fitness"]
  }
  if (/\bbagnin/.test(t)) return ["piscina"]
  if (/\bdesk\b|\breception\b|\bsegreteri|\baccoglienza/.test(t)) return ["reception"]
  if (isMansioneCorsoFit(t)) return ["corsi"]
  if (isMansioneScuolaNuoto(m)) return ["scuola_nuoto"]
  if (/\bdanza\b/.test(t)) return ["danza"]
  if (/\bcampus\b/.test(t)) return ["campus"]
  if (/\bacquatic/.test(t)) return ["acquaticita"]
  if (/\bpuliz/.test(t)) return ["pulizie"]
  if (/\bfitness\b|\bpalestr/.test(t)) return ["sala_fitness"]
  // Solo sulla mansione: il dominio "piscina" è il reparto padre, non il calendario SN.
  if (/\bnuoto\b|\bvasca/.test(m)) return ["scuola_nuoto"]
  return []
}

export function turnoIdsFromBody(body: unknown): string[] {
  const b = (body ?? {}) as Record<string, unknown>
  const one = String(b.turnoId ?? "").trim()
  const many = Array.isArray(b.turnoIds) ? b.turnoIds.map((x) => String(x ?? "").trim()).filter(Boolean) : []
  return [...new Set(one ? [one, ...many] : many)]
}

export function labelCompartoConvalida(comparto: string): string {
  return COMPARTO_LABEL[comparto] ?? comparto
}

function daysInMonth(mese: string): string[] {
  const [ys, ms] = mese.split("-")
  const y = Number(ys)
  const mo = Number(ms)
  if (!y || !mo) return []
  const last = new Date(y, mo, 0).getDate()
  const out: string[] = []
  for (let d = 1; d <= last; d++) {
    out.push(`${ys}-${ms}-${String(d).padStart(2, "0")}`)
  }
  return out
}

export type MatchCalendario = {
  comparto: string
  date: string
  start: string
  title: string
  staff: string
  note?: string
}

export type TornelloConvalida = {
  disponibile: boolean
  ok: boolean
  orario?: string
}

export type TurnoConvalidaProposta = {
  turnoId: string
  personaleId: string
  giorno: string
  livelloNome: string
  personaleNome: string
  quantita: number
  importo: number
  note?: string
  proposto: TurnoConvalidaStato
  calendariAttesi: string[]
  match?: MatchCalendario
  sostitutiPossibili: MatchCalendario[]
  salvato?: TurnoConvalida
  tornello?: TornelloConvalida
}

export const FOGLI_ORARI_CONVALIDA = {
  bagnini: "https://docs.google.com/spreadsheets/d/1v6UXzuiJAjcdG1kcp9Yr9Y4ZHuZa721i/edit?gid=298645103#gid=298645103",
  desk: "https://docs.google.com/spreadsheets/d/1-2ar1zRVlxJRjLL97SFMt5WJgLAS96iIv4g0lGf3LgU/edit?gid=0#gid=0",
} as const

/** Mansioni visibili in convalida: admin = tutte; responsabile = sottoalbero; delegato = albero dei manager. */
export function alberoConvalidaViewer(
  me: Pick<LpagaPersonale, "id" | "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  personale: LpagaPersonale[],
  livelli: LpagaLivello[]
): Set<string> | undefined {
  if (me.ruolo === "admin") return undefined
  if (me.ruolo === "coordinator") {
    const tree = alberoCoordinatore(me, livelli)
    return tree.size ? tree : undefined
  }
  if (me.ruolo === "manager") {
    const tree = resolveLivelloTree(me, livelli)
    return tree?.size ? tree : undefined
  }
  const de = alberoDaDeleghe(me.id, personale, livelli)
  return de.size ? de : undefined
}

export function settimaneNelMese(mese: string): { id: string; from: string; to: string; label: string }[] {
  if (!/^\d{4}-\d{2}$/.test(mese)) return []
  const y = Number(mese.slice(0, 4))
  const m = Number(mese.slice(5, 7))
  const last = new Date(y, m, 0).getDate()
  const out: { id: string; from: string; to: string; label: string }[] = []
  let d = 1
  let n = 1
  while (d <= last) {
    const dow = new Date(y, m - 1, d).getDay()
    const toSun = dow === 0 ? 0 : 7 - dow
    const toDay = Math.min(last, d + toSun)
    const from = `${mese}-${String(d).padStart(2, "0")}`
    const to = `${mese}-${String(toDay).padStart(2, "0")}`
    out.push({
      id: from,
      from,
      to,
      label: `Sett. ${n} (${String(d).padStart(2, "0")}–${String(toDay).padStart(2, "0")}/${String(m).padStart(2, "0")})`,
    })
    d = toDay + 1
    n += 1
  }
  return out
}

function normMansioneScope(s: string): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

/** SUPER / Domenicale / «piscina manutenzione pulizia» sono foglie sorelle, non figlie della cartella. */
function mansioneNomeAffine(cartella: string, foglia: string): boolean {
  const a = normMansioneScope(cartella)
  const b = normMansioneScope(foglia)
  if (!a || !b) return false
  if (a === b) return true
  if (a.length >= 10 && (b.startsWith(`${a} `) || (a.startsWith(`${b} `) && b.length >= 10))) return true
  const ta = a.split(" ").filter((t) => t.length > 2)
  const tb = b.split(" ").filter((t) => t.length > 2)
  if (ta.length >= 2 && ta.every((t) => tb.includes(t))) return true
  if (tb.length >= 2 && tb.every((t) => ta.includes(t))) return true
  return false
}

function nodiAffiniPerNome(
  livelli: LpagaLivello[],
  scopeId: string,
  pool: Iterable<string>
): Set<string> {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  const scope = byId.get(scopeId)
  if (!scope) return new Set()
  const dom = dominioLivello(livelli, scopeId)
  const out = new Set<string>()
  for (const id of pool) {
    const l = byId.get(id)
    if (!l) continue
    if (!mansioneNomeAffine(scope.nome, l.nome)) continue
    const sameDom = !dom || dominioLivello(livelli, id) === dom
    const puliziePiscina = isMansionePuliziePiscina(scope.nome) && isMansionePuliziePiscina(l.nome)
    if (!sameDom && !puliziePiscina) continue
    out.add(id)
  }
  return out
}

/** Nodi su cui il responsabile può convalidare in blocco (reparti assegnati + raggruppamenti, es. Corsi Fit Terra). */
export function optionsScopeConvalida(
  livelli: LpagaLivello[],
  roots: string[],
  viewerTree?: Set<string>
): { id: string; nome: string }[] {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  const tree = viewerTree ?? alberoDaRootsAssegnati(livelli, roots)
  const seen = new Set<string>()
  const opts: { id: string; nome: string }[] = []
  const add = (id: string) => {
    const l = byId.get(id)
    if (!l || seen.has(id)) return
    seen.add(id)
    let dom = dominioLivello(livelli, id)
    if (isMansionePuliziePiscina(l.nome)) {
      const piscina = livelli.find((x) => {
        const p = (x.parentId ?? "").trim()
        return (!p || p === "0") && /piscin/i.test(x.nome)
      })
      if (piscina) dom = piscina.nome
    }
    opts.push({ id, nome: dom && dom !== l.nome ? `${dom} · ${l.nome}` : l.nome })
  }
  for (const r of roots) add(r)
  const cartelle: string[] = []
  for (const id of tree) {
    const l = byId.get(id)
    if (!l || l.retribuibile) continue
    add(id)
    const pid = (l.parentId ?? "").trim()
    if (pid && pid !== "0") cartelle.push(id)
  }
  const coperte = new Set<string>()
  for (const fid of cartelle) {
    for (const x of livelloAlberoUnion(livelli, [fid])) coperte.add(x)
  }
  for (const id of tree) {
    const l = byId.get(id)
    if (!l?.retribuibile || coperte.has(id)) continue
    add(id)
  }
  return opts.sort((a, b) => a.nome.localeCompare(b.nome, "it"))
}

export function treePerScopeConvalida(
  livelli: LpagaLivello[],
  viewerTree: Set<string> | undefined,
  scopeId: string
): Set<string> | undefined {
  const id = scopeId.trim()
  if (!id) return viewerTree
  const discendenti = expandScopeTree(livelli, [id], livelloAlberoUnion(livelli, [id]))
  const sub = filtraAlberoPerFamigliaAssegnata(livelli, discendenti, [id])
  const pool = viewerTree ?? new Set(livelli.map((l) => l.id))
  const affini = nodiAffiniPerNome(livelli, id, pool)
  for (const nid of affini) {
    const extra = expandScopeTree(livelli, [nid], livelloAlberoUnion(livelli, [nid]))
    for (const x of extra) sub.add(x)
  }
  if (!viewerTree) return sub
  if (!viewerTree.has(id) && ![...sub].some((x) => viewerTree.has(x))) return new Set()
  const out = new Set<string>()
  for (const x of sub) {
    if (viewerTree.has(x)) out.add(x)
  }
  if (viewerTree.has(id)) out.add(id)
  for (const x of affini) {
    if (viewerTree.has(x)) out.add(x)
  }
  return out
}

export function turniNelMesePerConvalida(opts: {
  mese: string
  turni: LpagaTurno[]
  personale: LpagaPersonale[]
  livelli: LpagaLivello[]
  tree?: Set<string>
  personaleId?: string
  personaleIds?: Set<string>
  from?: string
  to?: string
}): (LpagaTurno & { personaleNome: string; livelloNome: string; dominio?: string })[] {
  const livBy = new Map(opts.livelli.map((l) => [l.id, l]))
  const perBy = new Map(opts.personale.map((p) => [p.id, p]))
  const from = (opts.from ?? "").trim()
  const to = (opts.to ?? "").trim()
  return opts.turni
    .filter((t) => {
      if (t.giorno.slice(0, 7) !== opts.mese) return false
      if (from && t.giorno < from) return false
      if (to && t.giorno > to) return false
      if (opts.personaleId && t.personaleId !== opts.personaleId) return false
      if (opts.personaleIds && !opts.personaleIds.has(t.personaleId)) return false
      if (opts.tree && !opts.tree.has(t.livelloId)) return false
      return true
    })
    .map((t) => {
      const pe = perBy.get(t.personaleId)
      return {
        ...t,
        personaleNome: pe ? nominativo(pe) : "—",
        livelloNome: livBy.get(t.livelloId)?.nome ?? "—",
        dominio: t.livelloId ? dominioLivello(opts.livelli, t.livelloId) : "",
      }
    })
}

export function getDeleghe(managerId: string): string[] {
  return readDb().deleghe[managerId] ?? []
}

export function listDelegheManagerIds(): string[] {
  return Object.keys(readDb().deleghe).filter(Boolean)
}

export function setDeleghe(managerId: string, ids: string[]): string[] {
  const db = readDb()
  db.deleghe[managerId] = [...new Set(ids.map((x) => x.trim()).filter(Boolean))]
  writeDb(db)
  return db.deleghe[managerId]!
}

export function removePersonaleDaDeleghe(personaleId: string): void {
  const id = String(personaleId ?? "").trim()
  if (!id) return
  const db = readDb()
  delete db.deleghe[id]
  for (const [k, ids] of Object.entries(db.deleghe)) {
    db.deleghe[k] = (ids ?? []).filter((x) => x !== id)
  }
  writeDb(db)
}

export function viewerPuoConvalidare(
  me: Pick<LpagaPersonale, "id" | "ruolo">,
  personale: LpagaPersonale[]
): boolean {
  if (me.ruolo === "admin" || me.ruolo === "manager" || me.ruolo === "coordinator") return true
  const db = readDb()
  return personale.some((p) => p.ruolo === "manager" && (db.deleghe[p.id] ?? []).includes(me.id))
}

export function managerIdsCheDelegatoA(meId: string, personale: LpagaPersonale[]): string[] {
  const db = readDb()
  return personale.filter((p) => p.ruolo === "manager" && (db.deleghe[p.id] ?? []).includes(meId)).map((p) => p.id)
}

/** Mansioni del sottoalbero dei responsabili che hanno delegato `meId`. */
export function alberoDaDeleghe(meId: string, personale: LpagaPersonale[], livelli: LpagaLivello[]): Set<string> {
  const tree = new Set<string>()
  for (const id of managerIdsCheDelegatoA(meId, personale)) {
    const mgr = personale.find((p) => p.id === id)
    const roots = mgr ? personaleVisibilitaIds(mgr) : []
    if (!roots.length) continue
    for (const nid of alberoDaRootsAssegnati(livelli, roots)) tree.add(nid)
  }
  return tree
}

export function getTurnoConvalida(turnoId: string): TurnoConvalida | undefined {
  return readDb().turni[turnoId]
}

export function upsertTurnoConvalida(input: {
  turnoId: string
  stato: TurnoConvalidaStato
  nota?: string
  sostitutoNome?: string
  da: string
}): TurnoConvalida {
  const row: TurnoConvalida = {
    turnoId: input.turnoId,
    stato: input.stato,
    ...(input.nota?.trim() ? { nota: input.nota.trim() } : {}),
    ...(input.sostitutoNome?.trim() ? { sostitutoNome: input.sostitutoNome.trim() } : {}),
    da: input.da,
    at: new Date().toISOString(),
  }
  const db = readDb()
  db.turni[row.turnoId] = row
  writeDb(db)
  return row
}

export function conteggioConvalide(turnoIds: string[]): { n: number; ok: number } {
  const db = readDb()
  let n = 0
  let ok = 0
  for (const id of turnoIds) {
    const s = db.turni[id]?.stato
    if (!s || s === "da_verificare") continue
    n += 1
    if (s === "ok" || s === "sostituzione") ok += 1
  }
  return { n, ok }
}

export async function proponeConvalidaMese(opts: {
  mese: string
  turni: (LpagaTurno & { personaleNome: string; livelloNome: string; dominio?: string })[]
  personaleById: Map<string, LpagaPersonale>
}): Promise<TurnoConvalidaProposta[]> {
  const days = daysInMonth(opts.mese)
  const cal = await listCalendarioPerConvalida(
    days.length ? { from: days[0]!, to: days[days.length - 1]! } : undefined
  )
  const occ: MatchCalendario[] = []
  for (const date of days) {
    const dow = new Date(`${date}T12:00:00`).getDay()
    for (const e of cal.events) {
      const dateIso = String(e.dateIso ?? "").trim()
      if (e.seasonal) {
        const monthDay = date.slice(5)
        const from = e.seasonal.from
        const to = e.seasonal.to
        const inSeason = from <= to ? monthDay >= from && monthDay <= to : monthDay >= from || monthDay <= to
        if (e.dow !== dow || !inSeason) continue
      } else if (dateIso) {
        if (dateIso !== date) continue
      } else if (e.dow !== dow) continue
      occ.push({
        comparto: e.comparto,
        date,
        start: e.start,
        title: e.title,
        staff: e.staffDisplay,
        ...(e.note ? { note: e.note } : {}),
      })
    }
  }
  const byDay = new Map<string, MatchCalendario[]>()
  for (const o of occ) {
    const arr = byDay.get(o.date) ?? []
    arr.push(o)
    byDay.set(o.date, arr)
  }
  const db = readDb()
  return opts.turni.map((t) => {
    const pe = opts.personaleById.get(t.personaleId)
    const calendariAttesi = compartiPerMansione(t.livelloNome, t.dominio)
    const allowed = new Set(calendariAttesi)
    // Senza calendario atteso non si pesca da tutta la giornata (es. Corso Fit → S.N. Bambini).
    const daySlots = allowed.size
      ? (byDay.get(t.giorno) ?? []).filter((s) => allowed.has(s.comparto))
      : []
    const samePerson = pe ? daySlots.filter((s) => namesMatchPersonale(pe, s.staff)) : []
    const match = samePerson[0]
    const sostitutiPossibili = daySlots.filter((s) => !pe || !namesMatchPersonale(pe, s.staff))
    let proposto: TurnoConvalidaStato = "da_verificare"
    if (match) proposto = "ok"
    else if (sostitutiPossibili.length) proposto = "sostituzione"
    const salvato = db.turni[t.id]
    return {
      turnoId: t.id,
      personaleId: t.personaleId,
      giorno: t.giorno,
      livelloNome: t.livelloNome,
      personaleNome: t.personaleNome,
      quantita: t.quantita,
      importo: t.importo,
      ...(t.note ? { note: t.note } : {}),
      proposto,
      calendariAttesi,
      match,
      sostitutiPossibili,
      salvato,
    }
  })
}

export function isAnomaliaConvalida(row: TurnoConvalidaProposta): boolean {
  const stato = row.salvato?.stato ?? row.proposto
  return stato !== "ok"
}

export function applicaAutoOkConvalida(rows: TurnoConvalidaProposta[], da: string): number {
  let n = 0
  for (const r of rows) {
    if (r.salvato && r.salvato.stato !== "da_verificare") continue
    if (r.proposto !== "ok") continue
    upsertTurnoConvalida({ turnoId: r.turnoId, stato: "ok", da })
    n += 1
  }
  return n
}

export function payloadConvalidaMese(
  mese: string,
  rows: TurnoConvalidaProposta[],
  extra?: {
    confermatiOra?: number
    scopeId?: string
    from?: string
    to?: string
    scopeOpzioni?: { id: string; nome: string }[]
  }
) {
  const sortTurno = (a: TurnoConvalidaProposta, b: TurnoConvalidaProposta) =>
    a.personaleNome.localeCompare(b.personaleNome, "it") || a.giorno.localeCompare(b.giorno)
  const nonSalvato = (r: TurnoConvalidaProposta) => !r.salvato || r.salvato.stato === "da_verificare"
  const allineati = rows.filter((r) => r.proposto === "ok" && nonSalvato(r)).sort(sortTurno)
  const anomalie = rows.filter((r) => nonSalvato(r) && r.proposto !== "ok").sort(sortTurno)
  const confermati = rows.filter((r) => r.salvato?.stato === "ok" || r.salvato?.stato === "sostituzione")
  return {
    mese,
    nTurni: rows.length,
    nDaFare: allineati.length + anomalie.length,
    nConfermabili: allineati.length,
    nAnomalie: anomalie.length,
    nConfermati: confermati.length,
    allineati,
    anomalie,
    fogli: FOGLI_ORARI_CONVALIDA,
    settimane: settimaneNelMese(mese),
    scopeOpzioni: extra?.scopeOpzioni ?? [],
    scopeId: extra?.scopeId ?? "",
    from: extra?.from ?? "",
    to: extra?.to ?? "",
    ...(extra?.confermatiOra != null ? { confermatiOra: extra.confermatiOra } : {}),
  }
}

export function mapTurnoConvalide(): Record<string, TurnoConvalida> {
  return { ...readDb().turni }
}

function statsTurniConvalida(
  turni: { id: string }[],
  byId: Record<string, TurnoConvalida>
): { nTurni: number; nConfermati: number; nNonSvolte: number; nDaFare: number; ultima: string | null; ultimaDa: string | null } {
  let nConfermati = 0
  let nNonSvolte = 0
  let nDaFare = 0
  let ultima: string | null = null
  let ultimaDa: string | null = null
  for (const t of turni) {
    const s = byId[t.id]
    if (!s || s.stato === "da_verificare") nDaFare += 1
    else if (s.stato === "non_svolta") nNonSvolte += 1
    else nConfermati += 1
    if (s?.at && (!ultima || s.at > ultima)) {
      ultima = s.at
      ultimaDa = s.da ?? null
    }
  }
  return { nTurni: turni.length, nConfermati, nNonSvolte, nDaFare, ultima, ultimaDa }
}

/** Riepilogo convalide turni del mese: admin vede i responsabili; il responsabile il proprio scope. */
export function buildRiepilogoConvalide(opts: {
  mese: string
  turni: { id: string; giorno: string; livelloId: string }[]
  personale: LpagaPersonale[]
  livelli: LpagaLivello[]
  viewerId?: string
}) {
  const byId = mapTurnoConvalide()
  const weeks = settimaneNelMese(opts.mese)
  const tot = statsTurniConvalida(opts.turni, byId)
  const viewer = opts.viewerId ? opts.personale.find((p) => p.id === opts.viewerId) : undefined
  const soloIo = viewer?.ruolo === "manager" || viewer?.ruolo === "coordinator" ? viewer.id : undefined
  const managers = opts.personale.filter((p) => {
    if ((p.ruolo !== "manager" && p.ruolo !== "coordinator") || p.attivo === false) return false
    if (soloIo) return p.id === soloIo
    return true
  })
  const responsabili = managers
    .map((m) => {
      const roots = personaleVisibilitaIds(m)
      const tree = resolveLivelloTree(m, opts.livelli) ?? new Set<string>()
      const mine = opts.turni.filter((t) => tree.has(t.livelloId))
      const st = statsTurniConvalida(mine, byId)
      const scopes = optionsScopeConvalida(opts.livelli, roots, tree).map((s) => {
        const sub = treePerScopeConvalida(opts.livelli, tree, s.id) ?? new Set<string>()
        const list = opts.turni.filter((t) => sub.has(t.livelloId))
        return { id: s.id, nome: s.nome, livelloIds: [...sub], ...statsTurniConvalida(list, byId) }
      })
      const settimane = weeks.map((w) => ({
        ...w,
        ...statsTurniConvalida(
          mine.filter((t) => t.giorno >= w.from && t.giorno <= w.to),
          byId
        ),
      }))
      return {
        personaleId: m.id,
        nominativo: nominativo(m),
        reparto: roots.length ? roots.map((id) => opts.livelli.find((l) => l.id === id)?.nome ?? id).join(", ") : "—",
        ...st,
        scopes,
        settimane,
      }
    })
    .filter((r) => (soloIo ? r.personaleId === soloIo : r.nTurni > 0 || r.ultima))
    .sort((a, b) => a.nominativo.localeCompare(b.nominativo, "it"))
  return {
    mese: opts.mese,
    ...tot,
    settimane: weeks.map((w) => ({
      ...w,
      ...statsTurniConvalida(
        opts.turni.filter((t) => t.giorno >= w.from && t.giorno <= w.to),
        byId
      ),
    })),
    responsabili,
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/**
 * DATETIME del gestionale è naive (ora di centrale). Il driver mssql lo marca spesso come UTC:
 * non convertire Europe/Rome, usa le cifre così come sono (come in pagina Corsi).
 */
function parseAccessoWallClock(val: unknown): { ymd: string; hm: string; minutes: number } | null {
  if (val == null || val === "") return null
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const ymd = `${val.getUTCFullYear()}-${pad2(val.getUTCMonth() + 1)}-${pad2(val.getUTCDate())}`
    const hh = val.getUTCHours()
    const mi = val.getUTCMinutes()
    return { ymd, hm: `${pad2(hh)}:${pad2(mi)}`, minutes: hh * 60 + mi }
  }
  const s = String(val).trim()
  if (!s) return null
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(s)
  if (iso) {
    const hh = Number(iso[4])
    const mi = Number(iso[5])
    return { ymd: `${iso[1]}-${iso[2]}-${iso[3]}`, hm: `${pad2(hh)}:${pad2(mi)}`, minutes: hh * 60 + mi }
  }
  const it = /^(\d{2})\/(\d{2})\/(\d{4})(?:[^\d]+(\d{1,2}):(\d{2}))?/.exec(s)
  if (it) {
    const hh = Number(it[4] ?? 0)
    const mi = Number(it[5] ?? 0)
    return { ymd: `${it[3]}-${it[2]}-${it[1]}`, hm: `${pad2(hh)}:${pad2(mi)}`, minutes: hh * 60 + mi }
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return null
  const ymd = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  const hh = d.getUTCHours()
  const mi = d.getUTCMinutes()
  return { ymd, hm: `${pad2(hh)}:${pad2(mi)}`, minutes: hh * 60 + mi }
}

function rawIgnoreCase(raw: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] != null) return raw[key]
  const lk = key.toLowerCase()
  for (const rk of Object.keys(raw)) {
    if (rk.toLowerCase() === lk && raw[rk] != null) return raw[rk]
  }
  return undefined
}

function clockFromAccesso(acc: {
  dataEntrata?: string
  raw?: Record<string, unknown>
}): { ymd: string; hm: string; minutes: number } | null {
  const raw = acc.raw ?? {}
  const primary =
    rawIgnoreCase(raw, "AccessiDataOra") ??
    rawIgnoreCase(raw, "DataEntrata") ??
    rawIgnoreCase(raw, "DataIngresso") ??
    rawIgnoreCase(raw, "DataOraEntrata") ??
    acc.dataEntrata
  const parsed = parseAccessoWallClock(primary)
  if (parsed && parsed.hm !== "00:00") return parsed
  const d = parseAccessoWallClock(rawIgnoreCase(raw, "AccessiData"))
  const t = parseAccessoWallClock(rawIgnoreCase(raw, "AccessiOra"))
  if (d && t) return { ymd: d.ymd, hm: t.hm, minutes: t.minutes }
  return parsed
}

/** Solo transiti di entrata (Terminale «Ingresso dx piscina», ecc.). Le uscite non contano. */
function isIngressoTornello(raw: Record<string, unknown> | undefined): boolean {
  const r = raw ?? {}
  const parts = [
    rawIgnoreCase(r, "TerminaleDescrizione"),
    rawIgnoreCase(r, "TerminaleDesc"),
    rawIgnoreCase(r, "DescrizioneTerminale"),
    rawIgnoreCase(r, "Terminale"),
    rawIgnoreCase(r, "AccessiTerminale"),
    rawIgnoreCase(r, "TerminaleAccesso"),
    rawIgnoreCase(r, "TerminaleNome"),
    rawIgnoreCase(r, "NomeTerminale"),
    rawIgnoreCase(r, "Varco"),
    rawIgnoreCase(r, "VarcoNome"),
    rawIgnoreCase(r, "Verso"),
    rawIgnoreCase(r, "Direzione"),
    rawIgnoreCase(r, "Tipo"),
    rawIgnoreCase(r, "TipoEvento"),
    rawIgnoreCase(r, "Evento"),
    rawIgnoreCase(r, "Descrizione"),
  ]
  let blob = parts
    .map((x) => String(x ?? ""))
    .join(" ")
    .toLowerCase()
  if (!blob.trim()) {
    blob = Object.entries(r)
      .filter(([k]) => /terminal|varco|verso|direzion|tipo|event|descriz/i.test(k))
      .map(([, v]) => String(v ?? ""))
      .join(" ")
      .toLowerCase()
  }
  if (!blob.trim()) return true
  if (/\buscit[aeio]?\b|\bexit\b|\bout\b/.test(blob)) return false
  if (/\bentrata\s+subordinat/.test(blob)) return false
  return true
}

function labelAccesso(acc: { cognome?: string; nome?: string; raw?: Record<string, unknown> }): string {
  const raw = acc.raw ?? {}
  const nomeUtente = String(
    rawIgnoreCase(raw, "Nome utente") ?? rawIgnoreCase(raw, "NomeUtente") ?? ""
  ).trim()
  if (nomeUtente) return nomeUtente
  return [acc.cognome, acc.nome].filter(Boolean).join(" ").trim()
}

export async function arricchisciTornelloConvalida(
  mese: string,
  rows: TurnoConvalidaProposta[],
  personaleById: Map<string, LpagaPersonale>
): Promise<TurnoConvalidaProposta[]> {
  const vuoto = (): TornelloConvalida => ({ disponibile: false, ok: false })
  if (!rows.length) return rows
  if (!isGestionaleConfigured()) {
    return rows.map((r) => ({ ...r, tornello: vuoto() }))
  }
  const days = daysInMonth(mese)
  const from = days[0]
  const to = days[days.length - 1]
  if (!from || !to) return rows.map((r) => ({ ...r, tornello: vuoto() }))
  try {
    const accessi = await queryAccessiUtenti({ from, to })
    if (!accessi.length) return rows.map((r) => ({ ...r, tornello: { disponibile: true, ok: false } }))
    const byPersonDay = new Map<string, { hm: string; minutes: number }>()
    const people = [...new Map(rows.map((r) => [r.personaleId, personaleById.get(r.personaleId)]))]
    for (const acc of accessi) {
      if (!isIngressoTornello(acc.raw)) continue
      const clock = clockFromAccesso(acc)
      if (!clock || !clock.ymd.startsWith(mese)) continue
      const label = labelAccesso(acc)
      if (!label) continue
      for (const [id, pe] of people) {
        if (!pe) continue
        if (!namesMatchPersonale(pe, label)) continue
        const key = `${id}|${clock.ymd}`
        const prev = byPersonDay.get(key)
        if (!prev || clock.minutes < prev.minutes) byPersonDay.set(key, { hm: clock.hm, minutes: clock.minutes })
      }
    }
    return rows.map((r) => {
      const hit = byPersonDay.get(`${r.personaleId}|${r.giorno}`)
      if (!hit) return { ...r, tornello: { disponibile: true, ok: false } }
      return {
        ...r,
        tornello: { disponibile: true, ok: true, orario: hit.hm },
      }
    })
  } catch (e) {
    console.warn("[libro-paga] tornello convalida:", (e as Error)?.message ?? e)
    return rows.map((r) => ({ ...r, tornello: vuoto() }))
  }
}
