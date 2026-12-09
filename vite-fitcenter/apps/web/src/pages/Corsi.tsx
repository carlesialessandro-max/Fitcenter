import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { prenotazioniApi, type AccessoUtenteRow, type PrenotazioneCorsoRow } from "@/api/prenotazioni"
import { calendarioApi, type CalendarioMergedEventDto } from "@/api/calendario"
import { corsiGestioneApi, type CorsiClienteSearchHit, type CorsiGestioneDayDto, type CorsiWalkIn } from "@/api/corsiGestione"
import { CorsiAggiungiCliente } from "@/components/CorsiAggiungiCliente"
import { useAuth } from "@/contexts/AuthContext"
import { whatsAppMeUrl } from "@/lib/whatsappPhone"

export function isoToday(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

export function monthRangeFromDay(dayIso: string): { from: string; to: string; monthKey: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayIso)
  if (!m) return { from: dayIso, to: dayIso, monthKey: dayIso.slice(0, 7) }
  const y = Number(m[1])
  const mo = Number(m[2]) // 1..12
  const from = `${m[1]}-${m[2]}-01`
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate() // day 0 of next month = last day of current month
  const endOfMonth = `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`
  const monthKey = `${m[1]}-${m[2]}`
  // No-show (assenze mese): non considerare prenotazioni future.
  // Se il mese selezionato è quello corrente, il range termina a oggi.
  const today = isoToday()
  const to = monthKey === today.slice(0, 7) ? (today < endOfMonth ? today : endOfMonth) : endOfMonth
  return { from, to, monthKey }
}

export function fmtDateIt(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return iso
  return `${m[3]}/${m[2]}/${m[1]}`
}

export function fmtTimeDot(hhmm: string): string {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm)
  return m ? `${m[1]}.${m[2]}` : hhmm
}

export type CorsoGroup = {
  key: string
  servizio: string
  giorno: string
  oraInizio?: string
  oraFine?: string
  idLezione?: number
  idPrenotazione?: number
  webVisibile?: number
  isBloccato?: boolean
  partecipanti: PrenotazioneCorsoRow[]
}

function lessonIdFromRaw(raw: any): number | null {
  const v =
    firstNonEmptyStr(raw?.IDPrenotazioneLezione) ??
    firstNonEmptyStr(raw?.IdPrenotazioneLezione) ??
    firstNonEmptyStr(raw?.IDLezione) ??
    firstNonEmptyStr(raw?.LezioneId) ??
    firstNonEmptyStr(raw?.IDAppuntamento) ??
    firstNonEmptyStr(raw?.AppuntamentoId) ??
    null
  const n = v != null ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function prenotazioneIdFromRaw(raw: any): number | null {
  const v = firstNonEmptyStr(raw?.IDPrenotazione) ?? firstNonEmptyStr(raw?.IdPrenotazione) ?? null
  const n = v != null ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function webVisibileFromRaw(raw: any): number | null {
  const v = raw?.WebVisibile ?? raw?.webVisibile ?? null
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function firstNonEmptyStr(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim() : String(v ?? "").trim()
  return s ? s : undefined
}

function getCorsoTitolo(r: PrenotazioneCorsoRow): string {
  const raw = (r.raw ?? {}) as any
  return (
    firstNonEmptyStr(r.servizio) ??
    firstNonEmptyStr(raw?.PrenotazioneDescrizione) ??
    firstNonEmptyStr(raw?.ServizioDescrizione) ??
    firstNonEmptyStr(raw?.DescrizioneServizio) ??
    firstNonEmptyStr(raw?.NomeServizio) ??
    firstNonEmptyStr(raw?.AttivitaDescrizione) ??
    firstNonEmptyStr(raw?.DescrizioneAttivita) ??
    firstNonEmptyStr(raw?.CorsoDescrizione) ??
    firstNonEmptyStr(raw?.DescrizioneCorso) ??
    firstNonEmptyStr(raw?.NomeCorso) ??
    firstNonEmptyStr(raw?.Corso) ??
    "—"
  )
}

export type CorsoAmbito = "tutti" | "fitness" | "h2o"

function normalizeCorsoText(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** Lezione vuota con titolo tutto minuscolo = serie vecchia (es. «sbarra a terra» vs «SBARRA A TERRA»). */
function isTitoloCorsoTuttoMinuscolo(s: string): boolean {
  const t = s.trim()
  if (!t) return false
  const letters = t.replace(/[^A-Za-zÀ-ÿ]/g, "")
  if (letters.length < 3) return false
  return t === t.toLocaleLowerCase("it-IT") && t !== t.toLocaleUpperCase("it-IT")
}

function hhmmToMinuti(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/** Fascia aperta (es. Total Flex 08:00–23:00), non una lezione da 45–60 min. */
function isLezioneVuotaOrarioNonCorso(oraInizio?: string, oraFine?: string): boolean {
  if (!oraInizio || !oraFine) return false
  const a = hhmmToMinuti(oraInizio)
  const b = hhmmToMinuti(oraFine)
  if (a == null || b == null) return false
  const dur = b - a
  return dur <= 0 || dur >= 180
}

/** Solo fuori da FITNESS/H2O (tesseramenti, appuntamenti, scuola nuoto, spa, danza). */
function isCorsoTitoloNonAttivo(servizio: string): boolean {
  const t = normalizeCorsoText(servizio)
  if (!t) return false
  if (/\bUISP\b/.test(t) || /\bAPPUNTAMENTI?\b/.test(t)) return true
  if (/\bESORDIENTI\b/.test(t)) return true
  if (/ACQUATICIT/.test(t)) return true
  if (/^AQ(\s|$)/.test(t)) return true
  if (/TOTAL\s*FLEX/.test(t)) return true
  if (/\b0\s*[-–\/]\s*12\b/.test(t)) return true
  if (t.includes("SCUOLA NUOTO") || t.includes("SCUOLANUOTO")) return true
  if (/\b(LUNEDI|MARTEDI|MERCOLEDI|GIOVEDI|VENERDI|SABATO|DOMENICA)\b/.test(t)) return true
  if (/\b(LUN|MART?|MERC?|GIOV?|VEN|SAB|DOM)\.?\s*\d/.test(t)) return true
  if (/\d{1,2}[.,:]\d{2}.*\b(LUN|MART?|MERC?|GIOV?|VEN|SAB|DOM)\b/.test(t)) return true
  if (/\bLIV\.?\s*[A-G]\b/.test(t) || /\bLI\.\s*[A-G]\b/.test(t)) return true
  if (/\b\d{1,2}\s*[-–\/]\s*\d{1,2}\s*ANNI\b/.test(t)) return true
  if (/\bSPA\b/.test(t) && !/\bSPARTAN\b/.test(t)) return true
  if (/\bCOUNTRY\s*DANCE\b/.test(t)) return true
  if (/\bDANZA\b/.test(t) && !/\bZUMBA\b/.test(t)) return true
  if (/\bDANCE\b/.test(t) && !/\bPOLE\b/.test(t)) return true
  const water = /\b(ACQUA|AQUA|H2O|H20|NUOTO ADULTI|GESTANTI)\b/.test(t)
  if (!water && /\bLIV\b/.test(t)) return true
  if (!water && /\b(LATINO|MODERN JAZZ)\b/.test(t)) return true
  return false
}

/** Fitness = terra; H2O = acqua / nuoto adulti. */
export function corsoAmbitoOf(g: CorsoGroup): "fitness" | "h2o" {
  const rawBits = g.partecipanti
    .slice(0, 4)
    .flatMap((p) => {
      const raw = (p.raw ?? {}) as Record<string, unknown>
      return [
        raw.PrenotazioniCategorieDescrizione,
        raw.MacroCategoriaDescrizione,
        raw.MacroCategoria,
        raw.CategoriaDescrizione,
        raw.Categoria,
        raw.PrenotazioneDescrizione,
      ]
    })
    .filter((v) => v != null && String(v).trim())
    .map((v) => String(v))
  const cat = normalizeCorsoText(
    g.partecipanti
      .slice(0, 4)
      .map((p) => String((p.raw as Record<string, unknown> | undefined)?.PrenotazioniCategorieDescrizione ?? ""))
      .filter((s) => s.trim())
      .join(" "),
  )
  if (cat === "H2O" || cat === "H20" || /\bH2O\b/.test(cat) || /\bH20\b/.test(cat)) return "h2o"
  const t = normalizeCorsoText([g.servizio, ...rawBits].join(" "))
  if (/\bH2O\b/.test(t) || /\bH20\b/.test(t)) return "h2o"
  if (/ACQUA/.test(t) || /AQUA/.test(t)) return "h2o"
  if (/NUOTO/.test(t) || /\bGESTANTI\b/.test(t) || /\bESORDIENTI\b/.test(t) || /\bAQ\b/.test(t)) return "h2o"
  if (/\bANNI\b/.test(t)) return "h2o"
  if (cat === "FITNESS" || /\bFITNESS\b/.test(cat)) return "fitness"
  return "fitness"
}

function bestOraFromRaw(raw: any, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = raw?.[k]
    if (v == null) continue
    const dt = parseDateAny(v)
    if (!dt) continue
    const hh = String(dt.getHours()).padStart(2, "0")
    const mm = String(dt.getMinutes()).padStart(2, "0")
    const out = `${hh}:${mm}`
    if (out !== "00:00") return out
  }
  return undefined
}

export function groupByCorso(rows: PrenotazioneCorsoRow[]): CorsoGroup[] {
  const map = new Map<string, CorsoGroup>()
  const byBase = new Map<string, CorsoGroup[]>() // servizio+giorno(+id) -> gruppi (per agganciare attese senza orario)
  const byServiceDay = new Map<string, CorsoGroup[]>() // servizio+giorno -> gruppi (per agganciare attese per orario)
  const waitBuckets = new Map<string, CorsoGroup>() // servizio+giorno -> gruppo "attesa" separato
  for (const r of rows) {
    const servizio = getCorsoTitolo(r)
    if (isCorsoTitoloNonAttivo(servizio)) continue
    const giorno = (r.giorno ?? "").trim() || "—"
    const raw = (r.raw ?? {}) as any
    const lessonOnly = !!raw?.__lezioniSenzaIscritti
    if (lessonOnly && isTitoloCorsoTuttoMinuscolo(servizio)) continue
    const idLezione = lessonIdFromRaw(raw)
    const idPrenotazione = prenotazioneIdFromRaw(raw)
    const webVisibile = webVisibileFromRaw(raw)
    const isBloccato = webVisibile != null ? webVisibile === 0 : false

    // Corso ID legacy (solo per raggruppare quando manca IDPrenotazioneLezione).
    const corsoId =
      (idLezione != null ? String(idLezione) : undefined) ??
      firstNonEmptyStr(raw?.IDCorso) ??
      firstNonEmptyStr(raw?.CorsoId) ??
      firstNonEmptyStr(raw?.IDSchedaCorso)
    // Alcune viste tornano oraInizio/oraFine come "00:00" anche se la datetime ha l'orario corretto:
    // proviamo a derivarlo dalle colonne datetime raw.
    const oraInizio =
      ((r.oraInizio ?? "").trim() && (r.oraInizio ?? "").trim() !== "00:00" ? (r.oraInizio ?? "").trim() : undefined) ??
      bestOraFromRaw(raw, [
        "DataInizioPrenotazioneIscrizione",
        "InizioPrenotazioneIscrizione",
        "DataOraInizio",
        "DataInizio",
        "Inizio",
        // Lista attesa: spesso qui c'è l'orario vero
        "PrenotazioniListaAttesaDataInizio",
        // Alcuni gestionali mettono l'ora in una "data fittizia" (es. 1899-12-30 14:30) in DalleOre
        "DalleOre",
      ]) ??
      ((r.oraInizio ?? "").trim() ? (r.oraInizio ?? "").trim() : undefined)
    const oraFine =
      ((r.oraFine ?? "").trim() && (r.oraFine ?? "").trim() !== "00:00" ? (r.oraFine ?? "").trim() : undefined) ??
      bestOraFromRaw(raw, ["DataFinePrenotazioneIscrizione", "DataOraFine", "DataFine", "Fine"]) ??
      ((r.oraFine ?? "").trim() ? (r.oraFine ?? "").trim() : undefined)
    if (lessonOnly && isLezioneVuotaOrarioNonCorso(oraInizio, oraFine)) continue
    const isWait = !!r.inAttesa
    const waitNoTime = isWait && (!oraInizio || oraInizio === "00:00")

    // Se è in attesa ma abbiamo un'ora (es. da DalleOre) e manca l'oraFine,
    // proviamo ad agganciarla al corso del giorno con stessa oraInizio.
    if (isWait && !waitNoTime && oraInizio && (!oraFine || oraFine === "00:00")) {
      const pool = byServiceDay.get(`${servizio}__${giorno}`) ?? []
      if (pool.length > 0) {
        const exact = pool.find((g) => (g.oraInizio ?? "") === oraInizio && !g.key.includes("__WAITLIST"))
        if (exact) {
          exact.partecipanti.push(r)
          continue
        }
        // fallback: più vicino per ora
        const toMin = (t?: string) => {
          if (!t || !/^\d{2}:\d{2}$/.test(t)) return null
          const [h, m] = t.split(":").map((x) => Number(x))
          return h * 60 + m
        }
        const target = toMin(oraInizio)
        if (target != null) {
          const scored = pool
            .filter((g) => !g.key.includes("__WAITLIST"))
            .map((g) => ({ g, m: toMin(g.oraInizio) }))
            .filter((x) => x.m != null) as { g: CorsoGroup; m: number }[]
          if (scored.length > 0) {
            scored.sort((a, b) => Math.abs(a.m - target) - Math.abs(b.m - target) || a.m - b.m)
            scored[0]!.g.partecipanti.push(r)
            continue
          }
        }
      }
    }

    // Se è in attesa e non ha un orario affidabile:
    // - se abbiamo un id corso/appuntamento, agganciamo comunque al corso giusto
    // - altrimenti proviamo ad agganciare per orario (es. due corsi stesso servizio: 08:45 e 14:30)
    // - altrimenti la mettiamo in un bucket separato (evita mescolare 08:45 con 14:30).
    if (waitNoTime) {
      if (corsoId) {
        const baseKey = `${servizio}__${giorno}__${corsoId}`
        const candidates = byBase.get(baseKey) ?? []
        if (candidates.length > 0) {
          const pick = [...candidates].sort((a, b) => (a.oraInizio ?? "").localeCompare(b.oraInizio ?? ""))[0]!
          pick.partecipanti.push(r)
          continue
        }
      }

      // Aggancio per orario: usa la datetime di lista attesa / DalleOre se presente.
      const waitDt =
        parseDateAny(raw?.DalleOre) ??
        parseDateAny(raw?.PrenotazioniListaAttesaDataInizio) ??
        parseDateAny(raw?.DataInizioPrenotazioneIscrizione) ??
        parseDateAny(raw?.InizioPrenotazioneIscrizione) ??
        null
      const waitHHmm =
        waitDt != null
          ? `${String(waitDt.getHours()).padStart(2, "0")}:${String(waitDt.getMinutes()).padStart(2, "0")}`
          : oraInizio
      if (waitHHmm && /^\d{2}:\d{2}$/.test(waitHHmm)) {
        const pool = byServiceDay.get(`${servizio}__${giorno}`) ?? []
        if (pool.length > 0) {
          const toMin = (t?: string) => {
            if (!t || !/^\d{2}:\d{2}$/.test(t)) return null
            const [h, m] = t.split(":").map((x) => Number(x))
            return h * 60 + m
          }
          const target = toMin(waitHHmm)
          if (target != null) {
            const scored = pool
              .map((g) => ({ g, m: toMin(g.oraInizio) }))
              .filter((x) => x.m != null) as { g: CorsoGroup; m: number }[]
            if (scored.length > 0) {
              scored.sort((a, b) => Math.abs(a.m - target) - Math.abs(b.m - target) || a.m - b.m)
              scored[0]!.g.partecipanti.push(r)
              continue
            }
          }
        }
      }

      const wbKey = `${servizio}__${giorno}__WAITLIST`
      const wb = waitBuckets.get(wbKey) ?? { key: wbKey, servizio, giorno, oraInizio: undefined, oraFine: undefined, partecipanti: [] }
      wb.partecipanti.push(r)
      waitBuckets.set(wbKey, wb)
      continue
    }

    const key = `${servizio}__${giorno}__${corsoId ?? ""}__${oraInizio ?? ""}__${oraFine ?? ""}`
    const g = map.get(key)
    if (!g) {
      const created = {
        key,
        servizio,
        giorno,
        oraInizio,
        oraFine,
        idLezione: idLezione ?? undefined,
        idPrenotazione: idPrenotazione ?? undefined,
        webVisibile: webVisibile ?? undefined,
        isBloccato: isBloccato || undefined,
        partecipanti: lessonOnly ? [] : [r],
      }
      map.set(key, created)
      const baseKey = `${servizio}__${giorno}__${corsoId ?? ""}`
      byBase.set(baseKey, [...(byBase.get(baseKey) ?? []), created])
      const sd = `${servizio}__${giorno}`
      byServiceDay.set(sd, [...(byServiceDay.get(sd) ?? []), created])
    } else {
      if (!lessonOnly) g.partecipanti.push(r)
      if (g.idLezione == null && idLezione != null) g.idLezione = idLezione
      if (g.idPrenotazione == null && idPrenotazione != null) g.idPrenotazione = idPrenotazione
      if (g.webVisibile == null && webVisibile != null) g.webVisibile = webVisibile
      if (isBloccato) g.isBloccato = true
    }
  }
  const list = [...Array.from(map.values()), ...Array.from(waitBuckets.values())]
  list.sort((a, b) => {
    const aw = a.key.includes("__WAITLIST") ? 1 : 0
    const bw = b.key.includes("__WAITLIST") ? 1 : 0
    if (aw !== bw) return aw - bw // WAITLIST in fondo
    // Ordine richiesto: data + orario (non alfabetico per corso)
    const d = a.giorno.localeCompare(b.giorno)
    if (d) return d
    const o = (a.oraInizio ?? "").localeCompare(b.oraInizio ?? "")
    if (o) return o
    const f = (a.oraFine ?? "").localeCompare(b.oraFine ?? "")
    if (f) return f
    return a.servizio.localeCompare(b.servizio)
  })
  for (const g of list) {
    g.partecipanti.sort((x, y) => {
      const wx = x.inAttesa ? 1 : 0
      const wy = y.inAttesa ? 1 : 0
      if (wx !== wy) return wx - wy

      if (x.inAttesa && y.inAttesa) {
        const ox = ordineListaAttesaFromRow(x)
        const oy = ordineListaAttesaFromRow(y)
        if (ox != null && oy != null && ox !== oy) return ox - oy
        const dx = prenotatoIlSortMs(x)
        const dy = prenotatoIlSortMs(y)
        if (dx !== dy) return dx - dy
        const sx = x.waitlistSeq ?? null
        const sy = y.waitlistSeq ?? null
        if (sx != null && sy != null && sx !== sy) return sx - sy
        return 0
      }

      const px = progressivoPrenotatoFromRow(x)
      const py = progressivoPrenotatoFromRow(y)
      if (px != null && py != null && px !== py) return px - py
      const dx = prenotatoIlSortMs(x)
      const dy = prenotatoIlSortMs(y)
      if (dx !== dy) return dx - dy
      const cx = (x.cognome ?? "").localeCompare(y.cognome ?? "", "it")
      if (cx) return cx
      return (x.nome ?? "").localeCompare(y.nome ?? "", "it")
    })
  }
  return list
}

function prenotatoIlSortMs(p: PrenotazioneCorsoRow): number {
  const s = (p.prenotatoIl ?? "").trim()
  if (!s) return Number.POSITIVE_INFINITY
  const t = new Date(s).getTime()
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY
}

function ordineListaAttesaFromRow(p: PrenotazioneCorsoRow): number | null {
  const raw = (p.raw ?? {}) as Record<string, unknown>
  const candidates = [
    p.ordineListaAttesa,
    p.waitlistSeq,
    raw.Nr,
    raw.nr,
    raw.PrenotazioniListaAttesaNr,
    raw.PrenotazioniListaAttesaProgressivo,
    raw.ProgressivoListaAttesa,
    raw.NrListaAttesa,
    raw.NumeroListaAttesa,
    raw.PosizioneListaAttesa,
    raw.Posizione,
    raw.Progressivo,
    raw.progressivo,
  ]
  for (const c of candidates) {
    if (c == null || c === "") continue
    const n = Number(c)
    if (Number.isFinite(n) && n > 0) return n
  }
  return null
}

function progressivoPrenotatoFromRow(p: PrenotazioneCorsoRow): number | null {
  const raw = (p.raw ?? {}) as Record<string, unknown>
  const n = Number(raw.Progressivo ?? raw.progressivo)
  return Number.isFinite(n) ? n : null
}

function participantListIndexLabel(p: PrenotazioneCorsoRow, idx: number, attesaRank: number): string {
  if (p.inAttesa) {
    const ord = ordineListaAttesaFromRow(p)
    return String(ord ?? attesaRank)
  }
  const prog = progressivoPrenotatoFromRow(p)
  return String(prog ?? idx + 1)
}

function formatPrenotatoIlIt(raw: string): string {
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return raw
  return d.toLocaleString("it-IT", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

/** Lista attesa: posizione in coda (come gestionale). La data operazione può essere di mesi fa. */
function formatPrenotatoIlCell(p: PrenotazioneCorsoRow): { label: string; title?: string } {
  if (isWalkInRow(p)) {
    return { label: "Manuale", title: "Cliente inserito in sala, senza prenotazione" }
  }
  if (p.inAttesa) {
    const ord = ordineListaAttesaFromRow(p)
    const label = ord != null ? `Pos. ${ord} in coda` : "In attesa"
    const raw = (p.prenotatoIl ?? "").trim()
    const title = raw ? `Prima iscrizione in coda registrata: ${formatPrenotatoIlIt(raw)}` : undefined
    return { label, title }
  }
  const raw = (p.prenotatoIl ?? "").trim()
  return { label: raw ? formatPrenotatoIlIt(raw) : "—" }
}

function uniqueValidEmails(part: PrenotazioneCorsoRow[]): string[] {
  const s = new Set<string>()
  const out: string[] = []
  for (const p of part) {
    const e = (p.email ?? "").trim()
    if (!e || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) continue
    const k = e.toLowerCase()
    if (s.has(k)) continue
    s.add(k)
    out.push(e)
  }
  return out
}

export function participantStableKey(p: PrenotazioneCorsoRow, idx: number): string {
  const raw = (p.raw ?? {}) as any
  // Priorità: ID già normalizzato dalla API (evita mismatch/collisioni su viste diverse).
  const idFromRow = firstNonEmptyStr((p as any)?.idUtente)
  const id =
    idFromRow ??
    firstNonEmptyStr(raw?.IDCliente) ??
    firstNonEmptyStr(raw?.ClienteId) ??
    firstNonEmptyStr(raw?.IdCliente) ??
    firstNonEmptyStr(raw?.IDUtente) ??
    firstNonEmptyStr(raw?.UtenteId) ??
    firstNonEmptyStr(raw?.IdUtente) ??
    firstNonEmptyStr(raw?.IDAnagrafica) ??
    firstNonEmptyStr(raw?.AnagraficaId) ??
    firstNonEmptyStr(raw?.IDSocio) ??
    firstNonEmptyStr(raw?.SocioId)
  if (id) return `id:${id}`
  const nome = `${p.cognome ?? ""}|${p.nome ?? ""}`.trim()
  const em = (p.email ?? "").trim().toLowerCase()
  const sms = (p.sms ?? "").trim().replace(/\s+/g, "")
  // Nota: non includiamo più idx per rendere la chiave stabile tra viste/ordinamenti (serve anche per analisi mese).
  // Possibili collisioni sono rare (nome+email/sms).
  void idx
  return `fallback:${nome}|${em}|${sms}`
}

export function isWalkInRow(p: PrenotazioneCorsoRow): boolean {
  return !!(p.raw as { __walkIn?: unknown } | undefined)?.__walkIn
}

export function walkInIdOf(p: PrenotazioneCorsoRow): string | null {
  const id = String((p.raw as { __walkInId?: unknown } | undefined)?.__walkInId ?? "").trim()
  return id || null
}

function walkInToPrenRow(w: CorsiWalkIn, g: CorsoGroup): PrenotazioneCorsoRow {
  return {
    idUtente: w.idUtente,
    giorno: g.giorno,
    servizio: g.servizio,
    oraInizio: g.oraInizio,
    oraFine: g.oraFine,
    cognome: w.cognome,
    nome: w.nome,
    email: w.email,
    sms: w.sms,
    prenotatoIl: w.addedAt,
    note: "Ingresso senza prenotazione",
    raw: {
      __walkIn: true,
      __walkInId: w.id,
      IDUtente: w.idUtente,
    },
  }
}

export function mergeWalkInsIntoGruppi(gruppi: CorsoGroup[], walkIns: CorsiWalkIn[] | undefined): CorsoGroup[] {
  if (!walkIns?.length) return gruppi
  const byKey = new Map(gruppi.map((g) => [g.key, { ...g, partecipanti: [...g.partecipanti] }]))
  for (const w of walkIns) {
    const g = byKey.get(w.groupKey)
    if (!g) continue
    const dup = g.partecipanti.some((p) => {
      if (walkInIdOf(p) === w.id) return true
      if (w.idUtente && participantStableKey(p, 0) === `id:${w.idUtente}`) return true
      return false
    })
    if (dup) continue
    g.partecipanti.push(walkInToPrenRow(w, g))
  }
  return Array.from(byKey.values())
}

function groupKeyForRow(p: PrenotazioneCorsoRow): string {
  const servizio = getCorsoTitolo(p)
  const giorno = (p.giorno ?? "").trim() || "—"
  const oraInizio = (p.oraInizio ?? "").trim() || ""
  const oraFine = (p.oraFine ?? "").trim() || ""
  return `${servizio}__${giorno}__${oraInizio}__${oraFine}`
}

function legacyParticipantKey(p: PrenotazioneCorsoRow, idx: number): string {
  // Chiave usata nelle versioni precedenti (includeva idx sempre).
  const nome = `${p.cognome ?? ""}|${p.nome ?? ""}`.trim()
  const em = (p.email ?? "").trim().toLowerCase()
  const sms = (p.sms ?? "").trim().replace(/\s+/g, "")
  return `fallback:${nome}|${em}|${sms}|${idx}`
}

function readAppelloForDay(giornoIso: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(`fitcenter-corsi-appello:${giornoIso}`)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object") return {}
    // Normalizza: accetta booleani + fallback legacy (stringhe/1/0).
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") {
        out[k] = v
        continue
      }
      const s = String(v).trim().toLowerCase()
      if (s === "true" || s === "1" || s === "yes") out[k] = true
      else if (s === "false" || s === "0" || s === "no") out[k] = false
    }
    return out
  } catch {
    return {}
  }
}

function parseDateAny(val: unknown): Date | null {
  if (val == null) return null
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val
  const s = String(val).trim()
  if (!s) return null
  // Supporta formato IT dd/MM/yyyy HH:mm(:ss) o HH.mm(.ss)
  const sNorm = s.replace(/(\d{1,2})\.(\d{2})(?:\.(\d{2}))?$/, (_m, h, mi, ss) => `${h}:${mi}${ss ? `:${ss}` : ""}`)
  // Supporta formato SQL: YYYY-MM-DD HH:mm:ss(.ms) oppure YYYY-MM-DD HH.mm.ss(.ms)
  const sql = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2})[:\.](\d{2})(?:[:\.](\d{2}))?(?:\.(\d{1,3}))?$/.exec(sNorm)
  if (sql) {
    const yyyy = Number(sql[1])
    const mm = Number(sql[2])
    const dd = Number(sql[3])
    const hh = Number(sql[4] ?? 0)
    const mi = Number(sql[5] ?? 0)
    const ss = Number(sql[6] ?? 0)
    const ms = Number((sql[7] ?? "0").padEnd(3, "0"))
    const d = new Date(yyyy, mm - 1, dd, hh, mi, ss, ms)
    return Number.isNaN(d.getTime()) ? null : d
  }

  // Gestionali/driver a volte serializzano orari locali aggiungendo "Z" (UTC) erroneamente.
  // Se vediamo ISO con Z, reinterpretalo come locale (non UTC) per allineare con gli orari lezione.
  const isoZ = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?(?:Z|[+-]\d{2}:?\d{2})$/.exec(sNorm)
  if (isoZ) {
    const yyyy = Number(isoZ[1])
    const mm = Number(isoZ[2])
    const dd = Number(isoZ[3])
    const hh = Number(isoZ[4] ?? 0)
    const mi = Number(isoZ[5] ?? 0)
    const ss = Number(isoZ[6] ?? 0)
    const frac = String(isoZ[7] ?? "0")
    const ms = Number(frac.slice(0, 3).padEnd(3, "0"))
    const d = new Date(yyyy, mm - 1, dd, hh, mi, ss, ms)
    return Number.isNaN(d.getTime()) ? null : d
  }

  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2})[:\.](\d{2})(?:[:\.](\d{2}))?)?$/.exec(sNorm)
  if (m) {
    const dd = Number(m[1])
    const mm = Number(m[2])
    const yyyy = Number(m[3])
    const hh = m[4] != null ? Number(m[4]) : 0
    const mi = m[5] != null ? Number(m[5]) : 0
    const ss = m[6] != null ? Number(m[6]) : 0
    const d = new Date(yyyy, mm - 1, dd, hh, mi, ss)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(sNorm)
  return Number.isNaN(d.getTime()) ? null : d
}

function isoDayUtc(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function localYmd(d: Date): string {
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${mo}-${day}`
}

function makeLocalDateFromYmd(ymd: string, hh: number, mm: number): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return null
  const dt = new Date(y, mo - 1, d, hh, mm, 0, 0)
  return Number.isNaN(dt.getTime()) ? null : dt
}

function normTimeHHmm(raw: string): { hh: number; mm: number } | null {
  const s = String(raw ?? "").trim()
  if (!s) return null
  // Supporta: "10:39", "10:39:00", "10.39"
  const m = /^(\d{1,2})[:\.](\d{2})(?::\d{2})?$/.exec(s)
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return { hh, mm }
}

function getLessonWindow(p: PrenotazioneCorsoRow, fallbackDayIso?: string): { start: Date | null; end: Date | null } {
  const raw = (p.raw ?? {}) as any
  let start =
    parseDateAny(raw?.DataInizioPrenotazioneIscrizione) ??
    parseDateAny(raw?.InizioPrenotazioneIscrizione) ??
    parseDateAny(raw?.DataInizio) ??
    null
  let end =
    parseDateAny(raw?.DataFinePrenotazioneIscrizione) ??
    parseDateAny(raw?.DataFine) ??
    null

  const oi = (p.oraInizio ?? "").trim()
  const of = (p.oraFine ?? "").trim()
  const dayIso = String((p.giorno ?? "").trim() || fallbackDayIso || "").trim()

  // PRIORITÀ: se abbiamo (giorno ISO + oraInizio/oraFine) affidabili, usali sempre.
  // Nel gestionale alcune viste mettono InizioPrenotazioneIscrizione a 00:00:00 e "sporcono" lo start.
  const oiT = normTimeHHmm(oi)
  const ofT = normTimeHHmm(of)
  if (/^\d{4}-\d{2}-\d{2}$/.test(dayIso) && oiT && `${String(oiT.hh).padStart(2, "0")}:${String(oiT.mm).padStart(2, "0")}` !== "00:00") {
    const d = makeLocalDateFromYmd(dayIso, oiT.hh, oiT.mm)
    if (d) start = d
  }
  if (start && ofT && `${String(ofT.hh).padStart(2, "0")}:${String(ofT.mm).padStart(2, "0")}` !== "00:00") {
    const d = new Date(start)
    d.setHours(ofT.hh, ofT.mm, 0, 0)
    if (!Number.isNaN(d.getTime())) end = d
  }

  // Alcune viste espongono Inizio/Fine con data corretta ma ORA = 00:00:00.
  // In questo caso, se abbiamo oraInizio/oraFine, correggiamo l'orario.
  if (start && start.getHours() === 0 && start.getMinutes() === 0 && oiT) {
    const d = new Date(start)
    d.setHours(oiT.hh, oiT.mm, 0, 0)
    if (!Number.isNaN(d.getTime())) start = d
  }
  if (end && end.getHours() === 0 && end.getMinutes() === 0 && ofT) {
    const d = new Date(end)
    d.setHours(ofT.hh, ofT.mm, 0, 0)
    if (!Number.isNaN(d.getTime())) end = d
  }

  // Fallback: alcune viste non espongono le colonne DataInizio/FinePrenotazioneIscrizione.
  // In quel caso ricostruiamo dalla coppia (giorno + oraInizio/oraFine) della prenotazione.
  if (!start) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(dayIso) && oiT) {
      const d = makeLocalDateFromYmd(dayIso, oiT.hh, oiT.mm)
      if (d) start = d
    }
  }
  if (!end && start) {
    if (ofT) {
      const d = new Date(start)
      d.setHours(ofT.hh, ofT.mm, 0, 0)
      if (!Number.isNaN(d.getTime())) end = d
    }
  }
  return { start, end }
}

/** Per presenza/accessi in elenco partecipanti: orari lezione = quelli del corso aperto (`g`), non eventuali orari errati sulla singola riga prenotazione (es. stesso slot ripetuto su più corsi). */
export function participantForLessonAccess(g: CorsoGroup, p: PrenotazioneCorsoRow, giornoIso: string): PrenotazioneCorsoRow {
  const oraInizio = String(g.oraInizio ?? "").trim() || String(p.oraInizio ?? "").trim()
  const oraFine = String(g.oraFine ?? "").trim() || String(p.oraFine ?? "").trim()
  return { ...p, giorno: giornoIso, oraInizio, oraFine }
}

type AccessEvent = { t: Date; kind: "in" | "out" }
type AccessIndex = Map<string, AccessEvent[]> // idKey -> access events (sorted by time)

function accessKeyNameFromAny(input: { cognome?: unknown; nome?: unknown; raw?: any }): string | null {
  const cognome = String(input.cognome ?? input.raw?.Cognome ?? input.raw?.cognome ?? "").trim().toLowerCase()
  const nome = String(input.nome ?? input.raw?.Nome ?? input.raw?.nome ?? "").trim().toLowerCase()
  const full = `${cognome}|${nome}`.replace(/\s+/g, " ").trim()
  if (!full || full === "|") return null
  return `name:${full}`
}

function accessKindFromRaw(raw: any): AccessEvent["kind"] {
  const parts: unknown[] = [
    raw?.TerminaleDescrizione,
    raw?.TerminaleDesc,
    raw?.terminaleDescrizione,
    raw?.DescrizioneTerminale,
    raw?.Terminale,
    raw?.terminale,
    raw?.TerminaleNome,
    raw?.NomeTerminale,
    raw?.TerminaleTesto,
    raw?.TerminaleTxt,
    raw?.VarcoNome,
    raw?.Varco,
    raw?.varco,
    raw?.VarcoDescrizione,
    raw?.AccessoDescrizione,
    raw?.DescrizioneAccesso,
    raw?.Evento,
    raw?.event,
    raw?.Verso,
    raw?.Direzione,
    raw?.Tipo,
    raw?.TipoEvento,
    raw?.Descrizione,
    raw?.descrizione,
    raw?.Note,
    raw?.note,
  ]
  // Fallback: alcune viste mettono "Uscita/Ingresso" in un campo non previsto.
  // Usiamo anche i valori di tutte le chiavi per aumentare la probabilità di match.
  try {
    if (raw && typeof raw === "object") {
      for (const v of Object.values(raw)) parts.push(v)
    }
  } catch {}
  const blob = parts
    .map((x) => String(x ?? ""))
    .join(" ")
    .slice(0, 4000)
    .toLowerCase()

  // Regole:
  // - se troviamo "uscita"/"exit" => out
  // - "entrata subordinata" (e simili) nel gestionale è spesso l'uscita varco palestra: trattala come OUT
  //   prima della generica parola "entrata", altrimenti viene classificato erroneamente come ingresso.
  if (/\buscit[aeio]?\b|\bexit\b|\bout\b/.test(blob)) return "out"
  if (/\bentrata\s+subordinat/i.test(blob)) return "out"
  if (/\bingress[oa]\b|\bentrata\b|\bin\b/.test(blob)) return "in"
  return "in"
}

function parseAccessDateAny(val: unknown): Date | null {
  if (val == null) return null
  // Per gli accessi vogliamo interpretare gli ISO con Z/offset come ORARI LOCALI (il gestionale li serializza così).
  const s = String(val).trim()
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?(?:Z|[+-]\d{2}:?\d{2})$/.exec(s)
  if (m) {
    const yyyy = Number(m[1])
    const mm = Number(m[2])
    const dd = Number(m[3])
    const hh = Number(m[4] ?? 0)
    const mi = Number(m[5] ?? 0)
    const ss = Number(m[6] ?? 0)
    const frac = String(m[7] ?? "0")
    const ms = Number(frac.slice(0, 3).padEnd(3, "0"))
    const d = new Date(yyyy, mm - 1, dd, hh, mi, ss, ms)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return parseDateAny(val)
}

export function buildAccessIndexForDay(rows: AccessoUtenteRow[], giornoIso: string): AccessIndex {
  const m = new Map<string, AccessEvent[]>()
  const push = (k: string, ev: AccessEvent) => {
    const list = m.get(k) ?? []
    list.push(ev)
    m.set(k, list)
  }
  for (const r of rows) {
    const raw = (r.raw ?? {}) as any
    const id = String(r.idUtente ?? raw?.IDUtente ?? raw?.IdUtente ?? raw?.UtenteId ?? "").trim()
    const k = `id:${id}`
    const kName = accessKeyNameFromAny({ cognome: r.cognome, nome: r.nome, raw })

    const dtIn = parseAccessDateAny(raw?.AccessiDataOra ?? r.dataEntrata ?? raw?.AccessiData ?? raw?.AccessiOra)
    if (dtIn && localYmd(dtIn) === giornoIso) {
      // Alcune viste esportano "uscita" come riga separata con timestamp in AccessiDataOra (non in dataUscita).
      const kind = accessKindFromRaw(raw)
      const ev: AccessEvent = { t: dtIn, kind }
      if (id) push(k, ev)
      if (kName) push(kName, ev)
    }

    const dtOut = parseAccessDateAny(r.dataUscita ?? raw?.Uscita ?? raw?.DataUscita ?? raw?.DataOraUscita ?? raw?.UscitaOra)
    if (dtOut && localYmd(dtOut) === giornoIso) {
      const ev: AccessEvent = { t: dtOut, kind: "out" }
      if (id) push(k, ev)
      if (kName) push(kName, ev)
    }
  }
  for (const [k, list] of m.entries()) {
    list.sort((a, b) => a.t.getTime() - b.t.getTime())
    m.set(k, list)
  }
  return m
}

export function isPresentByAccess(accessIdx: AccessIndex, p: PrenotazioneCorsoRow, giornoIso: string): { present: boolean; entry: Date | null; exit: Date | null } {
  const stable = participantStableKey(p, 0)
  const raw = (p.raw ?? {}) as any
  const nameKey = accessKeyNameFromAny({ cognome: p.cognome, nome: p.nome, raw })

  // Non usare email/telefono: in famiglia sono spesso del genitore (ingresso padre ≠ presenza figlio).
  let evs: AccessEvent[] = []
  if (stable.startsWith("id:")) {
    const byId = accessIdx.get(stable)
    if (byId?.length) evs = byId
  }
  if (evs.length === 0 && nameKey) {
    evs = accessIdx.get(nameKey) ?? []
  }
  if (evs.length === 0) return { present: false, entry: null, exit: null }

  const ins = evs.filter((e) => e.kind === "in").map((e) => e.t)
  const outs = evs.filter((e) => e.kind === "out").map((e) => e.t)
  if (ins.length === 0) return { present: false, entry: null, exit: null }

  const firstIn = ins[0] ?? null
  const lastOut = outs.length > 0 ? outs[outs.length - 1] : null

  const w = getLessonWindow(p, giornoIso)
  // Se non abbiamo orario lezione, applichiamo regola semplice: entrata nel giorno => presente.
  if (!w.start) return { present: true, entry: firstIn, exit: lastOut }
  // Day guard
  if (localYmd(w.start) !== giornoIso) return { present: false, entry: null, exit: null }

  // Regola presenza (robusta a ingressi molto prima del corso e a ingressi multipli):
  // - consideriamo l'ultimo evento entro la fine lezione (+ tolleranza)
  // - se l'ultimo evento è "in" => presente, se è "out" => assente
  const startMs = w.start.getTime()
  const endMs = (w.end ?? w.start).getTime()
  // Finestra stretta: da un po' prima dell'inizio lezione fino a fine (esclude passaggi mattutini non correlati).
  const PRE_LEZIONE_MS = 45 * 60 * 1000
  const windowStartMs = startMs - PRE_LEZIONE_MS
  const MIN_MS_AFTER_IN_FOR_OUT_TO_CANCEL = 20 * 60 * 1000
  /** Oltre questa distanza ingresso→inizio lezione non consideriamo più lo stesso ingresso (evita pallino verso sera per accessi mattutini). */
  const MAX_EARLY_IN_BEFORE_LESSON_MS = 5 * 60 * 60 * 1000

  const insTimes = evs.filter((e) => e.kind === "in").map((e) => e.t.getTime()).sort((a, b) => a - b)
  if (insTimes.length === 0) return { present: false, entry: null, exit: null }

  const outsTimes = evs.filter((e) => e.kind === "out").map((e) => e.t.getTime())

  const insInStrict = insTimes.filter((t) => t >= windowStartMs && t <= endMs)
  let lastInMs: number
  if (insInStrict.length > 0) {
    lastInMs = insInStrict[insInStrict.length - 1]!
  } else {
    // Piscina / più corsi nello stesso giorno: un solo ingresso (es. 12:54) prima della finestra del 2° corso
    // ma senza uscita intermedia → ancora dentro. Richiede ingresso non troppo lontano dall'inizio lezione.
    const beforeEnd = insTimes.filter((t) => t <= endMs)
    if (beforeEnd.length === 0) return { present: false, entry: null, exit: null }
    lastInMs = beforeEnd[beforeEnd.length - 1]!
    if (lastInMs < windowStartMs) {
      if (startMs - lastInMs > MAX_EARLY_IN_BEFORE_LESSON_MS) {
        return { present: false, entry: null, exit: null }
      }
      const exitedBeforeLesson = outsTimes.some((o) => o >= lastInMs + MIN_MS_AFTER_IN_FOR_OUT_TO_CANCEL && o < startMs)
      if (exitedBeforeLesson) return { present: false, entry: null, exit: null }
    }
  }

  const lastIn = new Date(lastInMs)

  const leftBeforeLesson = outsTimes.some(
    (o) => o >= lastInMs + MIN_MS_AFTER_IN_FOR_OUT_TO_CANCEL && o < startMs
  )
  if (leftBeforeLesson) return { present: false, entry: null, exit: null }

  // Uscita durante la lezione (uscita anticipata): restano presenti — sono entrati e sono usciti prima.
  return { present: true, entry: lastIn, exit: null }
}

/** Se l’ultimo passaggio è prima dell’orario di fine lezione, può essere un’uscita anticipata (euristica). */
function possibileUscitaAnticipata(g: CorsoGroup, p: PrenotazioneCorsoRow, accessIdx: AccessIndex): boolean {
  // Mostra solo quando vediamo una vera "uscita" prima della fine lezione.
  const stable = participantStableKey(p, 0)
  if (!stable.startsWith("id:")) return false
  const evs = accessIdx.get(stable) ?? []
  if (evs.length === 0) return false

  const dayIso = String(g.giorno ?? "").trim()
  const w = getLessonWindow(participantForLessonAccess(g, p, dayIso), dayIso)
  if (!w.start || !w.end) return false
  const startMs = w.start.getTime()
  const endMs = w.end.getTime()

  // Cerca una uscita (out) dopo l'inizio e prima della fine.
  return evs.some((e) => e.kind === "out" && e.t.getTime() >= startMs && e.t.getTime() < endMs)
}

function hasWhatsAppableContacts(g: CorsoGroup): boolean {
  for (const p of g.partecipanti) {
    const raw = (p.sms ?? "").trim()
    if (raw && whatsAppMeUrl(raw, ".")) return true
  }
  return false
}

/** Link WhatsApp per ogni cellulare distinto, usando il testo scelto nel modale. */
function waLinksForGroup(g: CorsoGroup, message: string): { label: string; href: string }[] {
  const seen = new Set<string>()
  const list: { label: string; href: string }[] = []
  for (const p of g.partecipanti) {
    const raw = (p.sms ?? "").trim()
    if (!raw) continue
    const href = whatsAppMeUrl(raw, message)
    if (!href) continue
    const nome = `${p.cognome ?? ""} ${p.nome ?? ""}`.trim() || raw
    const key = href.split("?")[0] ?? href
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ label: nome, href })
  }
  return list
}

function defaultMessageBody(g: CorsoGroup): string {
  return `Gentile socio,\n\nTi ricordiamo la lezione «${g.servizio}» in data ${fmtDateIt(g.giorno)}${g.oraInizio ? ` alle ${fmtTimeDot(g.oraInizio)}` : ""}${g.oraFine ? `–${fmtTimeDot(g.oraFine)}` : ""}.\n\nSportivi saluti.`
}

/** Abbreviazione giorno (dom…sab) da data ISO locale. */
function dowFromIsoLocal(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  return new Date(y, mo - 1, d).getDay()
}

function weekdayAbbrIt(iso: string): string {
  const names = ["dom", "lun", "mar", "mer", "gio", "ven", "sab"]
  const dow = dowFromIsoLocal(iso)
  return dow == null ? "" : names[dow] ?? ""
}

function hhmmNormalized(v: string | undefined): string | null {
  const t = String(v ?? "").trim()
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(t)
  if (!m) return null
  const h = Math.min(23, Math.max(0, Number(m[1])))
  return `${String(h).padStart(2, "0")}:${m[2]}`
}

function compactAlnum(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Z0-9]/g, "")
}

function titleMatchesCalendarioCorso(servizio: string, eventTitle: string): boolean {
  const a = compactAlnum(servizio)
  const b = compactAlnum(eventTitle)
  if (!a || !b) return false
  if (a === b) return true
  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  return shorter.length >= 8 && longer.includes(shorter)
}

/** Note salvate nel calendario reparto «Corsi» (slot planning), mostrate in lettura sulla pagina Corsi. */
function planningNotesFromCalendarioCorsi(
  g: CorsoGroup,
  events: CalendarioMergedEventDto[] | undefined,
): string {
  if (!events?.length) return ""
  const dow = dowFromIsoLocal(g.giorno)
  const hm = hhmmNormalized(g.oraInizio)
  if (dow == null || hm == null) return ""
  const seen = new Set<string>()
  const parts: string[] = []
  for (const e of events) {
    const note = String(e.note ?? "").trim()
    if (!note) continue
    if (e.dow !== dow) continue
    if (hhmmNormalized(e.start) !== hm) continue
    if (!titleMatchesCalendarioCorso(g.servizio, e.title)) continue
    const k = note.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    parts.push(note)
  }
  return parts.join("\n\n")
}

function planningInstructorFromCalendarioCorsi(
  g: CorsoGroup,
  events: CalendarioMergedEventDto[] | undefined,
): string {
  if (!events?.length) return ""
  const dow = dowFromIsoLocal(g.giorno)
  const hm = hhmmNormalized(g.oraInizio)
  if (dow == null || hm == null) return ""
  for (const e of events) {
    if (e.dow !== dow) continue
    if (hhmmNormalized(e.start) !== hm) continue
    if (!titleMatchesCalendarioCorso(g.servizio, e.title)) continue
    const name = String(e.staffDisplay ?? e.staff ?? "").trim()
    if (!name || /^(trainer|training|trainers|—|-)$/i.test(name)) continue
    if (name) return name
  }
  return ""
}

export function Corsi() {
  const queryClient = useQueryClient()
  const { role } = useAuth()
  const [giorno, setGiorno] = useState(() => isoToday())
  const [search, setSearch] = useState("")
  const [ambito, setAmbito] = useState<CorsoAmbito>(() => {
    try {
      const v = localStorage.getItem("fitcenter-corsi-ambito")
      if (v === "fitness" || v === "h2o" || v === "tutti") return v
    } catch {}
    return "tutti"
  })
  const [messaggiGroup, setMessaggiGroup] = useState<CorsoGroup | null>(null)
  const [messaggiChannel, setMessaggiChannel] = useState<"email" | "whatsapp">("email")
  const [messaggiSubject, setMessaggiSubject] = useState("")
  const [messaggiBody, setMessaggiBody] = useState("")
  /** Note migrate da browser (prima del salvataggio server condiviso). */
  const [legacyCourseNotes] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem("fitcenter-corsi-course-notes")
      if (!raw) return {}
      const parsed = JSON.parse(raw) as Record<string, string>
      return parsed && typeof parsed === "object" ? parsed : {}
    } catch {
      return {}
    }
  })
  const persistedNoteTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const persistedInstructorTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const [waCursor, setWaCursor] = useState(0)

  const enabled = role === "admin" || role === "corsi" || role === "istruttore"
  const canSendMessages = role === "admin" || role === "corsi"
  const canEditCourseInstructor = canSendMessages
  const canManageNoShow = canSendMessages
  const [debugCorsi, setDebugCorsi] = useState(false)

  useEffect(() => {
    try {
      setDebugCorsi(localStorage.getItem("fitcenter-debug-corsi") === "1")
    } catch {
      setDebugCorsi(false)
    }
  }, [])

  useEffect(() => {
    return () => {
      for (const t of Object.values(persistedNoteTimers.current)) clearTimeout(t)
      for (const t of Object.values(persistedInstructorTimers.current)) clearTimeout(t)
    }
  }, [])

  const { data, isLoading, error } = useQuery({
    queryKey: ["prenotazioni-corsi", giorno],
    queryFn: () => prenotazioniApi.listPrenotazioni(giorno),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })

  const blocchiCorsiQ = useQuery({
    queryKey: ["prenotazioni-blocchi-corsi", giorno],
    queryFn: () => prenotazioniApi.listBlocchiCorsi(giorno),
    enabled: role === "admin" || role === "corsi",
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  })

  const blocksQ = useQuery({
    queryKey: ["corsi-no-show-blocks"],
    queryFn: () => prenotazioniApi.listNoShowBlocks(),
    enabled: canManageNoShow,
    staleTime: 20_000,
  })

  const accessiDayQ = useQuery({
    queryKey: ["accessi-utenti", giorno],
    queryFn: () => prenotazioniApi.listAccessiRange({ from: giorno, to: giorno }),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })

  const calendarioCorsiQ = useQuery({
    queryKey: ["calendario-comparto", "corsi"],
    queryFn: () => calendarioApi.getComparto("corsi"),
    enabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  })

  const corsiGestioneQ = useQuery({
    queryKey: ["corsi-gestione", giorno],
    queryFn: () => corsiGestioneApi.getByDay(giorno),
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  })

  const patchCorsiGestioneM = useMutation({
    mutationFn: corsiGestioneApi.patch,
    onSuccess: (_d, vars) => {
      void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === "corsi-gestione-range" })
      if (vars.appello || vars.courseNote || vars.courseInstructor || vars.walkIn) {
        void queryClient.invalidateQueries({ queryKey: ["corsi-gestione", giorno] })
      }
    },
  })

  const courseNotesMerged = useMemo(
    () => ({ ...legacyCourseNotes, ...(corsiGestioneQ.data?.courseNotes ?? {}) }),
    [legacyCourseNotes, corsiGestioneQ.data?.courseNotes],
  )

  const courseInstructorsMerged = useMemo(
    () => ({ ...(corsiGestioneQ.data?.courseInstructors ?? {}) }),
    [corsiGestioneQ.data?.courseInstructors],
  )

  const mergedAppello = useMemo(
    () => ({ ...readAppelloForDay(giorno), ...(corsiGestioneQ.data?.appello ?? {}) }),
    [giorno, corsiGestioneQ.data?.appello],
  )

  function noteKeyForCourse(g: CorsoGroup): string {
    return `v1:${g.key}`
  }

  function updateCourseNote(g: CorsoGroup, text: string) {
    const k = noteKeyForCourse(g)
    queryClient.setQueryData(["corsi-gestione", giorno], (prev: CorsiGestioneDayDto | undefined) => ({
      courseNotes: { ...(prev?.courseNotes ?? {}), [k]: text },
      courseInstructors: { ...(prev?.courseInstructors ?? {}) },
      appello: { ...readAppelloForDay(giorno), ...(prev?.appello ?? {}) },
      walkIns: [...(prev?.walkIns ?? [])],
    }))
    const prevT = persistedNoteTimers.current[k]
    if (prevT) clearTimeout(prevT)
    persistedNoteTimers.current[k] = setTimeout(() => {
      delete persistedNoteTimers.current[k]
      patchCorsiGestioneM.mutate(
        { courseNote: { key: k, text } },
        { onError: () => void queryClient.invalidateQueries({ queryKey: ["corsi-gestione", giorno] }) },
      )
    }, 700)
  }

  function updateCourseInstructor(g: CorsoGroup, name: string) {
    const k = noteKeyForCourse(g)
    queryClient.setQueryData(["corsi-gestione", giorno], (prev: CorsiGestioneDayDto | undefined) => ({
      courseNotes: { ...(prev?.courseNotes ?? {}) },
      courseInstructors: { ...(prev?.courseInstructors ?? {}), [k]: name },
      appello: { ...readAppelloForDay(giorno), ...(prev?.appello ?? {}) },
      walkIns: [...(prev?.walkIns ?? [])],
    }))
    const prevT = persistedInstructorTimers.current[k]
    if (prevT) clearTimeout(prevT)
    persistedInstructorTimers.current[k] = setTimeout(() => {
      delete persistedInstructorTimers.current[k]
      patchCorsiGestioneM.mutate(
        { courseInstructor: { key: k, name } },
        { onError: () => void queryClient.invalidateQueries({ queryKey: ["corsi-gestione", giorno] }) },
      )
    }, 700)
  }

  const notifyMutation = useMutation({
    mutationFn: async () => {
      if (!messaggiGroup) throw new Error("Nessun corso selezionato")
      if (!canSendMessages) throw new Error("Permessi insufficienti")
      return prenotazioniApi.notifyEmail({
        giorno,
        groupKey: messaggiGroup.key,
        subject: messaggiSubject.trim(),
        text: messaggiBody.trim(),
      })
    },
    onSuccess: () => {
      setMessaggiGroup(null)
      void queryClient.invalidateQueries({ queryKey: ["prenotazioni-corsi", giorno] })
    },
  })

  const [lastBloccaMsg, setLastBloccaMsg] = useState<string | null>(null)

  const bloccaCorsoM = useMutation({
    mutationFn: async (input: {
      idCorso: number
      blocked: boolean
      motivo?: string
      idPrenotazione?: number
      oraInizio?: string
      oraFine?: string
    }) => {
      return prenotazioniApi.bloccaCorso({
        idCorso: input.idCorso,
        idPrenotazione: input.idPrenotazione,
        blocked: input.blocked,
        motivo: input.motivo,
        giorno,
        oraInizio: input.oraInizio,
        oraFine: input.oraFine,
      })
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["prenotazioni-corsi", giorno] })
      void queryClient.invalidateQueries({ queryKey: ["prenotazioni-blocchi-corsi", giorno] })
    },
    onSettled: (data, err, vars) => {
      const body = (data as any)?.data ?? data
      const eMsg = err ? String((err as any)?.message ?? err) : null
      const ok = (body as any)?.ok
      const rows = (body as any)?.rowsAffected
      const mode = (body as any)?.mode
      const rimosse = Number((body as any)?.prenotazioniRimosse ?? 0) || 0
      const omaggi = Number((body as any)?.omaggiReintegrati ?? 0) || 0
      const apiMsg = (body as any)?.message ? String((body as any)?.message) : null
      const bodyPreview = (() => {
        try {
          if (body == null) return "null"
          if (typeof body === "string") return body.slice(0, 220)
          return JSON.stringify(body).slice(0, 320)
        } catch {
          return String(body)
        }
      })()
      const rimosseTxt =
        vars?.blocked && rimosse > 0
          ? `, cancellate ${rimosse} prenotazion${rimosse === 1 ? "e" : "i"}${
              omaggi > 0 ? `, reintegrat${omaggi === 1 ? "o" : "i"} ${omaggi} omagg${omaggi === 1 ? "io" : "i"}` : ""
            }`
          : ""
      const msg = eMsg
        ? `KO: ${eMsg}`
        : ok
          ? `OK: ${vars?.blocked ? "bloccato" : "sbloccato"} (rows=${String(rows ?? 0)}${mode ? `, ${String(mode)}` : ""}${rimosseTxt})`
          : `KO: ${apiMsg ?? `risposta non valida (body=${bodyPreview})`}`
      setLastBloccaMsg(msg)
    },
  })

  const rows = data?.rows ?? []
  const rawGruppi = useMemo(() => groupByCorso(rows), [rows])
  const blockedByCourse = useMemo(() => {
    const s = new Set<number>()
    const list = blocchiCorsiQ.data?.rows ?? []
    for (const r of list) {
      const idLez = Number((r as any)?.idPrenotazioneLezione)
      if (!Number.isFinite(idLez) || idLez <= 0) continue
      s.add(idLez)
    }
    return s
  }, [blocchiCorsiQ.data])
  const gruppiBase = useMemo(() => {
    const withBlock = rawGruppi.map((g) => {
      const idLez = g.idLezione
      const isBlocked = idLez ? blockedByCourse.has(idLez) : false
      return { ...g, isBloccato: isBlocked || g.isBloccato }
    })
    // Serie lezione doppie stesso titolo/ora: tieni quella con più iscritti.
    const bySlot = new Map<string, CorsoGroup>()
    for (const g of withBlock) {
      if (g.key.includes("__WAITLIST")) {
        bySlot.set(g.key, g)
        continue
      }
      const slot = `${g.servizio.trim().toLocaleLowerCase()}|${g.giorno}|${g.oraInizio ?? ""}`
      const prev = bySlot.get(slot)
      if (!prev) {
        bySlot.set(slot, g)
        continue
      }
      const prevN = prev.partecipanti.filter((p) => !p.inAttesa).length
      const nextN = g.partecipanti.filter((p) => !p.inAttesa).length
      if (nextN > prevN) bySlot.set(slot, g)
      else if (nextN === prevN && g.idLezione && !prev.idLezione) bySlot.set(slot, g)
    }
    return Array.from(bySlot.values()).sort((a, b) => {
      const oa = a.oraInizio ?? "99:99"
      const ob = b.oraInizio ?? "99:99"
      return oa.localeCompare(ob) || a.servizio.localeCompare(b.servizio, "it")
    })
  }, [rawGruppi, blockedByCourse])
  const gruppi = useMemo(
    () => mergeWalkInsIntoGruppi(gruppiBase, corsiGestioneQ.data?.walkIns),
    [gruppiBase, corsiGestioneQ.data?.walkIns],
  )
  const accessIdxDay = useMemo(() => buildAccessIndexForDay(accessiDayQ.data?.rows ?? [], giorno), [accessiDayQ.data, giorno])
  const gruppiFiltrati = useMemo(() => {
    const q = search.trim().toLocaleLowerCase()
    return gruppi.filter((g) => {
      if (ambito !== "tutti" && corsoAmbitoOf(g) !== ambito) return false
      if (q && !g.servizio.toLocaleLowerCase().includes(q)) return false
      return true
    })
  }, [gruppi, search, ambito])
  const [selectedCorsoKey, setSelectedCorsoKey] = useState<string | null>(null)

  useEffect(() => {
    if (gruppiFiltrati.length === 0) return setSelectedCorsoKey(null)
    if (selectedCorsoKey && gruppiFiltrati.some((g) => g.key === selectedCorsoKey)) return
    // Default: preferisci un corso con prenotati (non WAITLIST).
    const pick =
      gruppiFiltrati.find((g) => !g.key.includes("__WAITLIST") && g.partecipanti.some((p) => !p.inAttesa)) ??
      gruppiFiltrati.find((g) => !g.key.includes("__WAITLIST")) ??
      gruppiFiltrati[0]!
    setSelectedCorsoKey(pick.key)
  }, [gruppiFiltrati, selectedCorsoKey])

  const selectedCorso = useMemo(() => {
    if (!selectedCorsoKey) return null
    return gruppiFiltrati.find((g) => g.key === selectedCorsoKey) ?? null
  }, [gruppiFiltrati, selectedCorsoKey])

  /** Quante prenotazioni (corsi distinti) ha lo stesso partecipante nello stesso giorno. */
  const prenotazioniPerPartecipante = useMemo(() => {
    const m = new Map<string, number>()
    for (const g of gruppi) {
      if (g.giorno !== giorno) continue
      g.partecipanti.forEach((p, idx) => {
        const k = participantStableKey(p, idx)
        m.set(k, (m.get(k) ?? 0) + 1)
      })
    }
    return m
  }, [gruppi, giorno])
  const totalePartecipanti = useMemo(
    () => gruppiFiltrati.reduce((s, g) => s + g.partecipanti.length, 0),
    [gruppiFiltrati]
  )
  void data?.meta

  const blockedByEmail = useMemo(() => {
    const m = new Map<string, { email: string; blockedAt: string; until?: string; reason: string; monthKey: string; count: number }>()
    for (const b of blocksQ.data?.rows ?? []) {
      const e = String(b.email ?? "").trim().toLowerCase()
      if (!e) continue
      m.set(e, {
        email: e,
        blockedAt: String((b as any)?.blockedAt ?? ""),
        until: (b as any)?.until ? String((b as any).until) : undefined,
        reason: String((b as any)?.reason ?? ""),
        monthKey: String((b as any)?.monthKey ?? ""),
        count: Number((b as any)?.count ?? 0),
      })
    }
    return m
  }, [blocksQ.data])

  function debugPresence(pMerged: PrenotazioneCorsoRow): string {
    const raw = (pMerged.raw ?? {}) as any
    const stable = participantStableKey(pMerged, 0)
    const w = getLessonWindow(pMerged, giorno)
    const accessTimes = stable.startsWith("id:") ? (accessIdxDay.get(stable) ?? []) : []
    const accessCount = accessTimes.length
    const firstAccess = accessTimes[0]
    const lastAccess = accessCount > 0 ? accessTimes[accessCount - 1] : undefined
    const startIso = w.start ? w.start.toISOString() : "null"
    const endIso = w.end ? w.end.toISOString() : "null"
    const startLoc = w.start ? `${String(w.start.getHours()).padStart(2, "0")}:${String(w.start.getMinutes()).padStart(2, "0")}` : "null"
    const endLoc = w.end ? `${String(w.end.getHours()).padStart(2, "0")}:${String(w.end.getMinutes()).padStart(2, "0")}` : "null"
    const rawStart = String(raw?.DataInizioPrenotazioneIscrizione ?? raw?.InizioPrenotazioneIscrizione ?? raw?.DataInizio ?? "")
    const rawEnd = String(raw?.DataFinePrenotazioneIscrizione ?? raw?.DataFine ?? "")
    const accessRawSample = String((accessiDayQ.data?.rows?.[0] as any)?.raw?.AccessiDataOra ?? "")
    return [
      `DBG giorno=${giorno}`,
      `stable=${stable}`,
      `rawStart=${rawStart || "—"}`,
      `rawEnd=${rawEnd || "—"}`,
      `start=${startIso} (loc=${startLoc})`,
      `end=${endIso} (loc=${endLoc})`,
      `accessCount=${accessCount}`,
      `firstAccess=${firstAccess ? `${firstAccess.kind}:${firstAccess.t.toISOString()} (loc=${String(firstAccess.t.getHours()).padStart(2, "0")}:${String(firstAccess.t.getMinutes()).padStart(2, "0")})` : "—"}`,
      `lastAccess=${lastAccess ? `${lastAccess.kind}:${lastAccess.t.toISOString()} (loc=${String(lastAccess.t.getHours()).padStart(2, "0")}:${String(lastAccess.t.getMinutes()).padStart(2, "0")})` : "—"}`,
      `sampleAccessRaw=${accessRawSample || "—"}`,
    ].join(" | ")
  }

  function appelloOverride(groupKey: string, p: PrenotazioneCorsoRow, idx: number): { hasOverride: boolean; value: boolean } {
    const k = `${groupKey}::${participantStableKey(p, idx)}`
    const old = `${groupKey}::${legacyParticipantKey(p, idx)}`
    if (Object.prototype.hasOwnProperty.call(mergedAppello, k)) return { hasOverride: true, value: !!mergedAppello[k] }
    if (Object.prototype.hasOwnProperty.call(mergedAppello, old)) return { hasOverride: true, value: !!mergedAppello[old] }
    return { hasOverride: false, value: false }
  }

  function toggleAppello(groupKey: string, p: PrenotazioneCorsoRow, idx: number, nextValue: boolean): void {
    const k = `${groupKey}::${participantStableKey(p, idx)}`
    const old = `${groupKey}::${legacyParticipantKey(p, idx)}`
    const merge = { [k]: nextValue, [old]: nextValue }
    queryClient.setQueryData(["corsi-gestione", giorno], (prev: CorsiGestioneDayDto | undefined) => ({
      courseNotes: { ...(prev?.courseNotes ?? corsiGestioneQ.data?.courseNotes ?? {}) },
      courseInstructors: { ...(prev?.courseInstructors ?? corsiGestioneQ.data?.courseInstructors ?? {}) },
      appello: { ...readAppelloForDay(giorno), ...(prev?.appello ?? corsiGestioneQ.data?.appello ?? {}), ...merge },
      walkIns: [...(prev?.walkIns ?? corsiGestioneQ.data?.walkIns ?? [])],
    }))
    patchCorsiGestioneM.mutate(
      { appello: { giorno, merge } },
      { onError: () => void queryClient.invalidateQueries({ queryKey: ["corsi-gestione", giorno] }) },
    )
  }

  function addWalkInToCourse(g: CorsoGroup, hit: { id?: string; cognome: string; nome: string; email?: string; telefono?: string }) {
    const already = g.partecipanti.some((p) => {
      if (hit.id && participantStableKey(p, 0) === `id:${hit.id}`) return true
      const n = `${(p.cognome ?? "").trim().toLowerCase()}|${(p.nome ?? "").trim().toLowerCase()}`
      const m = `${hit.cognome.trim().toLowerCase()}|${hit.nome.trim().toLowerCase()}`
      return n === m && n !== "|"
    })
    if (already) {
      window.alert("Questo cliente è già in elenco per il corso.")
      return
    }
    const id = crypto.randomUUID()
    const add = {
      id,
      groupKey: g.key,
      servizio: g.servizio,
      oraInizio: g.oraInizio,
      oraFine: g.oraFine,
      idUtente: hit.id,
      cognome: hit.cognome,
      nome: hit.nome,
      email: hit.email,
      sms: hit.telefono,
    }
    queryClient.setQueryData(["corsi-gestione", giorno], (prev: CorsiGestioneDayDto | undefined) => ({
      courseNotes: { ...(prev?.courseNotes ?? corsiGestioneQ.data?.courseNotes ?? {}) },
      courseInstructors: { ...(prev?.courseInstructors ?? corsiGestioneQ.data?.courseInstructors ?? {}) },
      appello: { ...readAppelloForDay(giorno), ...(prev?.appello ?? corsiGestioneQ.data?.appello ?? {}) },
      walkIns: [...(prev?.walkIns ?? corsiGestioneQ.data?.walkIns ?? []), { ...add, servizio: g.servizio, addedAt: new Date().toISOString() }],
    }))
    patchCorsiGestioneM.mutate(
      { walkIn: { giorno, add } },
      { onError: () => void queryClient.invalidateQueries({ queryKey: ["corsi-gestione", giorno] }) },
    )
  }

  function removeWalkInFromCourse(walkInId: string) {
    queryClient.setQueryData(["corsi-gestione", giorno], (prev: CorsiGestioneDayDto | undefined) => ({
      courseNotes: { ...(prev?.courseNotes ?? corsiGestioneQ.data?.courseNotes ?? {}) },
      courseInstructors: { ...(prev?.courseInstructors ?? corsiGestioneQ.data?.courseInstructors ?? {}) },
      appello: { ...readAppelloForDay(giorno), ...(prev?.appello ?? corsiGestioneQ.data?.appello ?? {}) },
      walkIns: (prev?.walkIns ?? corsiGestioneQ.data?.walkIns ?? []).filter((w) => w.id !== walkInId),
    }))
    patchCorsiGestioneM.mutate(
      { walkIn: { giorno, removeId: walkInId } },
      { onError: () => void queryClient.invalidateQueries({ queryKey: ["corsi-gestione", giorno] }) },
    )
  }

  function openMessaggi(g: CorsoGroup) {
    if (!canSendMessages) return
    setMessaggiGroup(g)
    const ne = uniqueValidEmails(g.partecipanti).length
    setMessaggiChannel(ne > 0 ? "email" : "whatsapp")
    setMessaggiSubject(`Lezione: ${g.servizio}`)
    setMessaggiBody(defaultMessageBody(g))
    setWaCursor(0)
  }

  if (!enabled) {
    return (
      <div className="p-6 text-red-400">
        Permessi insufficienti.
      </div>
    )
  }

  const modalEmails = messaggiGroup ? uniqueValidEmails(messaggiGroup.partecipanti) : []
  const modalWaLinks = messaggiGroup ? waLinksForGroup(messaggiGroup, messaggiBody) : []
  const canOpenNext = modalWaLinks.length > 0 && waCursor >= 0 && waCursor < modalWaLinks.length

  function openWaAt(i: number): void {
    const href = modalWaLinks[i]?.href
    if (!href) return
    window.open(href, "_blank", "noreferrer")
  }

  function openWaNext(): void {
    if (!canOpenNext) return
    openWaAt(waCursor)
    setWaCursor((x) => Math.min(modalWaLinks.length, x + 1))
  }

  /**
   * Apre una scheda per ogni contatto nello stesso “turno” del click utente.
   * `await`/setTimeout tra un `window.open` e l’altro fa perdere il gesto: il browser blocca i popup successivi.
   */
  function openWaAllSync(): void {
    if (modalWaLinks.length === 0) return
    for (const { href } of modalWaLinks) {
      const a = document.createElement("a")
      a.href = href
      a.target = "_blank"
      a.rel = "noreferrer"
      a.style.position = "fixed"
      a.style.left = "-9999px"
      document.body.appendChild(a)
      a.click()
      a.remove()
    }
    setWaCursor(modalWaLinks.length)
  }

  async function copyWaLinksAll(): Promise<void> {
    const text = modalWaLinks.map((x) => x.href).join("\n")
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      window.prompt("Copia i link (Ctrl+C):", text)
    }
  }

  return (
    <div className="p-4 sm:p-6">
      {messaggiGroup ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-labelledby="messaggi-dialog-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMessaggiGroup(null)
          }}
        >
          <div
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-zinc-700 bg-zinc-900 p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="messaggi-dialog-title" className="text-lg font-semibold text-zinc-100">
              Messaggi
            </h2>
            <p className="mt-1 text-sm text-zinc-300">{messaggiGroup.servizio}</p>
            <p className="text-xs text-zinc-500">
              {fmtDateIt(messaggiGroup.giorno)}
              {messaggiGroup.oraInizio ? ` · ${fmtTimeDot(messaggiGroup.oraInizio)}` : ""}
              {messaggiGroup.oraFine ? `–${fmtTimeDot(messaggiGroup.oraFine)}` : ""}
            </p>

            <div className="mt-4 flex rounded-lg border border-zinc-700 p-0.5">
              <button
                type="button"
                className={`flex-1 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  messaggiChannel === "email"
                    ? "bg-amber-600/90 text-zinc-950"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
                onClick={() => setMessaggiChannel("email")}
              >
                Email
              </button>
              <button
                type="button"
                className={`flex-1 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  messaggiChannel === "whatsapp"
                    ? "bg-emerald-700/90 text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
                onClick={() => setMessaggiChannel("whatsapp")}
              >
                WhatsApp
              </button>
            </div>

            {messaggiChannel === "email" ? (
              <label className="mt-4 grid gap-1 text-sm text-zinc-400">
                <span>Oggetto</span>
                <input
                  value={messaggiSubject}
                  onChange={(e) => setMessaggiSubject(e.target.value)}
                  className="rounded-lg border border-zinc-700 bg-zinc-950/50 px-3 py-2 text-zinc-100"
                />
              </label>
            ) : null}

            <label className="mt-4 grid gap-1 text-sm text-zinc-400">
              <span>Messaggio</span>
              <textarea
                value={messaggiBody}
                onChange={(e) => setMessaggiBody(e.target.value)}
                rows={8}
                className="resize-y rounded-lg border border-zinc-700 bg-zinc-950/50 px-3 py-2 text-sm text-zinc-100"
              />
            </label>

            {messaggiChannel === "email" ? (
              <p className="mt-2 text-xs text-zinc-500">
                Destinatari email:{" "}
                <span className="font-medium text-zinc-300">{modalEmails.length}</span>
              </p>
            ) : (
              <div className="mt-4 space-y-2">
                <p className="text-xs text-zinc-500">
                  Apri WhatsApp sul telefono e invia il messaggio a ciascun contatto (numero da colonna SMS). «Apri tutti»
                  apre più schede in un solo click; se il browser ne blocca alcune, usa «Apri prossimo», i link singoli, o
                  «Copia link».
                </p>
                {modalWaLinks.length === 0 ? (
                  <p className="rounded-lg border border-zinc-700 bg-zinc-950/40 px-3 py-2 text-sm text-zinc-500">
                    Nessun numero cellulare disponibile per questo corso.
                  </p>
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/30 px-3 py-2">
                      <div className="text-xs text-zinc-400">
                        Contatti: <span className="font-medium text-zinc-200">{modalWaLinks.length}</span>
                        {" · "}
                        Prossimo:{" "}
                        <span className="font-medium text-emerald-300">{Math.min(waCursor + 1, modalWaLinks.length)}</span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => openWaNext()}
                          disabled={!canOpenNext}
                          className="touch-manipulation rounded-lg border border-emerald-700/50 bg-emerald-950/30 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-900/40 disabled:opacity-40"
                        >
                          Apri prossimo
                        </button>
                        <button
                          type="button"
                          onClick={() => openWaAllSync()}
                          className="touch-manipulation rounded-lg border border-zinc-700 bg-zinc-900/40 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800/60"
                        >
                          Apri tutti
                        </button>
                        <button
                          type="button"
                          onClick={() => void copyWaLinksAll()}
                          className="touch-manipulation rounded-lg border border-zinc-700 bg-zinc-900/40 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800/60"
                        >
                          Copia link
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-col gap-2">
                    {modalWaLinks.map((w) => (
                      <a
                        key={w.href}
                        href={w.href}
                        target="_blank"
                        rel="noreferrer"
                        className="touch-manipulation inline-flex min-h-[44px] items-center justify-center rounded-lg border border-emerald-700/50 bg-emerald-950/30 px-4 py-2 text-sm font-medium text-emerald-300 hover:bg-emerald-900/40"
                      >
                        Apri WhatsApp · {w.label}
                      </a>
                    ))}
                  </div>
                  </div>
                )}
              </div>
            )}

            {messaggiChannel === "email" && notifyMutation.isError ? (
              <p className="mt-2 text-sm text-red-400">{(notifyMutation.error as Error).message}</p>
            ) : null}

            <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-zinc-800 pt-4">
              <button
                type="button"
                className="rounded-lg border border-zinc-600 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800"
                onClick={() => setMessaggiGroup(null)}
              >
                Chiudi
              </button>
              {messaggiChannel === "email" ? (
                <button
                  type="button"
                  disabled={
                    notifyMutation.isPending ||
                    !messaggiSubject.trim() ||
                    !messaggiBody.trim() ||
                    modalEmails.length === 0
                  }
                  className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-500 disabled:opacity-40"
                  onClick={() => notifyMutation.mutate()}
                >
                  {notifyMutation.isPending ? "Invio…" : "Invia email"}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-100">Corsi</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Corsi attivi del giorno, anche a zero iscritti: da qui puoi controllare e bloccare il corso se non ci sono
            abbastanza prenotazioni. Pallino verde = presente, grigio = assente, giallo = ingresso senza prenotazione.
          </p>
          <p className="mt-2 flex flex-wrap gap-3">
            <Link
              to="/calendario/corsi"
              className="text-sm font-medium text-[#46A6D9] underline-offset-2 hover:underline"
            >
              Calendario planning corsi
            </Link>
            <Link to="/corsi/presenze" className="text-sm font-medium text-amber-300 underline-offset-2 hover:underline">
              Report presenze
            </Link>
            {role === "admin" || role === "corsi" ? (
              <Link to="/corsi/nuoto-libero" className="text-sm font-medium text-[#46A6D9] underline-offset-2 hover:underline">
                Nuoto libero
              </Link>
            ) : null}
          </p>
          {enabled ? (
            <p className="mt-1 text-xs text-zinc-500">
              Accessi:{" "}
              {accessiDayQ.isError
                ? `errore (${String((accessiDayQ.error as any)?.message ?? "—")})`
                : String(accessiDayQ.data?.rows?.length ?? 0)}
            </p>
          ) : null}
        </div>
        <div className="grid w-full gap-3 sm:w-auto sm:grid-cols-3 sm:items-end">
          <label className="grid gap-1 text-sm text-zinc-400">
            <span>Giorno</span>
            <input
              type="date"
              value={giorno}
              onChange={(e) => setGiorno(e.target.value)}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900/50 px-3 py-2 text-zinc-100 shadow-sm focus:border-amber-500/50 focus:outline-none focus:ring-1 focus:ring-amber-500/30"
            />
          </label>
          <label className="grid gap-1 text-sm text-zinc-400">
            <span>Ambito</span>
            <div className="flex rounded-lg border border-zinc-700 bg-zinc-900/50 p-0.5">
              {(
                [
                  ["tutti", "Tutti"],
                  ["fitness", "Fitness"],
                  ["h2o", "H2O"],
                ] as const
              ).map(([id, label]) => {
                const on = ambito === id
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setAmbito(id)
                      try {
                        localStorage.setItem("fitcenter-corsi-ambito", id)
                      } catch {}
                    }}
                    className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium ${
                      on
                        ? "bg-amber-500/20 text-amber-300"
                        : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </label>
          <label className="grid gap-1 text-sm text-zinc-400">
            <span>Cerca corso</span>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Es. pilates"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900/50 px-3 py-2 text-zinc-100 shadow-sm placeholder:text-zinc-600 focus:border-amber-500/50 focus:outline-none focus:ring-1 focus:ring-amber-500/30"
            />
          </label>
          {canManageNoShow ? (
            <label className="flex items-center gap-2 text-xs text-zinc-400 sm:col-span-3 sm:justify-end">
              <input
                type="checkbox"
                checked={debugCorsi}
                onChange={(e) => {
                  const v = e.target.checked
                  setDebugCorsi(v)
                  try {
                    localStorage.setItem("fitcenter-debug-corsi", v ? "1" : "0")
                  } catch {}
                }}
              />
              Debug
            </label>
          ) : null}
        </div>
      </div>

      <div className="mt-4 rounded-2xl border border-zinc-800 bg-gradient-to-b from-zinc-900/40 to-zinc-950/20 p-5 shadow-lg">
        {isLoading ? (
          <p className="text-sm text-zinc-500">Caricamento...</p>
        ) : error ? (
          <p className="text-sm text-red-400">
            Errore:{" "}
            {String(
              (error as Error)?.message ||
                (typeof error === "string" ? error : "") ||
                "richiesta fallita (controlla rete/API)"
            )}
          </p>
        ) : gruppi.length === 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-zinc-500">Nessun corso per il giorno selezionato.</p>
          </div>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm text-zinc-400">
                Totale partecipanti: <span className="font-semibold text-amber-400">{totalePartecipanti}</span>
              </div>
              <div className="text-xs text-zinc-500">
                Corsi: <span className="font-medium text-zinc-300">{gruppiFiltrati.length}</span>
                {(role === "admin" || role === "corsi") && data?.meta ? (
                  <span className="ml-2 text-[10px] text-zinc-600">
                    · senza prenotazioni: {String((data.meta as any).lezioniSenzaIscrittiCount ?? "0")}
                  </span>
                ) : null}
                {search.trim() || ambito !== "tutti" ? (
                  <span className="text-zinc-600"> (filtrati)</span>
                ) : null}
                {debugCorsi && data?.meta ? (
                  <span className="ml-2 block text-[10px] text-zinc-600 sm:inline">
                    · vuote SQL: {String((data.meta as any).lezioniVuoteLoaded ?? "?")}
                    {(data.meta as any).lezioniVuoteError ? (
                      <span className="text-red-400"> · err: {String((data.meta as any).lezioniVuoteError)}</span>
                    ) : null}
                  </span>
                ) : null}
              </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-3">
              <div className="rounded-2xl border border-zinc-800 bg-zinc-950/20 p-2 lg:col-span-1">
                <div className="px-2 py-2 text-xs font-semibold text-zinc-400">Elenco corsi</div>
                <div className="max-h-[70vh] overflow-auto">
                  {gruppiFiltrati.map((g) => {
                    const active = g.key === selectedCorsoKey
                    const pren = g.partecipanti.filter((p) => !p.inAttesa).length
                    const att = g.partecipanti.filter((p) => !!p.inAttesa).length
                    const isWait = g.key.includes("__WAITLIST")
                    return (
                      <button
                        key={g.key}
                        type="button"
                        onClick={() => setSelectedCorsoKey(g.key)}
                        className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition-colors ${
                          active
                            ? "border-amber-500/40 bg-amber-500/10"
                            : "border-zinc-800 bg-zinc-950/20 hover:bg-zinc-900/30"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-zinc-100">
                            {g.servizio}
                            {isWait ? <span className="ml-2 text-xs font-semibold text-fuchsia-200">ATTESA</span> : null}
                            {!isWait && g.isBloccato ? (
                              <span className="ml-2 inline-flex items-center rounded border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-200">
                                BLOCCATO
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 text-xs text-zinc-500">
                            {fmtDateIt(g.giorno)}
                            {g.oraInizio ? ` · ${fmtTimeDot(g.oraInizio)}` : ""}
                            {g.oraFine ? `–${fmtTimeDot(g.oraFine)}` : ""}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {!isWait ? (
                            <span
                              className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${
                                pren === 0
                                  ? "border-zinc-600 bg-zinc-800/40 text-zinc-400"
                                  : "border-amber-500/30 bg-amber-500/10 text-amber-200"
                              }`}
                              title={pren === 0 ? "Nessuna prenotazione" : undefined}
                            >
                              {pren}
                            </span>
                          ) : null}
                          {att > 0 ? (
                            <span className="rounded-full border border-fuchsia-500/30 bg-fuchsia-500/10 px-2 py-0.5 text-xs font-semibold text-fuchsia-200">
                              {att}
                            </span>
                          ) : null}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="rounded-2xl border border-zinc-800 bg-zinc-900/30 shadow-sm lg:col-span-2">
                {!selectedCorso ? (
                  <div className="p-5 text-sm text-zinc-500">Seleziona un corso.</div>
                ) : (
                  (() => {
                    const g = selectedCorso
                    const canMessaggi =
                      canSendMessages && (uniqueValidEmails(g.partecipanti).length > 0 || hasWhatsAppableContacts(g))
                    const courseNote = courseNotesMerged[noteKeyForCourse(g)] ?? ""
                    const planningInstructor = planningInstructorFromCalendarioCorsi(g, calendarioCorsiQ.data?.events)
                    const instructorOverride = courseInstructorsMerged[noteKeyForCourse(g)] ?? ""
                    const courseInstructorDisplay = instructorOverride || planningInstructor
                    const planningNoteReadonly = planningNotesFromCalendarioCorsi(g, calendarioCorsiQ.data?.events)
                    const presentiCount = g.partecipanti.filter((p, idx) => {
                      if (p.inAttesa) return false
                      if (isWalkInRow(p)) return true
                      const pWithTimes = participantForLessonAccess(g, p, giorno)
                      const okAccesso = isPresentByAccess(accessIdxDay, pWithTimes, giorno).present
                      const ov = appelloOverride(g.key, p, idx)
                      return ov.hasOverride ? ov.value : okAccesso
                    }).length
                    const attesaCount = g.partecipanti.filter((p) => !!p.inAttesa).length
                    const walkInCount = g.partecipanti.filter((p) => isWalkInRow(p)).length
                    const assentiCount = Math.max(0, g.partecipanti.length - attesaCount - presentiCount)
                    return (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 px-5 py-4">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold tracking-tight text-zinc-100">
                              <span className="min-w-0 truncate">{g.servizio}</span>
                              {g.isBloccato ? (
                                <span className="inline-flex items-center rounded border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-red-200">
                                  BLOCCATO
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-0.5 text-xs text-zinc-500">
                              {weekdayAbbrIt(g.giorno)} {fmtDateIt(g.giorno)}
                              {g.oraInizio ? ` · ${fmtTimeDot(g.oraInizio)}` : ""}
                              {g.oraFine ? `–${fmtTimeDot(g.oraFine)}` : ""}
                            </div>
                            {courseInstructorDisplay || canEditCourseInstructor ? (
                              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-medium text-zinc-500">Istruttore</span>
                                {canEditCourseInstructor ? (
                                  <input
                                    type="text"
                                    value={instructorOverride || planningInstructor}
                                    onChange={(e) => updateCourseInstructor(g, e.target.value)}
                                    placeholder={planningInstructor ? "Override dal calendario…" : "Nome istruttore…"}
                                    className="min-w-[10rem] flex-1 rounded-md border border-zinc-700 bg-zinc-950/30 px-2 py-1 text-sm text-zinc-200 placeholder:text-zinc-600"
                                  />
                                ) : (
                                  <span className="text-zinc-300">{courseInstructorDisplay || "—"}</span>
                                )}
                              </div>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <div className="hidden items-center gap-2 text-xs text-zinc-400 sm:flex">
                              <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-semibold text-emerald-200">
                                Presenti {presentiCount}
                              </span>
                              <span className="rounded-full border border-zinc-700 bg-zinc-950/20 px-2 py-0.5 font-semibold text-zinc-200">
                                Assenti {assentiCount}
                              </span>
                              {attesaCount > 0 ? (
                                <span className="rounded-full border border-fuchsia-500/30 bg-fuchsia-500/10 px-2 py-0.5 font-semibold text-fuchsia-200">
                                  Attesa {attesaCount}
                                </span>
                              ) : null}
                              {walkInCount > 0 ? (
                                <span className="rounded-full border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 font-semibold text-amber-200">
                                  Manuali {walkInCount}
                                </span>
                              ) : null}
                            </div>
                            <div className="inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-sm font-semibold text-amber-300">
                              {g.partecipanti.length} partecipanti
                            </div>
                            <CorsiAggiungiCliente
                              disabled={patchCorsiGestioneM.isPending || g.key.includes("__WAITLIST")}
                              onPick={(hit: CorsiClienteSearchHit) =>
                                addWalkInToCourse(g, {
                                  id: hit.id,
                                  cognome: hit.cognome,
                                  nome: hit.nome,
                                  email: hit.email,
                                  telefono: hit.telefono,
                                })
                              }
                              onGuest={(cognome, nome) => addWalkInToCourse(g, { cognome, nome })}
                            />
                            <button
                              type="button"
                              className="touch-manipulation rounded-lg border border-zinc-600 bg-zinc-800/60 px-4 py-2 text-sm font-medium text-zinc-100 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                              disabled={!canMessaggi}
                              title={
                                canMessaggi
                                  ? "Invia messaggio ai prenotati (email o WhatsApp)"
                                  : canSendMessages
                                    ? "Nessun indirizzo email né numero cellulare per questo corso"
                                    : "Solo lettura: non puoi inviare messaggi"
                              }
                              onClick={() => openMessaggi(g)}
                            >
                              Messaggi
                            </button>
                            {(role === "admin" || role === "corsi") && g.idLezione ? (
                              <>
                                <button
                                  type="button"
                                  disabled={bloccaCorsoM.isPending || !!g.isBloccato}
                                  onClick={() => {
                                    const daLiberare = g.partecipanti.filter((p) => !p.inAttesa && !isWalkInRow(p))
                                    if (daLiberare.length >= 1 && daLiberare.length <= 2) {
                                      const nomi = daLiberare
                                        .map((p) => `${p.cognome ?? ""} ${p.nome ?? ""}`.trim() || "cliente")
                                        .join(", ")
                                      const n = daLiberare.length
                                      const ok = window.confirm(
                                        n === 1
                                          ? `C'è 1 prenotazione (${nomi}). Bloccando il corso verrà cancellata e l'omaggio verrà reintegrato, così il cliente potrà prenotare un altro corso. Continuare?`
                                          : `Ci sono 2 prenotazioni (${nomi}). Bloccando il corso verranno cancellate e gli omaggi verranno reintegrati, così i clienti potranno prenotare un altro corso. Continuare?`,
                                      )
                                      if (!ok) return
                                    }
                                    bloccaCorsoM.mutate({
                                      idCorso: g.idLezione!,
                                      idPrenotazione: g.idPrenotazione,
                                      oraInizio: g.oraInizio,
                                      oraFine: g.oraFine,
                                      blocked: true,
                                      motivo: "Bloccato da pagina Corsi",
                                    })
                                  }}
                                  className="touch-manipulation rounded-lg border border-red-700/50 bg-red-950/30 px-4 py-2 text-sm font-semibold text-red-200 hover:bg-red-900/40 disabled:opacity-40"
                                  title={g.isBloccato ? "Già bloccato" : "Blocca il corso sul gestionale (non prenotabile)"}
                                >
                                  {bloccaCorsoM.isPending ? "Blocco…" : "Blocca corso"}
                                </button>
                                <button
                                  type="button"
                                  disabled={bloccaCorsoM.isPending || !g.isBloccato}
                                  onClick={() =>
                                    bloccaCorsoM.mutate({
                                      idCorso: g.idLezione!,
                                      idPrenotazione: g.idPrenotazione,
                                      oraInizio: g.oraInizio,
                                      oraFine: g.oraFine,
                                      blocked: false,
                                      motivo: "Sbloccato da pagina Corsi",
                                    })
                                  }
                                  className="touch-manipulation rounded-lg border border-zinc-700 bg-zinc-900/40 px-4 py-2 text-sm font-semibold text-zinc-200 hover:bg-zinc-800/60 disabled:opacity-40"
                                  title={!g.isBloccato ? "Non risulta bloccato" : "Sblocca il corso sul gestionale"}
                                >
                                  {bloccaCorsoM.isPending ? "Sblocco…" : "Sblocca corso"}
                                </button>
                              </>
                            ) : null}
                          </div>
                        </div>
                        {lastBloccaMsg ? (
                          <div className="mt-2 text-xs text-zinc-400">
                            Esito blocco: <span className="font-mono text-zinc-200">{lastBloccaMsg}</span>
                          </div>
                        ) : null}
                        {blocchiCorsiQ.isError ? (
                          <div className="mt-1 text-xs text-red-300">
                            Errore lettura blocchi: {String((blocchiCorsiQ.error as any)?.message ?? "—")}
                          </div>
                        ) : null}

                        {corsiGestioneQ.isError ? (
                          <div className="mt-1 px-5 text-xs text-red-300">
                            Errore sincronizzazione note: {String((corsiGestioneQ.error as any)?.message ?? "—")}
                          </div>
                        ) : null}

                        <div className="border-b border-zinc-800/60 px-5 py-3">
                          <label className="block text-xs font-medium text-zinc-400">Note corso</label>
                          {planningNoteReadonly ? (
                            <div className="mt-2 rounded-lg border border-sky-500/25 bg-sky-950/20 px-3 py-2 text-xs text-sky-100/95">
                              <div className="font-semibold text-sky-200/90">Dal planning (calendario reparto Corsi)</div>
                              <p className="mt-1 whitespace-pre-wrap text-sky-100/90">{planningNoteReadonly}</p>
                            </div>
                          ) : calendarioCorsiQ.isError ? (
                            <p className="mt-2 text-xs text-zinc-500">
                              Calendario Corsi non disponibile:{" "}
                              {String((calendarioCorsiQ.error as Error)?.message ?? "—")}
                            </p>
                          ) : null}
                          <textarea
                            value={courseNote}
                            onChange={(e) => updateCourseNote(g, e.target.value)}
                            placeholder="Scrivi note interne per questo corso…"
                            className="mt-1 w-full resize-y rounded-lg border border-zinc-700 bg-zinc-950/20 px-3 py-2 text-sm text-zinc-200 placeholder:text-zinc-600"
                            rows={2}
                          />
                        </div>

                        <div className="block sm:hidden">
                          <div className="divide-y divide-zinc-800/60">
                            {g.partecipanti.length === 0 ? (
                              <div className="px-4 py-6 text-sm text-zinc-500">
                                Nessun iscritto. Puoi aggiungere chi si presenta in sala (pallino giallo) o bloccare il
                                corso.
                              </div>
                            ) : null}
                            {(() => {
                              let attesaDisplayRank = 0
                              return g.partecipanti.map((p, idx) => {
                        if (p.inAttesa) attesaDisplayRank++
                        const prog = participantListIndexLabel(p, idx, attesaDisplayRank)
                        const nome = `${p.cognome ?? ""} ${p.nome ?? ""}`.trim() || "—"
                        const blocked = blockedByEmail.has((p.email ?? "").trim().toLowerCase())
                        const prenCell = formatPrenotatoIlCell(p)
                        const note = (p.note ?? "").trim()
                        const pWithTimes = participantForLessonAccess(g, p, giorno)
                        const access = isPresentByAccess(accessIdxDay, pWithTimes, giorno)
                        const okAccesso = access.present
                        const ov = appelloOverride(g.key, p, idx)
                        const presente = ov.hasOverride ? ov.value : okAccesso
                        const accessoInfo = access.entry
                          ? { timeLabel: `${String(access.entry.getHours()).padStart(2, "0")}:${String(access.entry.getMinutes()).padStart(2, "0")}`, minutes: access.entry.getHours() * 60 + access.entry.getMinutes() }
                          : { timeLabel: null, minutes: null }
                        const uscitaAnt = possibileUscitaAnticipata({ ...g, giorno }, p, accessIdxDay)
                        const nCorsiOggi = prenotazioniPerPartecipante.get(participantStableKey(p, idx)) ?? 0
                              return (
                          <div key={idx} className="px-4 py-3">
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <div className="truncate text-sm font-semibold text-zinc-100">
                                  {String(prog)}. {nome}
                                  {p.inAttesa ? (
                                    <span className="ml-2 inline-flex items-center rounded border border-fuchsia-500/30 bg-fuchsia-500/10 px-2 py-0.5 text-[10px] font-semibold text-fuchsia-300">
                                      ATTESA
                                    </span>
                                  ) : null}
                                  {isWalkInRow(p) ? (
                                    <span className="ml-2 inline-flex items-center rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                                      MANUALE
                                    </span>
                                  ) : null}
                                  {blocked ? (
                                    <span className="ml-2 inline-flex items-center rounded border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                                      BLOCCATO
                                    </span>
                                  ) : null}
                                </div>
                                <div className="mt-0.5 text-xs text-zinc-400">
                                  Prenotato:{" "}
                                  <span className="text-zinc-300" title={prenCell.title}>
                                    {prenCell.label}
                                  </span>
                                </div>
                                {debugCorsi ? (
                                  <div className="mt-1 text-[10px] text-zinc-600" title={debugPresence(pWithTimes)}>
                                    DBG
                                  </div>
                                ) : null}
                                {accessoInfo.timeLabel || uscitaAnt || nCorsiOggi > 1 ? (
                                  <div className="mt-1 flex flex-wrap gap-1 text-[10px] leading-tight">
                                    {accessoInfo.timeLabel ? (
                                      <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-sky-200">
                                        Ultimo accesso {accessoInfo.timeLabel}
                                      </span>
                                    ) : null}
                                    {uscitaAnt ? (
                                      <span
                                        className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-amber-200"
                                        title="Passaggio in palestra prima della fine della lezione: possibile uscita anticipata o altro corso dopo."
                                      >
                                        Possibile uscita anticipata
                                      </span>
                                    ) : null}
                                    {nCorsiOggi > 1 ? (
                                      <span className="rounded border border-zinc-600 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-400">
                                        {nCorsiOggi} corsi oggi
                                      </span>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                {isWalkInRow(p) ? (
                                  <>
                                    <span
                                      className="inline-flex h-5 w-5 items-center justify-center"
                                      title="Ingresso senza prenotazione"
                                    >
                                      <span className="h-3.5 w-3.5 rounded-full border border-amber-300 bg-amber-400 shadow-[0_0_0_1px_rgba(251,191,36,0.45)]" />
                                    </span>
                                    <button
                                      type="button"
                                      className="text-[11px] font-medium text-zinc-500 hover:text-red-300"
                                      onClick={() => {
                                        const id = walkInIdOf(p)
                                        if (id) removeWalkInFromCourse(id)
                                      }}
                                    >
                                      Togli
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    title={presente ? "Imposta assente (manuale)" : "Imposta presente (manuale)"}
                                    aria-pressed={presente}
                                    onClick={() => toggleAppello(g.key, p, idx, !presente)}
                                    className={`touch-manipulation h-5 w-5 rounded border transition-colors ${
                                      presente
                                        ? "border-emerald-400 bg-emerald-500/70 shadow-[0_0_0_1px_rgba(16,185,129,0.35)]"
                                        : "border-zinc-600 bg-zinc-900/40 hover:bg-zinc-800/50"
                                    }`}
                                  />
                                )}
                              </div>
                            </div>
                            {note ? (
                              <div className="mt-2 text-xs text-zinc-300">
                                <span className="text-zinc-500">Note: </span>
                                {note}
                              </div>
                            ) : null}
                          </div>
                              )
                            })
                            })()}
                          </div>
                        </div>

                        <div className="hidden overflow-x-auto sm:block">
                          <table className="min-w-full text-left text-sm">
                            <thead>
                              <tr className="border-b border-zinc-800 bg-zinc-950/40">
                                <th className="px-5 py-3 font-medium text-zinc-400">#</th>
                                <th className="px-5 py-3 font-medium text-zinc-400">Presente</th>
                                <th className="px-5 py-3 font-medium text-zinc-400">Accesso / uscita</th>
                                <th className="px-5 py-3 font-medium text-zinc-400">Cognome e Nome</th>
                                <th className="px-5 py-3 font-medium text-zinc-400">Prenotato il</th>
                                <th className="px-5 py-3 font-medium text-zinc-400">Note</th>
                              </tr>
                            </thead>
                            <tbody>
                              {g.partecipanti.length === 0 ? (
                                <tr>
                                  <td colSpan={6} className="px-5 py-6 text-sm text-zinc-500">
                                    Nessun iscritto. Puoi aggiungere chi si presenta in sala (pallino giallo) o bloccare
                                    il corso.
                                  </td>
                                </tr>
                              ) : null}
                              {(() => {
                                let attesaDisplayRank = 0
                                return g.partecipanti.map((p, idx) => {
                          if (p.inAttesa) attesaDisplayRank++
                          const prog = participantListIndexLabel(p, idx, attesaDisplayRank)
                          const nome = `${p.cognome ?? ""} ${p.nome ?? ""}`.trim() || "—"
                          const blocked = blockedByEmail.has((p.email ?? "").trim().toLowerCase())
                          const prenCell = formatPrenotatoIlCell(p)
                          const pWithTimes = participantForLessonAccess(g, p, giorno)
                          const access = isPresentByAccess(accessIdxDay, pWithTimes, giorno)
                          const okAccesso = access.present
                          const ov = appelloOverride(g.key, p, idx)
                          const presente = ov.hasOverride ? ov.value : okAccesso
                          const accessoInfo = access.entry
                            ? { timeLabel: `${String(access.entry.getHours()).padStart(2, "0")}:${String(access.entry.getMinutes()).padStart(2, "0")}`, minutes: access.entry.getHours() * 60 + access.entry.getMinutes() }
                            : { timeLabel: null, minutes: null }
                          const uscitaAnt = possibileUscitaAnticipata({ ...g, giorno }, p, accessIdxDay)
                          const nCorsiOggi = prenotazioniPerPartecipante.get(participantStableKey(p, idx)) ?? 0
                                return (
                            <tr key={idx} className="border-b border-zinc-800/50 last:border-0 hover:bg-zinc-800/20">
                              <td className="px-5 py-3 text-zinc-300">{String(prog)}</td>
                              <td className="px-5 py-3">
                                {isWalkInRow(p) ? (
                                  <div className="flex items-center gap-2">
                                    <span
                                      className="inline-flex h-5 w-5 items-center justify-center"
                                      title="Ingresso senza prenotazione"
                                    >
                                      <span className="h-3.5 w-3.5 rounded-full border border-amber-300 bg-amber-400 shadow-[0_0_0_1px_rgba(251,191,36,0.45)]" />
                                    </span>
                                    <button
                                      type="button"
                                      className="text-[11px] font-medium text-zinc-500 hover:text-red-300"
                                      onClick={() => {
                                        const id = walkInIdOf(p)
                                        if (id) removeWalkInFromCourse(id)
                                      }}
                                    >
                                      Togli
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    title={presente ? "Imposta assente (manuale)" : "Imposta presente (manuale)"}
                                    aria-pressed={presente}
                                    onClick={() => toggleAppello(g.key, p, idx, !presente)}
                                    className={`touch-manipulation h-5 w-5 rounded border transition-colors ${
                                      presente
                                        ? "border-emerald-400 bg-emerald-500/70 shadow-[0_0_0_1px_rgba(16,185,129,0.35)]"
                                        : "border-zinc-600 bg-zinc-900/40 hover:bg-zinc-800/50"
                                    }`}
                                  />
                                )}
                              </td>
                              <td className="max-w-[11rem] px-5 py-3 align-top text-xs text-zinc-400">
                                <div className="flex flex-col gap-1">
                                  {accessoInfo.timeLabel ? (
                                    <span className="text-sky-200/95">{accessoInfo.timeLabel}</span>
                                  ) : (
                                    <span className="text-zinc-600">—</span>
                                  )}
                                  {debugCorsi ? (
                                    <span className="text-[10px] text-zinc-600" title={debugPresence(pWithTimes)}>
                                      DBG
                                    </span>
                                  ) : null}
                                  {uscitaAnt ? (
                                    <span
                                      className="inline-flex w-fit rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                                      title="Passaggio prima della fine lezione: possibile uscita anticipata o altro corso dopo."
                                    >
                                      Uscita anticipata?
                                    </span>
                                  ) : null}
                                  {nCorsiOggi > 1 ? (
                                    <span className="text-[10px] text-zinc-500">{nCorsiOggi} corsi oggi</span>
                                  ) : null}
                                </div>
                              </td>
                              <td className="px-5 py-3 font-medium text-zinc-100">
                                {nome}
                                {p.inAttesa ? (
                                  <span className="ml-2 inline-flex items-center rounded border border-fuchsia-500/30 bg-fuchsia-500/10 px-2 py-0.5 text-[10px] font-semibold text-fuchsia-300">
                                    ATTESA
                                  </span>
                                ) : null}
                                {isWalkInRow(p) ? (
                                  <span className="ml-2 inline-flex items-center rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                                    MANUALE
                                  </span>
                                ) : null}
                                {blocked ? (
                                  <span className="ml-2 inline-flex items-center rounded border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                                    BLOCCATO
                                  </span>
                                ) : null}
                              </td>
                              <td className="px-5 py-3 text-zinc-300" title={prenCell.title}>
                                {prenCell.label}
                              </td>
                              <td className="px-5 py-3 text-zinc-300">{p.note ?? ""}</td>
                            </tr>
                                )
                              })
                              })()}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )
                  })()
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function CorsiNoShow() {
  const queryClient = useQueryClient()
  const { role } = useAuth()
  const canManageNoShow = role === "admin" || role === "corsi"

  const [dayInMonth, setDayInMonth] = useState(() => isoToday())
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [q, setQ] = useState("")
  const testEmail = "carlesi.alessandro@gmail.com"

  const r = useMemo(() => monthRangeFromDay(dayInMonth), [dayInMonth])

  const blocksQ = useQuery({
    queryKey: ["corsi-no-show-blocks"],
    queryFn: () => prenotazioniApi.listNoShowBlocks(),
    enabled: canManageNoShow,
    staleTime: 20_000,
  })

  const rangeQ = useQuery({
    queryKey: ["prenotazioni-corsi-range", r.from, r.to],
    queryFn: () => prenotazioniApi.listPrenotazioniRange({ from: r.from, to: r.to }),
    enabled: canManageNoShow,
    retry: false,
    staleTime: 0,
  })

  const accessiRangeQ = useQuery({
    queryKey: ["accessi-utenti-range", r.from, r.to],
    queryFn: () => prenotazioniApi.listAccessiRange({ from: r.from, to: r.to }),
    enabled: canManageNoShow,
    retry: false,
    staleTime: 0,
  })

  const gestioneRangeQ = useQuery({
    queryKey: ["corsi-gestione-range", r.from, r.to],
    queryFn: () => corsiGestioneApi.getByRange(r.from, r.to),
    enabled: canManageNoShow,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  })

  function appelloMergedForDay(day: string): Record<string, boolean> {
    return {
      ...readAppelloForDay(day),
      ...(gestioneRangeQ.data?.appelloByDay?.[day] ?? {}),
    }
  }

  const blockedByEmail = useMemo(() => {
    const m = new Map<string, { email: string; blockedAt: string; until?: string; reason: string; monthKey: string; count: number }>()
    for (const b of blocksQ.data?.rows ?? []) {
      const e = String(b.email ?? "").trim().toLowerCase()
      if (!e) continue
      m.set(e, {
        email: e,
        blockedAt: String((b as any)?.blockedAt ?? ""),
        until: (b as any)?.until ? String((b as any).until) : undefined,
        reason: String((b as any)?.reason ?? ""),
        monthKey: String((b as any)?.monthKey ?? ""),
        count: Number((b as any)?.count ?? 0),
      })
    }
    return m
  }, [blocksQ.data])

  const byDay = useMemo(() => {
    if (!accessiRangeQ.data) return new Map<string, AccessIndex>()
    const allAccessRows = accessiRangeQ.data?.rows ?? []
    const daySet = new Set<string>()
    for (const a of allAccessRows) {
      const dt = parseDateAny((a.raw as any)?.AccessiDataOra ?? a.dataEntrata ?? a.dataUscita)
      if (!dt) continue
      daySet.add(localYmd(dt))
    }
    const m = new Map<string, AccessIndex>()
    for (const dayIso of daySet) {
      const dayRows = allAccessRows.filter((a) => {
        const dt = parseDateAny((a.raw as any)?.AccessiDataOra ?? a.dataEntrata ?? a.dataUscita)
        return dt ? localYmd(dt) === dayIso : false
      })
      m.set(dayIso, buildAccessIndexForDay(dayRows, dayIso))
    }
    return m
  }, [accessiRangeQ.data])

  type NoShowRow = { key: string; idUtente?: string; cognome: string; nome: string; email: string; count: number; monthKey: string }

  const allCandidates = useMemo((): NoShowRow[] => {
    if (!rangeQ.data || !accessiRangeQ.data) return []
    const all = rangeQ.data?.rows ?? []
    const counts = new Map<string, NoShowRow>()
    const nowMs = Date.now()
    for (const p of all) {
      if (p.inAttesa) continue
      const w = getLessonWindow(p, (p.giorno ?? "").trim())
      // No-show (assenze mese): non contare lezioni future (anche se nello stesso giorno).
      if (w.start && w.start.getTime() > nowMs) continue
      const day = w.start ? isoDayUtc(w.start) : ""
      if (!day) continue
      const key = participantStableKey(p, 0)
      const email = (p.email ?? "").trim().toLowerCase()
      const idUtente =
        String(p.idUtente ?? (p.raw as any)?.IDUtente ?? (p.raw as any)?.IdUtente ?? (p.raw as any)?.UtenteId ?? "").trim() || undefined
      const cognome = email === testEmail ? "test" : String(p.cognome ?? "").trim()
      const nome = email === testEmail ? "prova" : String(p.nome ?? "").trim()

      const gk = groupKeyForRow(p)
      const pk = participantStableKey(p, 0)
      const appello = appelloMergedForDay(day)
      const accIdx = byDay.get(day) ?? new Map()
      const presenteAccessi = isPresentByAccess(accIdx, p, day).present
      const kStable = `${gk}::${pk}`
      const kLegacy = `${gk}::${legacyParticipantKey(p, 0)}`
      let presenteAppello: boolean | undefined = undefined
      if (Object.prototype.hasOwnProperty.call(appello, kStable)) presenteAppello = appello[kStable]
      else if (Object.prototype.hasOwnProperty.call(appello, kLegacy)) presenteAppello = appello[kLegacy]
      const presente = presenteAppello ?? presenteAccessi
      if (presente) continue

      const cur = counts.get(key) ?? { key, idUtente, cognome, nome, email, count: 0, monthKey: r.monthKey }
      cur.count += 1
      if (!cur.email && email) cur.email = email
      if (!cur.idUtente && idUtente) cur.idUtente = idUtente
      if (!cur.cognome && cognome) cur.cognome = cognome
      if (!cur.nome && nome) cur.nome = nome
      counts.set(key, cur)
    }
    const out = [...counts.values()]
    out.sort((a, b) => b.count - a.count || a.cognome.localeCompare(b.cognome) || a.nome.localeCompare(b.nome) || a.email.localeCompare(b.email))
    return out
  }, [rangeQ.data, accessiRangeQ.data, byDay, r.monthKey, gestioneRangeQ.data])

  const noShowCandidates = useMemo((): NoShowRow[] => {
    const needle = q.trim().toLowerCase()
    const base = showAll ? allCandidates : allCandidates.filter((x) => x.count >= 3)
    if (!needle) return base
    return base.filter((x) => `${x.cognome} ${x.nome} ${x.email}`.toLowerCase().includes(needle))
  }, [allCandidates, showAll, q])

  const selected = useMemo(() => {
    if (!selectedKey) return null
    const s = allCandidates.find((x) => x.key === selectedKey) ?? null
    if (!s) return null
    if ((s.email ?? "").trim().toLowerCase() !== testEmail) return s
    return { ...s, cognome: "test", nome: "prova" }
  }, [allCandidates, selectedKey])

  const selectedBlock = useMemo(() => {
    const e = String(selected?.email ?? "").trim().toLowerCase()
    if (!e) return null
    return blockedByEmail.get(e) ?? null
  }, [blockedByEmail, selected?.email])

  const missedForSelected = useMemo(() => {
    if (!selected) return []
    const all = rangeQ.data?.rows ?? []
    const out: { day: string; servizio: string; oraInizio?: string; oraFine?: string }[] = []
    const nowMs = Date.now()
    for (const p of all) {
      if (p.inAttesa) continue
      const key = participantStableKey(p, 0)
      if (key !== selected.key) continue
      const w = getLessonWindow(p)
      // Non mostrare/contare lezioni future (anche se oggi più tardi).
      if (w.start && w.start.getTime() > nowMs) continue
      const day = w.start ? isoDayUtc(w.start) : ""
      if (!day) continue
      const gk = groupKeyForRow(p)
      const pk = participantStableKey(p, 0)
      const appello = appelloMergedForDay(day)
      const accIdx = byDay.get(day) ?? new Map()
      const presenteAccessi = isPresentByAccess(accIdx, p, day).present
      const kStable = `${gk}::${pk}`
      const kLegacy = `${gk}::${legacyParticipantKey(p, 0)}`
      let presenteAppello: boolean | undefined = undefined
      if (Object.prototype.hasOwnProperty.call(appello, kStable)) presenteAppello = appello[kStable]
      else if (Object.prototype.hasOwnProperty.call(appello, kLegacy)) presenteAppello = appello[kLegacy]
      if ((presenteAppello ?? presenteAccessi) as boolean) continue
      out.push({ day, servizio: getCorsoTitolo(p), oraInizio: (p.oraInizio ?? "").trim() || undefined, oraFine: (p.oraFine ?? "").trim() || undefined })
    }
    out.sort((a, b) => a.day.localeCompare(b.day) || (a.oraInizio ?? "").localeCompare(b.oraInizio ?? "") || a.servizio.localeCompare(b.servizio))
    return out
  }, [selected, rangeQ.data, byDay, gestioneRangeQ.data])

  const notifyBlockMutation = useMutation({
    mutationFn: async (input: { email: string; monthKey: string; count: number }) => {
      if (!canManageNoShow) throw new Error("Permessi insufficienti")
      const subject = "Sospensione temporanea delle prenotazioni"
      const text =
        `Gentile socio,\n\n` +
        `facendo seguito ai nostri precedenti avvisi, ti informiamo che nel mese corrente sono state rilevate oltre 3 assenze senza alcuna cancellazione o preavviso.\n\n` +
        `Come previsto dal regolamento interno, a causa del numero di assenze accumulate, la tua possibilità di prenotare i corsi è sospesa per i prossimi 3 giorni.\n\n` +
        `Ti ricordiamo che la cancellazione tempestiva (tramite APP o segreteria) è fondamentale per permettere ai soci in lista d'attesa di occupare il posto rimasto libero.\n\n` +
        `La funzionalità di prenotazione si riattiverà automaticamente al termine della sospensione. Se ritieni ci sia un errore o per problemi tecnici, puoi rispondere a questa email o chiamarci al numero 0573 572649.\n\n` +
        `Cordiali saluti,\n` +
        `La Segreteria`
      const absences = missedForSelected.map((m) => ({
        day: m.day,
        servizio: m.servizio,
        oraInizio: m.oraInizio,
        oraFine: m.oraFine,
      }))
      const idUtente = selected?.idUtente
      return prenotazioniApi.notifyAndBlockNoShow({
        email: input.email,
        idUtente,
        subject,
        text,
        monthKey: input.monthKey,
        count: input.count,
        blockDays: 3,
        absences,
      })
    },
    onSuccess: async () => {
      await blocksQ.refetch()
      void queryClient.invalidateQueries({ queryKey: ["prenotazioni-corsi-range"] })
    },
  })

  const notifyOnlyMutation = useMutation({
    mutationFn: async (input: { email: string; monthKey: string; count: number }) => {
      if (!canManageNoShow) throw new Error("Permessi insufficienti")
      const subject = "Importante: Gestione delle tue prenotazioni"
      const text =
        `Gentile socio,\n\n` +
        `Abbiamo rilevato che nel mese corrente sono presenti diverse prenotazioni (3 o più) a cui non è seguita la tua partecipazione.\n\n` +
        `Ti chiediamo gentilmente di cancellare la prenotazione tramite APP o in caso di impossibilità di avvisare sempre la segreteria: questo permette ad altri soci in lista d'attesa di partecipare alle lezioni.\n\n` +
        `Nota bene: questa comunicazione funge da preavviso. A partire dal prossimo mese, il raggiungimento di 3 assenze non comunicate comporterà il blocco automatico delle prenotazioni per 3 giorni.\n\n` +
        `Per qualsiasi chiarimento o per segnalarci eventuali problemi tecnici, puoi rispondere a questa email o chiamarci al numero 0573 572649.\n\n` +
        `Certi della tua collaborazione, ti auguriamo una buona giornata.\n` +
        `La Segreteria`
      const absences = missedForSelected.map((m) => ({
        day: m.day,
        servizio: m.servizio,
        oraInizio: m.oraInizio,
        oraFine: m.oraFine,
      }))
      return prenotazioniApi.notifyNoShow({ email: input.email, subject, text, absences })
    },
  })

  const unblockMutation = useMutation({
    mutationFn: async (email: string) => {
      if (!canManageNoShow) throw new Error("Permessi insufficienti")
      const idUtente = selected?.idUtente
      return prenotazioniApi.unblockNoShow({ email, idUtente })
    },
    onSuccess: async () => {
      await blocksQ.refetch()
      if (selected?.email) {
        const subject = "Account ripristinato: puoi tornare a prenotare i tuoi corsi!"
        const text =
          `Gentile socio,\n` +
          `ti informiamo che il periodo di sospensione è terminato e la tua utenza è stata nuovamente abilitata alla prenotazione delle lezioni.\n` +
          `Puoi tornare sin da ora a riservare il tuo posto tramite l'APP o i soliti canali. Ti chiediamo gentilmente, per il futuro, di ricordarti di cancellare le prenotazioni a cui non potrai partecipare, così da aiutarci a garantire il posto a tutti gli atleti.\n` +
          `Per qualsiasi necessità o informazione, la segreteria è a tua disposizione al numero 0573 572649 o rispondendo a questa email.\n` +
          `Ti aspettiamo in palestra!\n` +
          `La Segreteria`
        void prenotazioniApi.notifyNoShow({ email: selected.email, subject, text, absences: [] })
      }
    },
  })

  if (!canManageNoShow) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center p-6">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center">
          <h2 className="text-lg font-semibold text-zinc-200">Assenze (mese)</h2>
          <p className="mt-2 text-sm text-zinc-500">Permessi insufficienti.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="p-4 sm:p-6">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-zinc-100">Assenze (mese)</div>
            <div className="mt-0.5 text-xs text-zinc-500">
              Regola: conta prenotazioni senza entrata nel giorno (o appello). Assente solo se si vede uscita prima dell’inizio e nessuna entrata dopo.
              Soglia: 3 nel mese.
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-2 text-xs text-zinc-500">
              <input
                type="checkbox"
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
                className="h-4 w-4 rounded border border-zinc-600 bg-zinc-950/30"
              />
              Mostra anche &lt;3
            </label>
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Cerca nome/email…"
              className="w-44 rounded-lg border border-zinc-700 bg-zinc-950/30 px-3 py-2 text-xs text-zinc-200 placeholder:text-zinc-600"
            />
            <label className="text-xs text-zinc-500">Mese</label>
            <input
              type="date"
              value={dayInMonth}
              onChange={(e) => setDayInMonth(e.target.value)}
              className="rounded-lg border border-zinc-700 bg-zinc-950/30 px-3 py-2 text-xs text-zinc-200"
            />
          </div>
        </div>

        {rangeQ.isError || accessiRangeQ.isError ? (
          <p className="mt-2 text-sm text-red-400">
            Errore analisi: {String(((rangeQ.error as Error) ?? (accessiRangeQ.error as Error))?.message ?? "Errore")}
          </p>
        ) : null}

        <div className="mt-4 grid gap-4 lg:grid-cols-3">
          <div className="lg:col-span-2">
            {!rangeQ.data || rangeQ.isFetching || accessiRangeQ.isFetching ? (
              <p className="text-sm text-zinc-500">Analisi in corso…</p>
            ) : noShowCandidates.length === 0 ? (
              <p className="text-sm text-zinc-500">
                {showAll ? "Nessun cliente trovato per il filtro." : "Nessun cliente con 3+ no-show nel mese selezionato."}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-zinc-800 bg-zinc-950/40">
                      <th className="px-3 py-2 text-xs font-medium text-zinc-400">Cognome</th>
                      <th className="px-3 py-2 text-xs font-medium text-zinc-400">Nome</th>
                      <th className="px-3 py-2 text-xs font-medium text-zinc-400">Email</th>
                      <th className="px-3 py-2 text-xs font-medium text-zinc-400">Assenze</th>
                    </tr>
                  </thead>
                  <tbody>
                    {noShowCandidates.map((x) => {
                      const active = selectedKey === x.key
                      const isBlocked = !!(x.email ? blockedByEmail.get(String(x.email ?? "").trim().toLowerCase()) : null)
                      return (
                        <tr
                          key={x.key}
                          className={`border-b border-zinc-800/50 last:border-0 ${active ? "bg-amber-500/10" : "hover:bg-zinc-800/20"} cursor-pointer`}
                          onClick={() => setSelectedKey(x.key)}
                          title={isBlocked ? "Già bloccato" : "Apri dettaglio"}
                        >
                          <td className="px-3 py-2 text-zinc-200">{x.cognome || "—"}</td>
                          <td className="px-3 py-2 text-zinc-200">{x.nome || "—"}</td>
                          <td className="px-3 py-2 font-mono text-xs text-zinc-200">{x.email || "—"}</td>
                          <td className="px-3 py-2 text-zinc-200">{x.count}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-zinc-800 bg-zinc-950/30 p-3">
            {!selected ? (
              <div className="text-sm text-zinc-500">Seleziona un cliente per vedere i corsi non usufruiti.</div>
            ) : (
              <div className="flex flex-col gap-3">
                <div>
                  <div className="text-sm font-semibold text-zinc-100">
                    {`${selected.cognome ?? ""} ${selected.nome ?? ""}`.trim() || "Cliente"}
                  </div>
                  <div className="text-xs text-zinc-500">
                    {selected.email ? <span className="font-mono">{selected.email}</span> : "Email non disponibile"}
                    {selected.idUtente ? (
                      <>
                        <span className="mx-2 text-zinc-700">·</span>
                        ID: <span className="font-mono text-zinc-200">{selected.idUtente}</span>
                      </>
                    ) : null}
                    <span className="mx-2 text-zinc-700">·</span>
                    {selected.count} assenze ({selected.monthKey})
                  </div>
                </div>

                {selectedBlock ? (
                  <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-2 text-xs text-zinc-300">
                    <div className="font-medium text-zinc-200">Blocco prenotazioni</div>
                    <div className="mt-0.5 text-zinc-500">
                      Fino al: <span className="font-mono text-zinc-200">{selectedBlock.until ?? "—"}</span>
                    </div>
                  </div>
                ) : null}

                <div className="max-h-[40vh] overflow-auto rounded-lg border border-zinc-800">
                  {missedForSelected.length === 0 ? (
                    <div className="p-3 text-sm text-zinc-500">Nessun dettaglio trovato.</div>
                  ) : (
                    <ul className="divide-y divide-zinc-800 text-sm">
                      {missedForSelected.map((m, i) => (
                        <li key={`${m.day}-${m.servizio}-${i}`} className="p-3">
                          <div className="font-medium text-zinc-100">{m.servizio}</div>
                          <div className="text-xs text-zinc-500">
                            {fmtDateIt(m.day)}
                            {m.oraInizio ? ` · ${fmtTimeDot(m.oraInizio)}` : ""}
                            {m.oraFine ? `–${fmtTimeDot(m.oraFine)}` : ""}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-2">
                  <button
                    type="button"
                    disabled={!selected.email || notifyOnlyMutation.isPending}
                    onClick={() => selected.email && notifyOnlyMutation.mutate({ email: selected.email, monthKey: selected.monthKey, count: selected.count })}
                    className="rounded-lg border border-zinc-700 bg-zinc-950/30 px-3 py-2 text-xs font-medium text-zinc-200 disabled:opacity-50"
                    title={!selected.email ? "Email mancante" : "Invia solo email"}
                  >
                    {notifyOnlyMutation.isPending ? "Invio…" : "Invia mail"}
                  </button>

                  <button
                    type="button"
                    disabled={!selected.email || notifyBlockMutation.isPending || !!selectedBlock}
                    onClick={() => selected.email && notifyBlockMutation.mutate({ email: selected.email, monthKey: selected.monthKey, count: selected.count })}
                    className="rounded-lg border border-amber-700/60 bg-amber-950/20 px-3 py-2 text-xs font-medium text-amber-200 disabled:opacity-50"
                    title={!selected.email ? "Email mancante" : selectedBlock ? "Già bloccato" : "Invia email e blocca per 3 giorni"}
                  >
                    {!!selectedBlock ? "Bloccato" : notifyBlockMutation.isPending ? "Invio…" : "Invia mail + blocca"}
                  </button>
                </div>
                {notifyBlockMutation.isSuccess ? (
                  <div className="text-xs text-zinc-500">
                    Gestionale:{" "}
                    {notifyBlockMutation.data?.gestionale?.ok
                      ? `OK (rows=${notifyBlockMutation.data?.gestionale?.rowsAffected ?? 0})`
                      : `KO (${notifyBlockMutation.data?.gestionale?.message ?? "errore"})`}
                  </div>
                ) : null}

                {selected.email && !!selectedBlock ? (
                  <button
                    type="button"
                    disabled={unblockMutation.isPending}
                    onClick={() => unblockMutation.mutate(selected.email!.trim().toLowerCase())}
                    className="rounded-lg border border-zinc-700 bg-zinc-950/30 px-3 py-2 text-xs font-medium text-zinc-200 disabled:opacity-50"
                    title="Sblocca prenotazioni (gestionale) e rimuovi blocco locale"
                  >
                    {unblockMutation.isPending ? "Sblocco…" : "Sblocca"}
                  </button>
                ) : null}
                {unblockMutation.isSuccess ? (
                  <div className="text-xs text-zinc-500">
                    Sblocco gestionale:{" "}
                    {unblockMutation.data?.gestionale?.ok
                      ? `OK (rows=${unblockMutation.data?.gestionale?.rowsAffected ?? 0})`
                      : `KO (${unblockMutation.data?.gestionale?.message ?? "errore"})`}
                  </div>
                ) : null}
                {unblockMutation.isError ? (
                  <div className="text-xs text-red-400">Errore sblocco: {String((unblockMutation.error as Error)?.message ?? "Errore")}</div>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
