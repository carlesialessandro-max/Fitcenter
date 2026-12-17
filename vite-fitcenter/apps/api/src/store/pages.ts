import type { Role } from "../types/auth.js"

export type PageDef = { path: string; label: string; group: string }

/** Pagine selezionabili in gestione utenti (menu). */
export const PAGE_CATALOG: PageDef[] = [
  { path: "/", label: "Menu", group: "Vendite" },
  { path: "/dashboard", label: "Dashboard vendite", group: "Vendite" },
  { path: "/stampa-report", label: "Stampa report", group: "Vendite" },
  { path: "/referral", label: "Referral", group: "Vendite" },
  { path: "/convalide-consulenti", label: "Convalide", group: "Vendite" },
  { path: "/attivi-analisi", label: "Attivi", group: "Vendite" },
  { path: "/scaduti", label: "Scaduti / Ex", group: "Vendite" },
  { path: "/crm", label: "CRM vendita", group: "Vendite" },
  { path: "/crm/whatsapp-log", label: "Log WhatsApp", group: "Vendite" },
  { path: "/telefonate", label: "Telefonate", group: "Vendite" },
  { path: "/abbonamenti", label: "Abbonamenti in scadenza", group: "Vendite" },
  { path: "/andamento-vendite", label: "Andamento vendite", group: "Vendite" },
  { path: "/andamento-vendite-bambini", label: "Andamento vendite bambini", group: "Vendite" },
  { path: "/vendite-cross", label: "Cross", group: "Vendite" },
  { path: "/lezioni-private/richieste", label: "Richieste lezioni private", group: "Lezioni private" },
  { path: "/lezioni-private/calendario", label: "Calendario vasche", group: "Lezioni private" },
  { path: "/lezioni-private/istruttori", label: "Istruttori / regole", group: "Lezioni private" },
  { path: "/lezioni-private/abbonamenti", label: "Controllo abbonamenti", group: "Lezioni private" },
  { path: "/calendario", label: "Piano operativo", group: "Piano operativo" },
  { path: "/calendario/corsi", label: "Calendario corsi", group: "Piano operativo" },
  { path: "/calendario/personale", label: "Personale", group: "Piano operativo" },
  { path: "/calendario/campus", label: "Calendario campus", group: "Piano operativo" },
  { path: "/calendario/scuola-nuoto", label: "Calendario scuola nuoto", group: "Piano operativo" },
  { path: "/calendario/acquaticita", label: "Calendario acquaticità", group: "Piano operativo" },
  { path: "/calendario/spogliatoi", label: "Calendario spogliatoi", group: "Piano operativo" },
  { path: "/calendario/squadra", label: "Calendario squadra", group: "Piano operativo" },
  { path: "/calendario/pulizie", label: "Calendario pulizie", group: "Piano operativo" },
  { path: "/calendario/piscina", label: "Calendario bagnini", group: "Piano operativo" },
  { path: "/calendario/reception", label: "Calendario reception", group: "Piano operativo" },
  { path: "/calendario/sala-fitness", label: "Calendario sala fitness", group: "Piano operativo" },
  { path: "/corsi", label: "Corsi", group: "Corsi e piscina" },
  { path: "/corsi/presenze", label: "Presenze corsi", group: "Corsi e piscina" },
  { path: "/corsi/nuoto-libero", label: "Nuoto libero", group: "Corsi e piscina" },
  { path: "/corsi/assenze", label: "Assenze (mese)", group: "Corsi e piscina" },
  { path: "/incassi", label: "Incassi", group: "Altri" },
  { path: "/firme", label: "Firme", group: "Altri" },
  { path: "/firma-cassa", label: "Firma cassa", group: "Altri" },
  { path: "/scontrini", label: "Scontrini", group: "Altri" },
  { path: "/piscina", label: "Mappa piscina", group: "Altri" },
  { path: "/scuola-nuoto", label: "Scuola nuoto", group: "Altri" },
  { path: "/scuola-nuoto/note", label: "Archivio note scuola nuoto", group: "Altri" },
  { path: "/scuola-nuoto/rinnovi", label: "Rinnovi corsi scuola nuoto", group: "Altri" },
  { path: "/campus", label: "Campus", group: "Altri" },
  { path: "/danza", label: "Danza", group: "Altri" },
  { path: "/utenti", label: "Utenti e accessi", group: "Altri" },
  { path: "/libro-paga", label: "Libro paga", group: "Altri" },
  { path: "/amministrazione", label: "Dashboard costi", group: "Amministrazione" },
  { path: "/amministrazione/spese", label: "Registro spese", group: "Amministrazione" },
  { path: "/amministrazione/stipendi", label: "Stipendi", group: "Amministrazione" },
  { path: "/amministrazione/dipendenti", label: "Dipendenti / ferie", group: "Amministrazione" },
  { path: "/amministrazione/reparti", label: "Reparti e centri di costo", group: "Amministrazione" },
  { path: "/ferie", label: "Ferie", group: "Altri" },
]

const CATALOG_PATHS = new Set(PAGE_CATALOG.map((p) => p.path))

export const ALL_PAGE_PATHS: string[] = PAGE_CATALOG.map((p) => p.path)

const LP = [
  "/lezioni-private/richieste",
  "/lezioni-private/calendario",
  "/lezioni-private/istruttori",
  "/lezioni-private/abbonamenti",
] as const

/** Pagine di default per ruolo (come il menu attuale). */
export const ROLE_DEFAULT_PAGES: Record<Role, string[]> = {
  admin: [...ALL_PAGE_PATHS],
  operatore: [
    "/",
    "/ferie",
    "/referral",
    "/firme",
    "/firma-cassa",
    "/scontrini",
    "/incassi",
    "/calendario/reception",
    "/crm",
    "/crm/whatsapp-log",
    "/telefonate",
    "/stampa-report",
    "/abbonamenti",
    "/scaduti",
    "/andamento-vendite",
    "/andamento-vendite-bambini",
    "/vendite-cross",
    "/piscina",
    ...LP,
  ],
  corsi: [
    "/ferie",
    "/calendario/corsi",
    "/calendario/personale",
    "/corsi",
    "/corsi/presenze",
    "/corsi/nuoto-libero",
    "/corsi/assenze",
  ],
  istruttore: ["/ferie", "/calendario/corsi", "/calendario/personale", "/corsi", "/corsi/presenze", ...LP],
  campus: ["/ferie", "/calendario/campus", "/calendario/personale", "/campus"],
  firme: ["/ferie", "/firme", "/firma-cassa", "/scontrini", "/campus", "/calendario/reception", "/piscina", ...LP],
  scuola_nuoto: [
    "/ferie",
    "/calendario/scuola-nuoto",
    "/calendario/personale",
    "/scuola-nuoto",
    "/scuola-nuoto/rinnovi",
    "/scuola-nuoto/note",
    "/andamento-vendite-bambini",
    ...LP,
  ],
  bagnini: ["/ferie", "/calendario/piscina", "/calendario/personale", "/piscina", "/corsi/nuoto-libero"],
  danza: ["/ferie", "/calendario/personale", "/danza"],
  crm: ["/ferie", "/crm", "/crm/whatsapp-log"],
  calendari: [
    "/ferie",
    "/calendario",
    "/calendario/corsi",
    "/calendario/personale",
    "/calendario/campus",
    "/calendario/scuola-nuoto",
    "/calendario/acquaticita",
    "/calendario/spogliatoi",
    "/calendario/squadra",
    "/calendario/pulizie",
    "/calendario/piscina",
    "/calendario/reception",
    "/calendario/sala-fitness",
  ],
}

export function sanitizePages(pages: unknown, role: Role): string[] | undefined {
  if (!Array.isArray(pages)) return undefined
  const allowed = new Set(ROLE_DEFAULT_PAGES[role] ?? [])
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of pages) {
    const p = String(raw ?? "").trim()
    if (!p || !CATALOG_PATHS.has(p) || !allowed.has(p) || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  const defaults = ROLE_DEFAULT_PAGES[role] ?? []
  if (!out.length || (out.length === defaults.length && defaults.every((d) => seen.has(d)))) {
    return undefined
  }
  return out
}

/** Aggiunge pagine obbligatorie per ruolo se mancano (es. reception con elenco personalizzato). */
export function mergeRolePageGaps(role: Role, pages: string[]): string[] {
  const out = [...pages]
  if (!out.includes("/ferie") && (ROLE_DEFAULT_PAGES[role] ?? []).includes("/ferie")) {
    out.push("/ferie")
  }
  if (role === "operatore" && !out.includes("/scaduti") && (ROLE_DEFAULT_PAGES[role] ?? []).includes("/scaduti")) {
    const i = out.indexOf("/abbonamenti")
    if (i >= 0) out.splice(i + 1, 0, "/scaduti")
    else out.push("/scaduti")
  }
  if (role === "firme" && !out.includes("/firme")) {
    const i = out.indexOf("/firma-cassa")
    if (i >= 0) out.splice(i + 1, 0, "/firme")
    else out.unshift("/firme")
  }
  if ((role === "admin" || role === "calendari") && !out.includes("/calendario/squadra")) {
    const allowed = new Set(ROLE_DEFAULT_PAGES[role] ?? [])
    if (allowed.has("/calendario/squadra") && out.some((p) => p.startsWith("/calendario"))) {
      const i = out.indexOf("/calendario/spogliatoi")
      if (i >= 0) out.splice(i + 1, 0, "/calendario/squadra")
      else out.push("/calendario/squadra")
    }
  }
  return out
}

export function pagesForUser(role: Role, pages?: string[]): string[] {
  if (pages?.length) return mergeRolePageGaps(role, pages)
  if (role === "admin") return [...ALL_PAGE_PATHS]
  return [...(ROLE_DEFAULT_PAGES[role] ?? [])]
}
