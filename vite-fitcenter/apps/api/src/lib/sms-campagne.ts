/** Un SMS GSM = 160 caratteri. Oltre, SMSHosting ne concatena 2 o 3. */
export const SMS_MAX_CHARS = 160

export function composeSmsText(text: string, landingUrl?: string): string {
  const t = String(text ?? "").trim()
  const url = String(landingUrl ?? "").trim()
  if (!url) return t
  if (!t) return url
  if (t.includes(url)) return t
  return `${t} ${url}`
}
