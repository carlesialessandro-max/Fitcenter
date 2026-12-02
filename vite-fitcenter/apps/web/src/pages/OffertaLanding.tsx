import { useEffect, useState } from "react"
import { Link, useParams } from "react-router-dom"
import { BrandLogo } from "@/components/BrandLogo"
import { getApiBase } from "@/api/baseUrl"

type Landing = { imageUrl: string; href: string | null }

export function OffertaLanding() {
  const { id = "" } = useParams()
  const [data, setData] = useState<Landing | null>(null)
  const [err, setErr] = useState("")

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const res = await fetch(`${getApiBase()}/campagne-landing/${encodeURIComponent(id)}`)
        if (!res.ok) throw new Error("Offerta non disponibile")
        const body = (await res.json()) as Landing
        if (!cancelled) setData(body)
      } catch (e) {
        if (!cancelled) setErr((e as Error).message || "Offerta non disponibile")
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [id])

  const img = data?.imageUrl ? (
    <img
      src={data.imageUrl}
      alt="Offerta H2Sport"
      className="mx-auto w-full max-w-lg rounded-xl"
    />
  ) : null

  return (
    <div className="min-h-svh bg-zinc-950 p-4 text-zinc-100">
      <div className="mx-auto max-w-lg">
        <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
          <BrandLogo variant="compact" />
          <Link to="/informativa" className="text-sm text-amber-400 hover:underline">
            Privacy
          </Link>
        </div>
        {err ? (
          <p className="mt-8 text-center text-sm text-zinc-400">{err}</p>
        ) : !data ? (
          <p className="mt-8 text-center text-sm text-zinc-500">Caricamento…</p>
        ) : (
          <div className="mt-4">
            {data.href ? (
              <a href={data.href} target="_blank" rel="noopener noreferrer" className="block">
                {img}
              </a>
            ) : (
              img
            )}
            {data.href ? (
              <a
                href={data.href}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-4 flex w-full items-center justify-center rounded-xl bg-amber-500 px-4 py-3 text-sm font-semibold text-zinc-950"
              >
                Vedi l&apos;offerta
              </a>
            ) : null}
          </div>
        )}
        <p className="mt-8 text-center text-xs text-zinc-500">
          Aqua Sport SSD a.r.l. · Via Prov.le Lucchese, 139/b 51100 Pistoia
        </p>
      </div>
    </div>
  )
}
