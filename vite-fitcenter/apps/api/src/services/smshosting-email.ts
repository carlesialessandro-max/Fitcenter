import crypto from "crypto"
import fs from "fs"
import path from "path"
import type { Request, Response } from "express"
import { CAMPAGNE_FROM, campagneTestoHtml, publicSiteUrl } from "../lib/mail-campagne.js"
import { getDataDir } from "../store/persist.js"

const API_BASE = "https://api.smshosting.it/rest/api"
const TEMPLATE_TITLE = "FitCenter CRM"
const TEMPLATE_SEND_TITLE = "FitCenter CRM invio"
const TEMPLATE_SETUP_MSG =
  "Manca il modello SMSHosting «FitCenter CRM». In Campagne → Modelli email apri FitCenter CRM → Carica codice HTML e carica fitcenter-crm-template.html."
const TEMPLATE_TEXT_MSG =
  "SMSHosting non ha salvato il testo nel modello. L'API /email/send non accetta un corpo libero: senza questo salvataggio la mail resterebbe un'immagine. Nessun invio."
const CURRENT_EMAIL_JSON = "email-current.json"
const CHUNK = 50
const LOCANDINE_DIR = "campagne-locandine"
const FILE_OK = /^[a-zA-Z0-9_-]+\.(jpe?g|png|webp|gif)$/i
const LANDING_ID_OK = /^[a-f0-9]{24}$/i

function plainErrorText(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function env(k: string): string | undefined {
  const v = process.env[k]
  if (!v) return undefined
  let t = v.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1).trim()
  }
  return t || undefined
}

function looksLikePlaceholderCredential(v: string): boolean {
  return /la_tua|your_|esempio|example|placeholder|xxx+|AUTH_KEY|AUTH_SECRET|inserisci|changeme/i.test(v)
}

function smshostingCredentials(): { user: string; pass: string } | null {
  const user = env("SMSHOSTING_AUTH_KEY") ?? env("SMSHOSTING_USER")
  const pass = env("SMSHOSTING_AUTH_SECRET") ?? env("SMSHOSTING_PASSWORD")
  if (!user || !pass) return null
  if (looksLikePlaceholderCredential(user) || looksLikePlaceholderCredential(pass)) return null
  return { user, pass }
}

export function isSmshostingEmailConfigured(): boolean {
  return smshostingCredentials() !== null
}

export function describeSmshostingEmailError(
  status: number,
  json: Record<string, unknown> | null,
  body: string,
): string {
  const code = String(json?.errorMsg ?? json?.error ?? json?.message ?? "").toUpperCase()
  const raw = `${code} ${body}`.toUpperCase()
  if (
    status === 401 ||
    code.includes("BAD_CREDENTIALS") ||
    raw.includes("401") ||
    raw.includes("UNAUTHORIZED")
  ) {
    return "SMSHosting ha rifiutato le API Email (401). In cloud.smshosting.it apri Sviluppatori → Gestione API REST: controlla AUTH_KEY e AUTH_SECRET e verifica che le API Email siano abilitate (oltre agli SMS)."
  }
  if (code.includes("BAD_TEMPLATEID") || raw.includes("BAD_TEMPLATEID")) {
    return TEMPLATE_SETUP_MSG
  }
  if (status === 429 || raw.includes("TOO MANY REQUESTS") || raw.includes("429")) {
    return "SMSHosting ha limitato le richieste (429). Aspetta 2 minuti e rifai Invia prova, senza cliccare più volte."
  }
  const msg = plainErrorText(String(json?.errorMsg ?? json?.message ?? body ?? ""))
  if (msg) return msg.slice(0, 280)
  return `SMSHosting email HTTP ${status}`
}

type EmailProbe = { ok: boolean; status: number; detail: string; at: number }
let emailProbeCache: EmailProbe | null = null

/** Le API SMS possono funzionare anche se le API Email non sono abilitate. */
export async function probeSmshostingEmailApi(): Promise<EmailProbe> {
  if (emailProbeCache && Date.now() - emailProbeCache.at < 60_000) return emailProbeCache
  if (!isSmshostingEmailConfigured()) {
    const miss: EmailProbe = {
      ok: false,
      status: 0,
      detail: "SMSHosting non configurato (SMSHOSTING_USER / SMSHOSTING_PASSWORD)",
      at: Date.now(),
    }
    emailProbeCache = miss
    return miss
  }
  const listed = await smshForm("/email/template/list", "GET", { offset: "0", limit: "1" })
  const detail = describeSmshostingEmailError(listed.status, listed.json, listed.body)
  const apiUp = listed.ok || listed.status === 404
  const probe: EmailProbe = {
    ok: apiUp,
    status: listed.status,
    detail: apiUp ? "ok" : detail,
    at: Date.now(),
  }
  console.log("[EMAIL][SMSHOSTING-PROBE]", probe.ok, probe.status, listed.ok ? "ok" : detail.slice(0, 160))
  emailProbeCache = probe
  return probe
}

function locandineDir(): string {
  const dir = path.join(getDataDir(), LOCANDINE_DIR)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

function persistLocandina(input: {
  buffer: Buffer
  contentType: string
  href?: string
  req?: Request
}): { id: string; file: string; imageUrl: string; landingUrl: string } {
  const ext =
    input.contentType === "image/png"
      ? ".png"
      : input.contentType === "image/webp"
        ? ".webp"
        : input.contentType === "image/gif"
          ? ".gif"
          : ".jpg"
  const id = crypto.randomBytes(12).toString("hex")
  const file = `${id}${ext}`
  const dir = locandineDir()
  fs.writeFileSync(path.join(dir, file), input.buffer)
  const href = String(input.href ?? "").trim() || null
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ file, href }))
  const base = publicSiteUrl(input.req)
  return {
    id,
    file,
    imageUrl: `${base}/api/campagne-locandine/${file}`,
    landingUrl: `${base}/l/${id}`,
  }
}

export function saveCampagnaLocandina(input: {
  buffer: Buffer
  contentType: string
  filename?: string
  href?: string
  req?: Request
}): string {
  return persistLocandina(input).imageUrl
}

export function saveCampagnaLanding(input: {
  buffer: Buffer
  contentType: string
  filename?: string
  href?: string
  req?: Request
}): { id: string; imageUrl: string; landingUrl: string } {
  const saved = persistLocandina(input)
  return { id: saved.id, imageUrl: saved.imageUrl, landingUrl: saved.landingUrl }
}

export function serveCampagnaLanding(req: Request, res: Response) {
  const id = String(req.params.id ?? "").trim().toLowerCase()
  if (!LANDING_ID_OK.test(id)) {
    res.status(404).json({ message: "Landing non trovata" })
    return
  }
  const abs = path.join(locandineDir(), `${id}.json`)
  if (!fs.existsSync(abs)) {
    res.status(404).json({ message: "Landing non trovata" })
    return
  }
  let meta: { file?: string; href?: string | null } = {}
  try {
    meta = JSON.parse(fs.readFileSync(abs, "utf8")) as { file?: string; href?: string | null }
  } catch {
    res.status(404).json({ message: "Landing non trovata" })
    return
  }
  const file = String(meta.file ?? "").trim()
  if (!FILE_OK.test(file) || !fs.existsSync(path.join(locandineDir(), file))) {
    res.status(404).json({ message: "Landing non trovata" })
    return
  }
  const href = String(meta.href ?? "").trim()
  res.setHeader("Cache-Control", "public, max-age=3600")
  res.json({
    id,
    imageUrl: `${publicSiteUrl(req)}/api/campagne-locandine/${file}`,
    href: href || null,
  })
}

export function serveCampagnaLocandina(req: Request, res: Response) {
  const file = String(req.params.file ?? "").trim()
  if (!FILE_OK.test(file)) {
    res.status(404).end()
    return
  }
  const abs = path.join(locandineDir(), file)
  if (!fs.existsSync(abs)) {
    res.status(404).end()
    return
  }
  res.setHeader("Cache-Control", "public, max-age=86400")
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin")
  res.sendFile(abs)
}

type CurrentEmail = {
  subject: string
  text: string
  html: string
  href?: string | null
  imageFile?: string | null
}

function readCurrentEmail(): CurrentEmail | null {
  const abs = path.join(locandineDir(), CURRENT_EMAIL_JSON)
  if (!fs.existsSync(abs)) return null
  try {
    return JSON.parse(fs.readFileSync(abs, "utf8")) as CurrentEmail
  } catch {
    return null
  }
}

export function saveCampagnaEmailCurrent(input: {
  subject: string
  text: string
  html: string
  imageUrl?: string | null
  href?: string | null
}) {
  const dir = locandineDir()
  const url = String(input.imageUrl ?? "")
  const m = url.match(/\/api\/campagne-locandine\/([a-zA-Z0-9_-]+\.(?:jpe?g|png|webp|gif))/i)
  const imageFile = m && FILE_OK.test(m[1]) ? m[1] : null
  fs.writeFileSync(
    path.join(dir, CURRENT_EMAIL_JSON),
    JSON.stringify({
      subject: input.subject,
      text: input.text,
      html: input.html,
      href: input.href ?? null,
      imageFile,
      at: Date.now(),
    }),
  )
}

/** Pagina pubblica con locandina + testo della campagna appena inviata. */
export function serveCampagnaEmailPage(_req: Request, res: Response) {
  const cur = readCurrentEmail()
  if (!cur?.html) {
    res.status(404).type("html").send("<!doctype html><p>Nessun messaggio.</p>")
    return
  }
  const inner = /<html[\s>]/i.test(cur.html)
    ? cur.html
    : `<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>H2Sport</title></head><body style="margin:0;padding:16px;background:#fff;max-width:480px;">${cur.html}</body></html>`
  res.setHeader("Cache-Control", "no-store")
  res.type("html").send(inner)
}

/** GIF 1x1 trasparente: senza locandina Gmail non deve mostrare l’icona immagine rotta. */
const PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")

export function serveCampagnaEmailLocandina(req: Request, res: Response) {
  const cur = readCurrentEmail()
  const file = String(cur?.imageFile ?? "").trim()
  const abs = FILE_OK.test(file) ? path.join(locandineDir(), file) : ""
  if (abs && fs.existsSync(abs)) {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin")
    res.sendFile(abs)
    return
  }
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin")
  res.type("gif").send(PIXEL_GIF)
}

async function smshForm(
  pathRel: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  params?: Record<string, string>,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null; body: string }> {
  const creds = smshostingCredentials()
  if (!creds) return { ok: false, status: 0, json: null, body: "credenziali_mancanti" }
  const auth = Buffer.from(`${creds.user}:${creds.pass}`).toString("base64")
  const qs = params ? `?${new URLSearchParams(params).toString()}` : ""
  const url = method === "GET" || method === "DELETE" ? `${API_BASE}${pathRel}${qs}` : `${API_BASE}${pathRel}`
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
      ...(method === "GET" || method === "DELETE" ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
    },
    body: method === "GET" || method === "DELETE" ? undefined : new URLSearchParams(params ?? {}).toString(),
    signal: AbortSignal.timeout(60_000),
  })
  const body = await res.text().catch(() => "")
  let json: Record<string, unknown> | null = null
  try {
    json = body ? (JSON.parse(body) as Record<string, unknown>) : null
  } catch {
    json = null
  }
  return { ok: res.ok, status: res.status, json, body }
}

async function smshMultipart(
  pathRel: string,
  method: "POST" | "PUT",
  fields: Record<string, string>,
  file: { field: string; filename: string; html: string; type: string },
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null; body: string }> {
  const creds = smshostingCredentials()
  if (!creds) return { ok: false, status: 0, json: null, body: "credenziali_mancanti" }
  const auth = Buffer.from(`${creds.user}:${creds.pass}`).toString("base64")
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  form.append(file.field, new Blob([file.html], { type: file.type }), file.filename)
  const res = await fetch(`${API_BASE}${pathRel}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
    body: form,
    signal: AbortSignal.timeout(60_000),
  })
  const body = await res.text().catch(() => "")
  let json: Record<string, unknown> | null = null
  try {
    json = body ? (JSON.parse(body) as Record<string, unknown>) : null
  } catch {
    json = null
  }
  return { ok: res.ok, status: res.status, json, body }
}

function asTemplateDocument(inner: string): string {
  if (/<html[\s>]/i.test(inner)) return inner
  return `<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>H2Sport</title></head><body style="margin:0;padding:16px;background:#fff;">${inner}</body></html>`
}

function campaignToken(subject: string, text: string): string {
  return `fc${crypto.createHash("sha1").update(`${subject}\n${text}`).digest("hex").slice(0, 16)}`
}

/**
 * /email/send non ha un corpo: spedisce l'HTML del modello.
 * I segnaposto {{{ }}} restano letterali, quindi il testo va scritto nel modello prima dell'invio.
 * Una sola scrittura, poi GET: se il testo non c'è, non si invia (altrimenti parte l'immagine vecchia).
 */
function visibleSnippet(text: string): string {
  const line = text.replace(/\s+/g, " ").replace(/[&<>"']/g, "").trim()
  return line.length >= 12 ? line.slice(0, 48) : ""
}

async function publishCampaignHtml(
  templateId: string,
  html: string,
  token: string,
  snippet: string,
): Promise<{ ok: boolean; detail: string }> {
  const doc = asTemplateDocument(html.includes(token) ? html : `<!--${token}-->${html}`)
  const fields = {
    contentType: "HTML",
    html: doc,
    id: templateId,
  }
  const file = {
    field: "file",
    filename: "fitcenter-crm.html",
    html: doc,
    type: "text/html",
  }
  const pathRel = `/email/template/${encodeURIComponent(templateId)}`
  const put = await smshMultipart(pathRel, "PUT", fields, file)
  console.log("[EMAIL][SMSHOSTING] publish", put.status, put.body.slice(0, 140))
  if (put.status === 429 || put.status === 401) {
    return { ok: false, detail: describeSmshostingEmailError(put.status, put.json, put.body) }
  }
  const saved = (raw: string) => raw.includes(token) || (snippet.length >= 12 && raw.includes(snippet))
  let got = await smshForm(pathRel, "GET")
  if (saved(got.body)) return { ok: true, detail: "ok" }
  const form = await smshForm(pathRel, "PUT", fields)
  console.log("[EMAIL][SMSHOSTING] publish form", form.status, form.body.slice(0, 140))
  if (form.status === 429 || form.status === 401) {
    return { ok: false, detail: describeSmshostingEmailError(form.status, form.json, form.body) }
  }
  got = await smshForm(pathRel, "GET")
  if (saved(got.body)) return { ok: true, detail: "ok" }
  console.log("[EMAIL][SMSHOSTING] publish non confermato", got.status, got.body.slice(0, 180))
  return { ok: false, detail: TEMPLATE_TEXT_MSG }
}

type BlacklistAddStyle = { path: string; key: "emails" | "email" }
let cachedBlacklistAdd: BlacklistAddStyle | null = null
let cachedBlacklistDel: { path: string; byQuery: boolean } | null = null
let blacklistProbeLogged = false

function uniqueEmails(raw: string[]): string[] {
  return [...new Set(raw.map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@")))]
}

function blacklistAccepted(status: number): boolean {
  return status === 200 || status === 201 || status === 204
}

const BLACKLIST_ADD_TRIES: BlacklistAddStyle[] = [
  { path: "/email/blacklist", key: "emails" },
  { path: "/email/blacklist", key: "email" },
  { path: "/email/unsubscribed", key: "emails" },
  { path: "/email/unsubscribed", key: "email" },
  { path: "/blacklist/email", key: "emails" },
]

/** Inserisce gli indirizzi nella blacklist email SMSHosting (oltre a quella FitCenter). */
export async function addSmshostingEmailBlacklist(emails: string[]): Promise<{ ok: boolean; detail?: string }> {
  const list = uniqueEmails(emails)
  if (!list.length) return { ok: true }
  if (!isSmshostingEmailConfigured()) return { ok: false, detail: "SMSHosting non configurato" }
  try {
    const styles = cachedBlacklistAdd ? [cachedBlacklistAdd, ...BLACKLIST_ADD_TRIES] : BLACKLIST_ADD_TRIES
    const seen = new Set<string>()
    let last = ""
    let working: BlacklistAddStyle | null = cachedBlacklistAdd
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100)
      let partOk = false
      const order = working ? [working, ...BLACKLIST_ADD_TRIES] : styles
      for (const style of order) {
        const id = `${style.path}:${style.key}`
        if (seen.has(id) && style !== working) continue
        seen.add(id)
        const params: Record<string, string> =
          style.key === "emails" ? { emails: part.join("\n") } : { email: part.join(",") }
        const out = await smshForm(style.path, "POST", params)
        last = `${out.status} ${out.body.slice(0, 120)}`
        if (blacklistAccepted(out.status)) {
          working = style
          cachedBlacklistAdd = style
          partOk = true
          if (!blacklistProbeLogged) {
            console.log("[EMAIL][SMSHOSTING-BLACKLIST] add ok", style.path, style.key, part.length)
            blacklistProbeLogged = true
          }
          break
        }
        if (out.status === 401) {
          return { ok: false, detail: describeSmshostingEmailError(out.status, out.json, out.body) }
        }
      }
      if (!partOk) {
        console.log("[EMAIL][SMSHOSTING-BLACKLIST] add fallito", part[0], last.slice(0, 160))
        return { ok: false, detail: last.slice(0, 180) }
      }
    }
    return { ok: true }
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    console.log("[EMAIL][SMSHOSTING-BLACKLIST] add errore", msg.slice(0, 160))
    return { ok: false, detail: msg.slice(0, 180) }
  }
}

/** Toglie un indirizzo dalla blacklist email SMSHosting (Riabilita in Log invii). */
export async function removeSmshostingEmailBlacklist(email: string): Promise<{ ok: boolean; detail?: string }> {
  const dest = email.trim().toLowerCase()
  if (!dest.includes("@")) return { ok: false, detail: "email non valida" }
  if (!isSmshostingEmailConfigured()) return { ok: false, detail: "SMSHosting non configurato" }
  try {
    const tries: { path: string; byQuery: boolean }[] = cachedBlacklistDel
      ? [cachedBlacklistDel]
      : [
          { path: "/email/blacklist", byQuery: true },
          { path: `/email/blacklist/${encodeURIComponent(dest)}`, byQuery: false },
          { path: "/email/unsubscribed", byQuery: true },
          { path: "/blacklist/email", byQuery: true },
        ]
    let last = ""
    for (const style of tries) {
      const out = await smshForm(style.path, "DELETE", style.byQuery ? { email: dest } : undefined)
      last = `${out.status} ${out.body.slice(0, 80)}`
      if (blacklistAccepted(out.status)) {
        cachedBlacklistDel = style
        return { ok: true }
      }
    }
    console.log("[EMAIL][SMSHOSTING-BLACKLIST] remove fallito", dest, last.slice(0, 160))
    return { ok: false, detail: last.slice(0, 180) }
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    console.log("[EMAIL][SMSHOSTING-BLACKLIST] remove errore", msg.slice(0, 160))
    return { ok: false, detail: msg.slice(0, 180) }
  }
}

function isSmshostingBlacklistStatus(status: string, detail: string): boolean {
  const raw = `${status} ${detail}`.toUpperCase()
  return raw.includes("BLACKLIST") || raw.includes("UNSUBSCRIB") || raw.includes("DISISCRIT")
}

type TemplateRow = { id: string; title: string }

/** SMSHosting templateId è un intero. ID non numerici (create API finta) danno BAD_TEMPLATEID. */
function numericTemplateId(v: unknown): string {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return String(Math.trunc(v))
  const s = String(v ?? "").trim()
  return /^\d+$/.test(s) ? s : ""
}

function asTemplates(raw: Record<string, unknown> | null): TemplateRow[] {
  if (!raw) return []
  const nested = (raw.emailTemplatesResult as Record<string, unknown> | undefined)?.templates
  const list = Array.isArray(raw.templates) ? raw.templates : Array.isArray(nested) ? nested : []
  const out: TemplateRow[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const o = item as Record<string, unknown>
    const id = numericTemplateId(o.id ?? o.templateId)
    const title = String(o.title ?? o.name ?? "").trim()
    if (id) out.push({ id, title })
  }
  return out
}

let cachedTemplates: { rows: TemplateRow[]; at: number } | null = null

async function listEmailTemplates(): Promise<TemplateRow[]> {
  if (cachedTemplates && Date.now() - cachedTemplates.at < 10 * 60_000) return cachedTemplates.rows
  const listed = await smshForm("/email/template/list", "GET", { offset: "0", limit: "50" })
  if (listed.status === 429) return cachedTemplates?.rows ?? []
  const rows = asTemplates(listed.json)
  if (rows.length) cachedTemplates = { rows, at: Date.now() }
  return rows
}

/** Una sola GET lista, in cache. Niente create/upload (causano 429). */
async function resolveSendTemplateId(): Promise<string | null> {
  const rows = await listEmailTemplates()
  const named =
    rows.find((t) => t.title.toLowerCase() === TEMPLATE_TITLE.toLowerCase()) ??
    rows.find((t) => t.title.toLowerCase() === TEMPLATE_SEND_TITLE.toLowerCase())
  return named?.id ?? null
}

function previewText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 90)
}

function sleepMs(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

export type CampagnaEmailDest = { sent: boolean; skipped?: boolean; nota: string }

export async function sendCampagnaEmails(input: {
  emails: string[]
  subject: string
  html: string
  text: string
  bodyText?: string
  imageUrl?: string | null
  linkUrl?: string | null
  unsubUrl?: string | null
}): Promise<{ results: Map<string, CampagnaEmailDest>; errors: string[] }> {
  const results = new Map<string, CampagnaEmailDest>()
  const errors: string[] = []
  const emails = [...new Set(input.emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]
  if (!emails.length) return { results, errors }
  if (!isSmshostingEmailConfigured()) {
    for (const e of emails) results.set(e, { sent: false, nota: "SMSHosting non configurato" })
    errors.push("SMSHosting non configurato (SMSHOSTING_USER / SMSHOSTING_PASSWORD)")
    return { results, errors }
  }

  const from = env("SMSHOSTING_EMAIL_FROM") ?? CAMPAGNE_FROM
  const fromName = env("SMSHOSTING_EMAIL_FROM_NAME") ?? "H2Sport"
  const sandbox = env("SMSHOSTING_EMAIL_SANDBOX") === "true"
  saveCampagnaEmailCurrent({
    subject: input.subject,
    text: input.bodyText ?? input.text,
    html: input.html,
    imageUrl: input.imageUrl,
    href: input.linkUrl,
  })
  const templateId = await resolveSendTemplateId()
  if (!templateId) {
    for (const e of emails) results.set(e, { sent: false, nota: TEMPLATE_SETUP_MSG })
    errors.push(TEMPLATE_SETUP_MSG)
    return { results, errors }
  }
  console.log("[EMAIL][SMSHOSTING] send templateId", templateId)

  const testoNow = String(input.bodyText ?? input.text ?? "").trim().replace(/\*\*/g, "")
  const token = campaignToken(input.subject, testoNow)
  const published = await publishCampaignHtml(templateId, input.html, token, visibleSnippet(testoNow))
  if (!published.ok) {
    for (const e of emails) results.set(e, { sent: false, nota: published.detail })
    errors.push(published.detail)
    return { results, errors }
  }

  const img = String(input.imageUrl ?? "").trim()
  const link = String(input.linkUrl ?? "").trim() || "https://h2sport.it"
  const unsub = String(input.unsubUrl ?? "").trim() || `${publicSiteUrl()}/disiscrizione`
  const testo = String(input.bodyText ?? input.text ?? "").trim().replace(/\*\*/g, "")
  const testoHtml = campagneTestoHtml(testo)

  for (let i = 0; i < emails.length; i += CHUNK) {
    const chunk = emails.slice(i, i + CHUNK)
    const toJson = JSON.stringify(
      chunk.map((to) => ({
        to,
        f_s_nome: testo,
        f_s_testo: testo,
        f_s_html: testoHtml,
        f_s_img: img,
        f_s_link: link,
        f_s_unsub: unsub,
        f_s_imgstyle: img ? "margin:0 0 20px;" : "display:none;margin:0;",
      })),
    )
    const params: Record<string, string> = {
      from,
      fromName,
      to: toJson,
      subject: input.subject,
      subjectPreviewText: previewText(testo || input.text),
      enableOpenTracking: "false",
      enableLinkTracking: "false",
      templateId,
      f_s_testo: testo,
      f_s_html: testoHtml,
      f_s_nome: testo,
      f_s_img: img,
      f_s_link: link,
      f_s_unsub: unsub,
    }
    if (sandbox) params.sandbox = "true"

    const out = await smshForm("/email/send", "POST", params)
    if (!out.ok) {
      const msg = describeSmshostingEmailError(out.status, out.json, out.body)
      console.log("[EMAIL][SMSHOSTING-ERROR]", out.status, msg.slice(0, 200), out.body.slice(0, 180))
      if (errors.length < 8) errors.push(msg)
      for (const e of chunk) results.set(e, { sent: false, nota: msg })
    } else {
      const inserted = Number(out.json?.emailInserted ?? 0)
      const rows = Array.isArray(out.json?.email) ? (out.json.email as Record<string, unknown>[]) : []
      const byTo = new Map<string, string>()
      for (const row of rows) {
        const to = String(row.to ?? "").trim().toLowerCase()
        const st = String(row.status ?? "").toUpperCase()
        if (to) byTo.set(to, st)
      }
      const detailByTo = new Map<string, string>()
      for (const row of rows) {
        const to = String(row.to ?? "").trim().toLowerCase()
        const det = String(row.statusDetail ?? row.detail ?? "").trim()
        if (to && det) detailByTo.set(to, det)
      }
      for (const e of chunk) {
        const st = byTo.get(e) ?? ""
        const det = detailByTo.get(e) ?? ""
        if (isSmshostingBlacklistStatus(st, det)) {
          results.set(e, { sent: false, skipped: true, nota: "Blacklist SMSHosting" })
        } else if (st === "NOT_INSERTED" || st === "ERROR") {
          results.set(e, { sent: false, nota: det || st })
        } else if (st === "INSERTED" || st === "SANDBOX" || inserted > 0 || out.ok) {
          results.set(e, { sent: true, nota: "SMSHosting ha accettato" })
        } else {
          results.set(e, { sent: false, nota: det || "not_inserted" })
        }
      }
    }
    if (i + CHUNK < emails.length) await sleepMs(800)
  }
  return { results, errors }
}
