/** Un SMS GSM = 160 caratteri. Oltre, SMSHosting ne concatena 2 o 3. */
export const SMS_MAX_CHARS = 160

const HTTP_URL = /https?:\/\/[^\s<>"']+/gi

/** Con landing: toglie gli altri link dal testo, ne resta uno solo (la locandina). */
export function stripHttpUrls(text: string): string {
  return String(text ?? "")
    .replace(HTTP_URL, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function composeSmsText(text: string, landingUrl?: string): string {
  const url = String(landingUrl ?? "").trim()
  if (!url) return String(text ?? "").trim()
  const t = stripHttpUrls(text)
  if (!t) return url
  if (t.includes(url)) return t
  return `${t} ${url}`
}
