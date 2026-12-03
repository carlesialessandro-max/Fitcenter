import crypto from "crypto"
import fs from "fs"
import path from "path"
import type { Request, Response } from "express"
import { CAMPAGNE_FROM, publicSiteUrl } from "../lib/mail-campagne.js"
import { getDataDir } from "../store/persist.js"

const API_BASE = "https://api.smshosting.it/rest/api"
const TEMPLATE_TITLE = "FitCenter CRM"
/** SMSHosting sostituisce ${f_s_...}, non {{{...}}} (quello arriva letterale in Gmail). */
const TEMPLATE_WRAPPER_HTML = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:600px;margin:0 auto;">
<p style="\${f_s_imgstyle}"><a href="\${f_s_link}" target="_blank" rel="noopener noreferrer"><img src="\${f_s_img}" alt="" width="560" style="max-width:100%;width:100%;height:auto;border:0;display:block;border-radius:8px;" /></a></p>
<div style="white-space:pre-wrap;">\${f_s_testo}</div>
<div style="margin-top:28px;padding-top:16px;border-top:1px solid #ddd;font-size:12px;line-height:1.45;color:#555;">
<p style="margin:0 0 10px;">Copyright © 2023 Aqua Sport SSD a.r.l. P.IVA 01850030477. Tutti i diritti riservati.</p>
<p style="margin:12px 0;"><a href="\${f_s_unsub}" style="color:#0b5cab;font-weight:bold;text-decoration:underline;">Annulla Iscrizione</a></p>
</div>
</div>`
const TEMPLATE_SETUP_MSG =
  "Manca il modello SMSHosting «FitCenter CRM». Carica il file fitcenter-crm-template.html (segnaposto ${f_s_testo}, non {{{f_s_testo}}})."
const CHUNK = 50
const LOCANDINE_DIR = "campagne-locandine"
const FILE_OK = /^[a-zA-Z0-9_-]+\.(jpe?g|png|webp|gif)$/i
const LANDING_ID_OK = /^[a-f0-9]{24}$/i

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
  const msg = String(json?.errorMsg ?? json?.message ?? body ?? "").trim()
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

async function listEmailTemplates(): Promise<TemplateRow[]> {
  const listed = await smshForm("/email/template/list", "GET", { offset: "0", limit: "50" })
  return asTemplates(listed.json)
}

async function findFitCenterTemplateId(): Promise<string | null> {
  const rows = await listEmailTemplates()
  const named = rows.find((t) => t.title.toLowerCase() === TEMPLATE_TITLE.toLowerCase())
  return named?.id ?? null
}

function asTemplateDocument(inner: string): string {
  if (/<html[\s>]/i.test(inner)) return inner
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:16px;background:#fff;">${inner}</body></html>`
}

function readTemplateHtml(json: Record<string, unknown> | null): string {
  if (!json) return ""
  const nested = (json.emailTemplate ?? json.template ?? json) as Record<string, unknown>
  return String(nested.html ?? nested.content ?? json.html ?? json.content ?? "")
}

/**
 * /email/send spedisce il HTML del modello in console.
 * Prima dell'invio ci scriviamo la campagna; i ${f_s_*} restano di riserva.
 */
async function ensureFitCenterTemplate(campaignHtml: string): Promise<string | null> {
  let id = await findFitCenterTemplateId()
  if (!id) {
    const created = await smshForm("/email/template", "POST", {
      title: TEMPLATE_TITLE,
      contentType: "HTML",
      html: TEMPLATE_WRAPPER_HTML,
    })
    console.log("[EMAIL][SMSHOSTING] create template", created.status, created.body.slice(0, 160))
    id = await findFitCenterTemplateId()
  }
  if (!id) return null
  const doc = asTemplateDocument(campaignHtml)
  const putOk = await pushTemplateHtml(id, doc)
  const stored = readTemplateHtml((await smshForm(`/email/template/${encodeURIComponent(id)}`, "GET")).json)
  const marker = campaignHtml.replace(/\s+/g, " ").trim().slice(40, 70)
  const storedOk = Boolean(marker) && stored.replace(/\s+/g, " ").includes(marker)
  console.log("[EMAIL][SMSHOSTING] template", id, "put", putOk, "storedLen", stored.length, "match", storedOk)
  return id
}

async function pushTemplateHtml(templateId: string, html: string): Promise<boolean> {
  const payload = { title: TEMPLATE_TITLE, name: TEMPLATE_TITLE, contentType: "HTML", html }
  const tries: { path: string; method: "PUT" | "POST"; params: Record<string, string> }[] = [
    { path: `/email/template/${encodeURIComponent(templateId)}`, method: "PUT", params: payload },
    { path: "/email/template", method: "POST", params: { ...payload, id: templateId } },
    { path: `/email/template/${encodeURIComponent(templateId)}`, method: "PUT", params: { ...payload, content: html } },
  ]
  for (const t of tries) {
    const out = await smshForm(t.path, t.method, t.params)
    if (out.ok || out.status === 204) return true
    console.log("[EMAIL][SMSHOSTING] push html", t.method, t.path, out.status, out.body.slice(0, 80))
  }
  return false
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
  const templateId = await ensureFitCenterTemplate(input.html)
  if (!templateId) {
    for (const e of emails) results.set(e, { sent: false, nota: TEMPLATE_SETUP_MSG })
    errors.push(TEMPLATE_SETUP_MSG)
    return { results, errors }
  }

  const img = String(input.imageUrl ?? "").trim()
  const link = String(input.linkUrl ?? "").trim() || "https://h2sport.it"
  const unsub = String(input.unsubUrl ?? "").trim() || `${publicSiteUrl()}/disiscrizione`
  const testo = String(input.bodyText ?? input.text ?? "").trim()

  for (let i = 0; i < emails.length; i += CHUNK) {
    const chunk = emails.slice(i, i + CHUNK)
    const toJson = JSON.stringify(
      chunk.map((to) => ({
        to,
        f_s_testo: testo,
        f_s_img: img || "https://crm.h2sport.it/favicon.ico",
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
      enableOpenTracking: "true",
      enableLinkTracking: "true",
      templateId,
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
    if (i + CHUNK < emails.length) await sleepMs(150)
  }
  return { results, errors }
}
