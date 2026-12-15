/**
 * Classificazione linee premio (SPA / Reformer / ESTIVO).
 * Stesso criterio per stock Attivi e per vendite incentivo.
 *
 * - SPA: percorso SPA / add-on + PREMIUM (nuovi e rinnovi)
 * - ESTIVO: piscina esterna / parco / add-on ESTIVO + GOLD
 * - Reformer: pacchetti ingressi (e qualsiasi voce REFORMER)
 */

export type IncentivoLineaKind = "spa" | "reformer" | "estivo"

export function normalizeIncentivoBlob(s: string): string {
  return s
    .toUpperCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
}

export function incentivoBlobFromParts(...parts: Array<string | null | undefined>): string {
  return normalizeIncentivoBlob(parts.filter(Boolean).join(" "))
}

export function matchesIncentivoLinea(blob: string, kind: IncentivoLineaKind): boolean {
  const u = normalizeIncentivoBlob(blob)
  if (!u) return false
  if (kind === "reformer") {
    return u.includes("REFORMER") || u.includes("PACCHETTI INGRESSI")
  }
  if (kind === "spa") {
    if (u.includes("PERCORSO SPA") || u.includes("SPA ADD-ON") || u.includes("PACCHETTI PERCORSO SPA")) return true
    if (u.includes("SPA") && !u.includes("SPARTAN")) return true
    if (u.includes("PREMIUM")) return true
    return false
  }
  return (
    u.includes("ESTIVO ADD-ON") ||
    u.includes("PISCINA ESTERNA") ||
    u.includes("PISCINA ESTIVA") ||
    u.includes("PARCO ACQU") ||
    u.includes("GOLD") ||
    u.includes("ESTIVO") ||
    u.includes("ESTIVA")
  )
}

/** Predicato SQL Server su un'espressione UPPER(...) già calcolata. */
export function sqlWhereIncentivoLinea(blobExpr: string, kind: IncentivoLineaKind): string {
  const like = (p: string) => `${blobExpr} LIKE N'%${p}%'`
  const notLike = (p: string) => `${blobExpr} NOT LIKE N'%${p}%'`
  if (kind === "reformer") {
    return `(${like("REFORMER")} OR ${like("PACCHETTI INGRESSI")})`
  }
  if (kind === "spa") {
    return `(
            ${like("PERCORSO SPA")}
            OR ${like("SPA ADD-ON")}
            OR ${like("PACCHETTI PERCORSO SPA")}
            OR (${like("SPA")} AND ${notLike("SPARTAN")})
            OR ${like("PREMIUM")}
          )`
  }
  return `(
            ${like("ESTIVO ADD-ON")}
            OR ${like("PISCINA ESTERNA")}
            OR ${like("PISCINA ESTIVA")}
            OR ${like("PARCO ACQU")}
            OR ${like("GOLD")}
            OR ${like("ESTIVO")}
            OR ${like("ESTIVA")}
          )`
}
