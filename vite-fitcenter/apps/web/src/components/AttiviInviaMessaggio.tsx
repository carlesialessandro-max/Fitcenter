import { useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { dataApi } from "@/api/data"
import {
  composeCampagnaEmailGraphic,
  compressLocandinaForEmail,
  EMAIL_LOCANDINA_PICK_MAX_BYTES,
} from "@/lib/email-locandina"
import { formatItPhoneE164 } from "@/lib/phone"
import type { AttiviContatto, AttiviProdotto } from "@/types/gestionale"

type SegmentoFiltro = "tutti" | "adulti" | "bambini"
type SessoFiltro = "tutti" | "M" | "F"
type Channel = "email" | "sms"

type Props = {
  asOf: string
  consulente?: string
  elenco?: "attivi" | "scaduti"
  /** Se passato, usa questi nominativi (lista già caricata) e non ricarica gli attivi. */
  destinatari?: AttiviContatto[]
  filtriScaduti?: {
    segmento: SegmentoFiltro
    sesso: SessoFiltro
    q: string
    gruppi: string[]
    piani: string[]
  }
}

const MAX_DEST = 4000
const SEND_BATCH = 400
const SMS_MAX_CHARS = 160

function smsLandingReserve(hasImage: boolean): number {
  if (!hasImage) return 0
  const origin = typeof window !== "undefined" ? window.location.origin : "https://crm.h2sport.it"
  return 1 + `${origin}/l/${"a".repeat(24)}`.length
}

type Leaf = {
  key: string
  gruppo: string
  piano: string
  n: number
}

function toggleSet(prev: Set<string>, id: string): Set<string> {
  const next = new Set(prev)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

function isStaffOrDanza(s: string): boolean {
  const n = s.toUpperCase()
  return n.includes("STAFF") || n.includes("DANZA")
}

function prodottiDi(c: AttiviContatto): AttiviProdotto[] {
  if (c.prodotti?.length) return c.prodotti
  return [{ macro: c.macro ?? "", categoria: c.categoria, piano: c.piano || c.categoria }]
}

const IMAGE_OK = /^image\/(jpeg|jpg|png|webp|gif)$/i
const TEST_EMAIL_KEY = "fitcenter-attivi-test-email"
const TEST_SMS_KEY = "fitcenter-attivi-test-sms"
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ""))
    r.onerror = () => reject(new Error("Impossibile leggere la grafica"))
    r.readAsDataURL(file)
  })
}

function foldTesto(s: string): string {
  return s
    .toLowerCase()
    .replace(/h\s*2\s*0/g, "h2o")
    .replace(/h\s*2\s*o/g, "h2o")
}

function normPiano(s: string): string {
  return s.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim()
}

/** Come «Macro cat.» in gestionale: PACCHETTI INGRESSI è un gruppo a sé, non va sotto Nuoto/H2O. */
function gruppoDi(p: AttiviProdotto): string {
  const macro = (p.macro ?? "").trim()
  const cat = (p.categoria ?? "").trim()
  const piano = (p.piano ?? "").trim()
  if (macro && /PACCHETT/i.test(macro) && !isStaffOrDanza(macro)) return macro
  if (cat && /PACCHETT/i.test(cat) && !isStaffOrDanza(cat)) return cat
  return cat || macro || piano || "Altro"
}

/** q=h2o → solo piani H2O; q=rossi → gruppo Rossi. Non include i pacchetti ingressi. */
function prodottoMatchQ(p: AttiviProdotto, q: string): boolean {
  if (!q) return true
  const ql = foldTesto(q)
  const piano = foldTesto(p.piano)
  const gruppo = foldTesto(p.categoria)
  const macro = foldTesto(p.macro ?? "")
  if (piano.includes(ql)) return true
  if (gruppo.includes(ql) || macro.includes(ql)) return true
  return false
}

export function AttiviInviaMessaggio({ asOf, consulente, elenco = "attivi", destinatari, filtriScaduti }: Props) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [segmento, setSegmento] = useState<SegmentoFiltro>("tutti")
  const [sessoFiltro, setSessoFiltro] = useState<SessoFiltro>("tutti")
  const [gruppo, setGruppo] = useState("")
  const [pianiSel, setPianiSel] = useState<Set<string>>(new Set())
  const [q, setQ] = useState("")
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [channel, setChannel] = useState<Channel>("email")
  const [subject, setSubject] = useState("")
  const [text, setText] = useState("")
  const [imageFile, setImageFile] = useState<File | null>(null)
  const [imagePreview, setImagePreview] = useState<string | null>(null)
  const [imageErr, setImageErr] = useState<string | null>(null)
  const [imageHint, setImageHint] = useState<string | null>(null)
  const [imageBusy, setImageBusy] = useState(false)
  const [linkOfferta, setLinkOfferta] = useState("")
  const imageInputRef = useRef<HTMLInputElement>(null)
  const [confirm, setConfirm] = useState(false)
  const [resultMsg, setResultMsg] = useState<string | null>(null)
  const [testEmail, setTestEmail] = useState(() => {
    try {
      return localStorage.getItem(TEST_EMAIL_KEY) ?? ""
    } catch {
      return ""
    }
  })
  const [testSms, setTestSms] = useState(() => {
    try {
      return localStorage.getItem(TEST_SMS_KEY) ?? ""
    } catch {
      return ""
    }
  })
  const [testMsg, setTestMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!imageFile) {
      setImagePreview(null)
      return
    }
    const url = URL.createObjectURL(imageFile)
    setImagePreview(url)
    return () => URL.revokeObjectURL(url)
  }, [imageFile])

  const listaFissa = destinatari != null
  const { data, isLoading, error } = useQuery({
    queryKey: ["abbonamenti-attivi-contatti", asOf, consulente ?? ""],
    queryFn: () => dataApi.getAbbonamentiAttiviContatti({ asOf, consulente }),
    enabled: open && !listaFissa,
    staleTime: 60_000,
  })

  const allRows = listaFissa ? destinatari : (data?.rows ?? [])
  const ql = q.trim().toLowerCase()

  const bySegmento = useMemo(() => {
    return allRows.filter((c) => {
      if (segmento === "adulti" && c.segmento !== "adulti") return false
      if (segmento === "bambini" && c.segmento !== "bambini") return false
      if (sessoFiltro === "M" && c.sesso !== "M") return false
      if (sessoFiltro === "F" && c.sesso !== "F") return false
      return !isStaffOrDanza(c.categoria) && !isStaffOrDanza(c.macro ?? "") && !isStaffOrDanza(c.piano)
    })
  }, [allRows, segmento, sessoFiltro])

  const foglie = useMemo(() => {
    const m = new Map<string, Leaf>()
    for (const c of bySegmento) {
      for (const p of prodottiDi(c)) {
        const piano = normPiano(p.piano)
        const cat = normPiano(p.categoria)
        const macro = normPiano(p.macro ?? "")
        if (!piano || isStaffOrDanza(piano) || isStaffOrDanza(cat) || isStaffOrDanza(macro)) continue
        const g = gruppoDi({ ...p, piano, categoria: cat, macro })
        const key = `${g}|||${piano}`
        const prev = m.get(key)
        if (prev) prev.n += 1
        else m.set(key, { key, gruppo: g, piano, n: 1 })
      }
    }
    return Array.from(m.values()).sort((a, b) => a.gruppo.localeCompare(b.gruppo, "it") || a.piano.localeCompare(b.piano, "it"))
  }, [bySegmento])

  const gruppi = useMemo(() => {
    const s = new Set(foglie.map((f) => f.gruppo))
    return Array.from(s).sort((a, b) => a.localeCompare(b, "it"))
  }, [foglie])

  const foglieGruppo = useMemo(() => {
    if (!gruppo) return foglie
    return foglie.filter((f) => f.gruppo === gruppo)
  }, [foglie, gruppo])

  const prodottiSelect = useMemo(() => {
    const seen = new Set<string>()
    const out: { piano: string; n: number }[] = []
    for (const f of foglieGruppo) {
      if (seen.has(f.piano)) {
        const hit = out.find((x) => x.piano === f.piano)
        if (hit) hit.n += f.n
        continue
      }
      seen.add(f.piano)
      out.push({ piano: f.piano, n: f.n })
    }
    return out.sort((a, b) => a.piano.localeCompare(b.piano, "it"))
  }, [foglieGruppo])

  useEffect(() => {
    if (gruppo && !gruppi.includes(gruppo)) setGruppo("")
  }, [gruppi, gruppo])

  useEffect(() => {
    setPianiSel((prev) => {
      if (!prev.size) return prev
      const ok = new Set(prodottiSelect.map((p) => p.piano))
      const next = new Set([...prev].filter((x) => ok.has(x)))
      if (next.size === prev.size) return prev
      return next
    })
  }, [prodottiSelect])

  const rows = useMemo(() => {
    if (listaFissa) return allRows
    return bySegmento.filter((c) => {
      const prods = prodottiDi(c)
      const haFiltroTipo = Boolean(gruppo || pianiSel.size)
      const prodOk = prods.some((p) => {
        if (isStaffOrDanza(p.piano) || isStaffOrDanza(p.categoria) || isStaffOrDanza(p.macro ?? "")) return false
        if (gruppo && gruppoDi(p) !== gruppo) return false
        if (pianiSel.size && !pianiSel.has(normPiano(p.piano))) return false
        if (!haFiltroTipo && ql && !prodottoMatchQ(p, ql)) return false
        return true
      })
      if (prodOk) return true
      if (ql && !haFiltroTipo) {
        const hay = foldTesto(`${c.nome} ${c.email ?? ""}`)
        if (hay.includes(foldTesto(ql))) return true
      }
      return false
    })
  }, [listaFissa, allRows, bySegmento, ql, gruppo, pianiSel])

  const rowKey = `${segmento}|${sessoFiltro}|${gruppo}|${[...pianiSel].sort().join(",")}|${ql}|${rows.length}|${rows[0]?.clienteId ?? ""}`
  useEffect(() => {
    setSelected(new Set(rows.map((r) => r.clienteId)))
    setConfirm(false)
  }, [rowKey])

  const smsReserve = smsLandingReserve(Boolean(imageFile))
  const smsTextMax = Math.max(1, SMS_MAX_CHARS - smsReserve)

  useEffect(() => {
    if (channel !== "sms") return
    setText((prev) => (prev.length > smsTextMax ? prev.slice(0, smsTextMax) : prev))
  }, [channel, smsTextMax])

  async function buildImmagine() {
    if (channel === "email") {
      if (!imageFile && !text.trim()) return undefined
      const graphic = await composeCampagnaEmailGraphic({ locandina: imageFile, text: text.trim() })
      const dataUrl = await readFileAsDataUrl(graphic)
      return {
        filename: graphic.name,
        contentType: "image/jpeg",
        dataBase64: dataUrl,
      }
    }
    if (!imageFile) return undefined
    const dataUrl = await readFileAsDataUrl(imageFile)
    return {
      filename: imageFile.name,
      contentType: imageFile.type || "image/jpeg",
      dataBase64: dataUrl,
    }
  }

  const sendM = useMutation({
    mutationFn: async () => {
      const ids = Array.from(selected)
      const immagine = await buildImmagine()
      const base = {
        asOf,
        elenco,
        consulente: elenco === "attivi" ? consulente || undefined : undefined,
        segmento: elenco === "scaduti" ? filtriScaduti?.segmento ?? segmento : segmento,
        sesso:
          elenco === "scaduti"
            ? filtriScaduti?.sesso && filtriScaduti.sesso !== "tutti"
              ? filtriScaduti.sesso
              : undefined
            : sessoFiltro === "tutti"
              ? undefined
              : sessoFiltro,
        piani: elenco === "scaduti" ? filtriScaduti?.piani : pianiSel.size ? Array.from(pianiSel) : undefined,
        gruppi: elenco === "scaduti" ? filtriScaduti?.gruppi : undefined,
        q: elenco === "scaduti" ? filtriScaduti?.q || undefined : undefined,
        channel,
        subject: channel === "email" ? subject.trim() : undefined,
        text: text.trim(),
        confirm: true as const,
        immagine,
        linkOfferta: linkOfferta.trim() || undefined,
      }
      let sent = 0
      let failed = 0
      let skipped = 0
      const errors: string[] = []
      for (let i = 0; i < ids.length; i += SEND_BATCH) {
        const res = await dataApi.postAbbonamentiAttiviInvia({
          ...base,
          clienteIds: ids.slice(i, i + SEND_BATCH),
        })
        sent += res.sent
        failed += res.failed
        skipped += res.skipped
        for (const e of res.errors ?? []) {
          if (errors.length < 8) errors.push(e)
        }
      }
      return { ok: failed === 0, channel, destinatari: ids.length, sent, failed, skipped, errors }
    },
    onSuccess: (res) => {
      const skipped = res.skipped ? `, ${res.skipped} senza contatto (nel log)` : ""
      const fail = res.failed ? `, ${res.failed} rifiutati dal server (nel log)` : ""
      setResultMsg(`Inviati ${res.sent}${fail}${skipped}. Per un reclamo: Log invii.`)
      setConfirm(false)
      void queryClient.invalidateQueries({ queryKey: ["abbonamenti-attivi-invii"] })
    },
  })

  const testM = useMutation({
    mutationFn: async () => {
      if (channel === "sms") {
        const dest = testSms.trim()
        try {
          localStorage.setItem(TEST_SMS_KEY, dest)
        } catch {
          // ignore
        }
        return dataApi.postAbbonamentiAttiviInvia({
          channel: "sms",
          text: text.trim(),
          testTo: dest,
          immagine: await buildImmagine(),
          linkOfferta: linkOfferta.trim() || undefined,
        })
      }
      const dest = testEmail.trim()
      try {
        localStorage.setItem(TEST_EMAIL_KEY, dest)
      } catch {
        // ignore
      }
      return dataApi.postAbbonamentiAttiviInvia({
        channel: "email",
        subject: subject.trim(),
        text: text.trim(),
        testTo: dest,
        immagine: await buildImmagine(),
        linkOfferta: linkOfferta.trim() || undefined,
      })
    },
    onSuccess: (res) => {
      if (channel === "sms") {
        setTestMsg(
          `Prova SMS inviata a ${testSms.trim()}. Controlla il telefono. Gli abbonati non hanno ricevuto nulla.`,
        )
        if (!res.ok) setTestMsg(`Prova SMS non consegnata: ${(res.errors ?? []).join("; ") || "errore SMS"}`)
      } else {
        setTestMsg(`Prova inviata a ${testEmail.trim()} via SMSHosting. Controlla la casella (anche spam). Gli abbonati non hanno ricevuto nulla.`)
        if (!res.ok) setTestMsg(`Prova non consegnata: ${(res.errors ?? []).join("; ") || "errore email"}`)
      }
      void queryClient.invalidateQueries({ queryKey: ["abbonamenti-attivi-invii"] })
    },
  })

  const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.clienteId)), [rows, selected])
  const reachable = useMemo(() => {
    if (channel === "email") return selectedRows.filter((r) => r.email && EMAIL_OK.test(r.email.trim()))
    // Scaduti: SMS solo a chi non ha email (la newsletter copre chi ce l'ha).
    if (elenco === "scaduti") {
      return selectedRows.filter((r) => r.telefono && !EMAIL_OK.test((r.email ?? "").trim()))
    }
    return selectedRows.filter((r) => r.telefono)
  }, [selectedRows, channel, elenco])

  function clearImage() {
    setImageFile(null)
    setImageErr(null)
    setImageHint(null)
    setImageBusy(false)
    if (imageInputRef.current) imageInputRef.current.value = ""
  }

  async function onPickImage(f: File | undefined) {
    if (!f) return
    if (!IMAGE_OK.test(f.type)) {
      setImageErr("Usa JPG, PNG, WebP o GIF")
      return
    }
    if (f.size > EMAIL_LOCANDINA_PICK_MAX_BYTES) {
      setImageErr("Grafica troppo pesante (max 20 MB)")
      return
    }
    setImageErr(null)
    setImageHint(null)
    setImageBusy(true)
    try {
      const out = await compressLocandinaForEmail(f)
      setImageFile(out.file)
      if (out.toBytes < out.fromBytes) {
        setImageHint(`Ottimizzata per l'email: ${(out.fromBytes / 1024).toFixed(0)} KB → ${(out.toBytes / 1024).toFixed(0)} KB`)
      }
    } catch (e) {
      setImageFile(null)
      setImageErr((e as Error)?.message || "Impossibile ottimizzare la grafica")
    } finally {
      setImageBusy(false)
    }
  }

  function close() {
    setOpen(false)
    setConfirm(false)
    setResultMsg(null)
    setTestMsg(null)
    clearImage()
    sendM.reset()
    testM.reset()
  }

  const canSend =
    confirm &&
    text.trim().length > 0 &&
    (channel !== "email" || subject.trim().length > 0) &&
    !imageErr &&
    !imageBusy &&
    reachable.length > 0 &&
    reachable.length <= MAX_DEST &&
    !sendM.isPending &&
    !testM.isPending

  const canTest =
    text.trim().length > 0 &&
    !testM.isPending &&
    !sendM.isPending &&
    !imageBusy &&
    (channel === "sms"
      ? Boolean(formatItPhoneE164(testSms.trim()))
      : subject.trim().length > 0 && EMAIL_OK.test(testEmail.trim()) && !imageErr)

  const conEmail = rows.filter((r) => r.email).length
  const conTel = rows.filter((r) => r.telefono).length

  return (
    <>
      <button
        type="button"
        disabled={listaFissa && rows.length === 0}
        onClick={() => setOpen(true)}
        className="rounded-lg bg-amber-500 px-3 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
      >
        Invia email / SMS
      </button>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="attivi-invia-title"
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-3 sm:items-center"
          onClick={close}
        >
          <div
            className="flex max-h-[94vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-700 bg-zinc-900 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3">
              <div>
                <h2 id="attivi-invia-title" className="text-base font-semibold text-zinc-100">
                  {elenco === "scaduti" ? "Messaggio agli scaduti / ex" : "Messaggio agli abbonati attivi"}
                </h2>
                <p className="mt-0.5 text-xs text-zinc-500">
                  {elenco === "scaduti"
                    ? "Stesso invio degli attivi: le email partono da SMSHosting (non dalla casella info@). Chi è senza email viene saltato. L’invio a migliaia di indirizzi può richiedere alcuni minuti."
                    : "Come in gestionale: scegli il gruppo (Rossi, Pacchetti ingressi, Nuoto libero…) poi uno o più prodotti. «h2o» filtra solo SMILE H2O; i pacchetti si selezionano dall'elenco, non arrivano da quella ricerca. Puoi filtrare maschi/femmine. Staff esclusi."}
                </p>
              </div>
              <button type="button" onClick={close} className="rounded px-2 py-1 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
                Chiudi
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {listaFissa ? (
                <p className="mb-4 text-sm text-zinc-300">
                  {rows.length} spuntati dalla lista · {conEmail} con email · {conTel} con cellulare
                </p>
              ) : null}
              {!listaFissa ? (
              <>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
                <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Età</span>
                {(
                  [
                    ["tutti", "Tutti"],
                    ["adulti", "Adulti"],
                    ["bambini", "Bambini"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSegmento(id)}
                    className={`rounded-full px-3 py-1 text-sm ${
                      segmento === id ? "bg-amber-500 text-zinc-950" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                    }`}
                  >
                    {label}
                  </button>
                ))}
                <span className="mx-1 hidden h-4 w-px bg-zinc-700 sm:block" aria-hidden />
                <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Sesso</span>
                {(
                  [
                    ["tutti", "Tutti"],
                    ["M", "Maschi"],
                    ["F", "Femmine"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={`sesso-${id}`}
                    type="button"
                    onClick={() => setSessoFiltro(id)}
                    className={`rounded-full px-3 py-1 text-sm ${
                      sessoFiltro === id ? "bg-sky-500 text-zinc-950" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <input
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Cerca prodotto o nome: h2o, smile, nuoto libero…"
                className="mt-3 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600"
              />

              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="block text-xs font-medium text-zinc-400">
                  Gruppo (macro / categoria)
                  <select
                    value={gruppo}
                    onChange={(e) => {
                      setGruppo(e.target.value)
                      setPianiSel(new Set())
                    }}
                    className="mt-1 w-full rounded-lg border border-zinc-600 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
                  >
                    <option value="">Tutti i gruppi</option>
                    {gruppi.map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="block text-xs font-medium text-zinc-400">
                  <div className="flex items-center justify-between gap-2">
                    <span>Prodotto (abbonamento)</span>
                    <span className="font-normal text-zinc-500">
                      {pianiSel.size
                        ? `${pianiSel.size} selezionat${pianiSel.size === 1 ? "o" : "i"}`
                        : gruppo
                          ? "tutti del gruppo"
                          : "tutti"}
                    </span>
                  </div>
                  <div className="mt-1 max-h-40 overflow-auto rounded-lg border border-zinc-600 bg-zinc-950 px-2 py-1">
                    {prodottiSelect.length === 0 ? (
                      <p className="py-2 text-zinc-500">Nessun prodotto in elenco.</p>
                    ) : (
                      prodottiSelect.map((p) => (
                        <label
                          key={p.piano}
                          className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 text-sm text-zinc-100 hover:bg-zinc-800/70"
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={pianiSel.has(p.piano)}
                            onChange={() => setPianiSel((prev) => toggleSet(prev, p.piano))}
                          />
                          <span className="min-w-0 flex-1 leading-snug">
                            {p.piano} <span className="text-zinc-500">({p.n})</span>
                          </span>
                        </label>
                      ))
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-3 border-t border-zinc-800 pt-1.5 font-normal">
                    <button
                      type="button"
                      className="text-[11px] text-amber-400 hover:underline"
                      onClick={() => setPianiSel(new Set(prodottiSelect.map((p) => p.piano)))}
                    >
                      Tutti visibili
                    </button>
                    <button
                      type="button"
                      className="text-[11px] text-zinc-400 hover:underline"
                      onClick={() => setPianiSel(new Set())}
                    >
                      Azzera selezione
                    </button>
                  </div>
                </div>
              </div>
              <p className="mt-1 text-[11px] text-zinc-600">
                Nessun prodotto spuntato = tutti. Più prodotti = chi ha almeno uno di quelli (OR). Esempio: gruppo «ROSSI
                - orario libero» + SMILE H2O e SMILE FIT. Per i pacchetti: gruppo «PACCHETTI INGRESSI» poi i prodotti.
              </p>
              {(gruppo || pianiSel.size > 0 || ql || sessoFiltro !== "tutti") && (
                <button
                  type="button"
                  className="mt-2 text-xs text-amber-400 hover:underline"
                  onClick={() => {
                    setGruppo("")
                    setPianiSel(new Set())
                    setQ("")
                    setSessoFiltro("tutti")
                  }}
                >
                  Azzera filtri
                </button>
              )}

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
                <p>
                  {isLoading
                    ? "Caricamento elenco…"
                    : `${rows.length} in elenco · ${conEmail} con email · ${conTel} con cellulare`}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="text-amber-400 hover:underline"
                    onClick={() => setSelected(new Set(rows.map((r) => r.clienteId)))}
                  >
                    Seleziona tutti
                  </button>
                  <button type="button" className="text-zinc-400 hover:underline" onClick={() => setSelected(new Set())}>
                    Nessuno
                  </button>
                </div>
              </div>

              {error && <p className="mt-2 text-sm text-red-400">{(error as Error).message}</p>}

              <div className="mt-2 max-h-56 overflow-auto rounded-lg border border-zinc-800">
                <table className="w-full min-w-[520px] text-left text-sm">
                  <thead className="sticky top-0 bg-zinc-900 text-xs text-zinc-500">
                    <tr>
                      <th className="w-8 px-2 py-1.5" />
                      <th className="px-2 py-1.5 font-medium">Cliente</th>
                      <th className="px-2 py-1.5 font-medium">Seg.</th>
                      <th className="px-2 py-1.5 font-medium">Sesso</th>
                      <th className="px-2 py-1.5 font-medium">Abbonamento</th>
                      <th className="px-2 py-1.5 font-medium">Contatti</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <ContattoRow
                        key={`${r.segmento}-${r.clienteId}`}
                        row={r}
                        checked={selected.has(r.clienteId)}
                        channel={channel}
                        onToggle={() => setSelected((prev) => toggleSet(prev, r.clienteId))}
                      />
                    ))}
                    {!isLoading && rows.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-3 py-6 text-center text-zinc-500">
                          Nessun abbonato con questi filtri.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              </>
              ) : null}

              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setChannel("email")
                    setTestMsg(null)
                    testM.reset()
                  }}
                  className={`rounded-lg px-3 py-1.5 text-sm ${
                    channel === "email" ? "bg-emerald-600 text-white" : "bg-zinc-800 text-zinc-300"
                  }`}
                >
                  Email
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChannel("sms")
                    setTestMsg(null)
                    testM.reset()
                  }}
                  className={`rounded-lg px-3 py-1.5 text-sm ${
                    channel === "sms" ? "bg-sky-600 text-white" : "bg-zinc-800 text-zinc-300"
                  }`}
                >
                  SMS
                </button>
              </div>

              {channel === "email" && (
                <input
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Oggetto email"
                  maxLength={300}
                  className="mt-3 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600"
                />
              )}
              <div className="mt-2">
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif,.jpg,.jpeg,.png,.webp,.gif"
                    className="hidden"
                    onChange={(e) => onPickImage(e.target.files?.[0])}
                  />
                  {imageBusy ? (
                    <div className="rounded-lg border border-dashed border-zinc-600 bg-zinc-950 px-3 py-3 text-sm text-zinc-400">
                      Ottimizzazione grafica…
                    </div>
                  ) : imagePreview && imageFile ? (
                    <div className="flex items-start gap-3 rounded-lg border border-zinc-700 bg-zinc-950 p-2">
                      <img
                        src={imagePreview}
                        alt="Anteprima locandina"
                        className="h-36 w-auto max-w-[160px] rounded-md object-cover"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-zinc-100">{imageFile.name}</p>
                        <p className="mt-0.5 text-[11px] text-zinc-500">
                          {(imageFile.size / 1024).toFixed(0)} KB ·{" "}
                          {channel === "sms"
                            ? "nell’SMS va il link a una landing page"
                            : "nell'email compare sopra il testo"}
                        </p>
                        {imageHint ? <p className="mt-0.5 text-[11px] text-emerald-400/90">{imageHint}</p> : null}
                        <input
                          type="url"
                          value={linkOfferta}
                          onChange={(e) => setLinkOfferta(e.target.value)}
                          placeholder="Link al clic (es. https://h2sport.it/natale)"
                          className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600"
                        />
                        <p className="mt-1 text-[11px] text-zinc-500">
                          {channel === "sms"
                            ? "Nel testo SMS non mettere altri link: parte solo la landing. h2sport.it/natale va qui, sul tasto della pagina."
                            : "Sul cellulare, senza link la foto si apre a tutto schermo e non si chiude. Se vuoto usiamo il primo indirizzo nel testo."}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-3">
                          <button
                            type="button"
                            className="text-xs text-amber-400 hover:underline"
                            onClick={() => imageInputRef.current?.click()}
                          >
                            Cambia grafica
                          </button>
                          <button
                            type="button"
                            className="text-xs text-red-400 hover:underline"
                            onClick={clearImage}
                          >
                            Rimuovi
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => imageInputRef.current?.click()}
                      className="w-full rounded-lg border border-dashed border-zinc-600 bg-zinc-950 px-3 py-3 text-left text-sm text-zinc-400 hover:border-amber-500/70 hover:text-zinc-200"
                    >
                      Allega locandina (JPG, PNG…)
                      <span className="mt-0.5 block text-[11px] text-zinc-600">
                        {channel === "sms"
                          ? "L’SMS non può contenere la foto: creiamo una landing e inseriamo il link (1 SMS da 160 caratteri)."
                          : "La riduciamo in automatico (circa 280 KB) così l'email non è pesante."}
                      </span>
                    </button>
                  )}
                  {imageErr ? <p className="mt-1 text-xs text-red-400">{imageErr}</p> : null}
                </div>
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={
                  channel === "sms"
                    ? imageFile
                      ? "Testo SMS… (niente link: la locandina ha già la landing)"
                      : "Testo SMS…"
                    : "Testo email…"
                }
                rows={channel === "sms" ? 4 : 6}
                maxLength={channel === "sms" ? smsTextMax : 20000}
                className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600"
              />
              <p className="mt-1 text-[11px] text-zinc-500">
                {channel === "sms"
                  ? `${text.length}/${smsTextMax} caratteri testo · ${SMS_MAX_CHARS} totali = 1 SMS${
                      imageFile ? ` (il link landing occupa ${smsReserve} caratteri)` : ""
                    }. Oltre SMSHosting ne manda 2 o 3.`
                  : "Le email partono da SMSHosting, a pacchetti di 50, senza importare i contatti. In fondo c’è copyright e Annulla iscrizione. Il click va in blacklist FitCenter e SMSHosting (Log invii)."}
              </p>
            </div>

            <div className="border-t border-zinc-800 px-4 py-3">
              <div className="mb-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-400">Invio di prova</p>
                <p className="mt-0.5 text-[11px] text-zinc-500">
                  {channel === "sms"
                    ? "Stesso testo e landing locandina, solo al tuo cellulare. Gli abbonati non ricevono nulla."
                    : "Stesso oggetto, testo e locandina, solo al tuo indirizzo. Gli abbonati non ricevono nulla."}
                </p>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                  {channel === "sms" ? (
                    <input
                      type="tel"
                      inputMode="tel"
                      value={testSms}
                      onChange={(e) => {
                        setTestSms(e.target.value)
                        setTestMsg(null)
                      }}
                      placeholder="3471234567"
                      className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600"
                    />
                  ) : (
                    <input
                      type="email"
                      value={testEmail}
                      onChange={(e) => {
                        setTestEmail(e.target.value)
                        setTestMsg(null)
                      }}
                      placeholder="tua@email.it"
                      className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600"
                    />
                  )}
                  <button
                    type="button"
                    disabled={!canTest}
                    onClick={() => testM.mutate()}
                    className={`rounded-lg border px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                      channel === "sms"
                        ? "border-sky-700 bg-sky-950 text-sky-200"
                        : "border-emerald-700 bg-emerald-950 text-emerald-200"
                    }`}
                  >
                    {testM.isPending ? "Invio prova…" : "Invia prova"}
                  </button>
                </div>
                {testM.isError ? (
                  <p className="mt-2 text-xs text-red-400">{(testM.error as Error).message}</p>
                ) : null}
                {testMsg ? <p className="mt-2 text-xs text-emerald-400">{testMsg}</p> : null}
              </div>
              <label className="flex items-start gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={confirm}
                  onChange={(e) => setConfirm(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Confermo l&apos;invio {channel === "email" ? "email" : "SMS"} a{" "}
                  <strong className="text-zinc-100">{reachable.length}</strong> persone
                  {selectedRows.length > reachable.length
                    ? ` (${selectedRows.length - reachable.length} ${
                        channel === "email"
                          ? "senza email"
                          : elenco === "scaduti"
                            ? "senza cellulare o già con email"
                            : "senza telefono"
                      } esclusi)`
                    : ""}
                  .
                </span>
              </label>
              {selectedRows.length > reachable.length && (
                <p className="mt-2 text-xs text-amber-300/90">
                  Esclusi (
                  {channel === "email"
                    ? "niente email in anagrafica"
                    : elenco === "scaduti"
                      ? "niente cellulare oppure già con email (newsletter)"
                      : "niente telefono in anagrafica"}
                  ):{" "}
                  {(() => {
                    const missing = selectedRows.filter((r) =>
                      channel === "email"
                        ? !r.email
                        : elenco === "scaduti"
                          ? !r.telefono || EMAIL_OK.test((r.email ?? "").trim())
                          : !r.telefono,
                    )
                    const shown = missing.slice(0, 12).map((r) => r.nome)
                    return shown.join(", ") + (missing.length > 12 ? ` e altri ${missing.length - 12}` : "")
                  })()}
                </p>
              )}
              {reachable.length > MAX_DEST && (
                <p className="mt-2 text-sm text-red-400">
                  Troppi destinatari ({reachable.length}). Max {MAX_DEST}: restringi i filtri.
                </p>
              )}
              {reachable.length > SEND_BATCH && reachable.length <= MAX_DEST ? (
                <p className="mt-2 text-xs text-zinc-500">
                  Invio a lotti da {SEND_BATCH} via SMSHosting. Non chiudere la pagina finché non finisce.
                </p>
              ) : null}
              {sendM.isError && <p className="mt-2 text-sm text-red-400">{(sendM.error as Error).message}</p>}
              {resultMsg && <p className="mt-2 text-sm text-emerald-400">{resultMsg}</p>}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" onClick={close} className="rounded-lg px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800">
                  Annulla
                </button>
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => sendM.mutate()}
                  className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-zinc-950 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {sendM.isPending ? "Invio in corso…" : `Invia ${channel === "email" ? "email" : "SMS"}`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function ContattoRow({
  row,
  checked,
  channel,
  onToggle,
}: {
  row: AttiviContatto
  checked: boolean
  channel: Channel
  onToggle: () => void
}) {
  const missing = channel === "email" ? !row.email : !row.telefono
  const tipo = prodottiDi(row)
    .map((p) => (p.categoria && p.piano && p.categoria !== p.piano ? `${p.categoria} · ${p.piano}` : p.piano || p.categoria))
    .join(" · ")
  return (
    <tr className={`border-t border-zinc-800/70 ${missing ? "opacity-60" : ""} ${checked ? "bg-zinc-800/30" : ""}`}>
      <td className="px-2 py-1.5">
        <input type="checkbox" checked={checked} onChange={onToggle} />
      </td>
      <td className="px-2 py-1.5 text-zinc-100">{row.nome}</td>
      <td className="px-2 py-1.5">
        <span className={row.segmento === "bambini" ? "text-violet-300" : "text-emerald-300"}>
          {row.segmento === "bambini" ? "B" : "A"}
        </span>
      </td>
      <td className="px-2 py-1.5 text-xs">
        {row.sesso === "M" ? (
          <span className="text-sky-300">M</span>
        ) : row.sesso === "F" ? (
          <span className="text-pink-300">F</span>
        ) : (
          <span className="text-zinc-600">—</span>
        )}
      </td>
      <td className="max-w-[260px] truncate px-2 py-1.5 text-xs text-zinc-400" title={tipo}>
        {tipo}
      </td>
      <td className="px-2 py-1.5 text-xs text-zinc-500">
        {row.email ? <span className="mr-2 text-zinc-300">{row.email}</span> : <span className="mr-2">no email</span>}
        {row.telefono ? <span className="text-zinc-300">{row.telefono}</span> : <span>no tel</span>}
      </td>
    </tr>
  )
}
