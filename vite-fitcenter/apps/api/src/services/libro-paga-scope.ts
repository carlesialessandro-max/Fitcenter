import type { LpagaLivello, LpagaPersonale } from "../store/libro-paga-db.js"

export function personaleLivelloRadici(p: Pick<LpagaPersonale, "livelloId" | "livelloIds">): string[] {
  const ids = [...(p.livelloIds ?? []), ...(p.livelloId ? [p.livelloId] : [])].map((x) => x.trim()).filter(Boolean)
  return [...new Set(ids)]
}

/** Mansioni che la persona può inserire. */
export function personaleMansioniIds(p: Pick<LpagaPersonale, "livelloId" | "livelloIds">): string[] {
  return personaleLivelloRadici(p)
}

/** Reparti/ambiti che responsabile o coordinatore vede. Se vuoto, resta allineato alle mansioni. */
export function personaleVisibilitaIds(
  p: Pick<LpagaPersonale, "livelloId" | "livelloIds" | "repartoIds">
): string[] {
  const vis = [...new Set((p.repartoIds ?? []).map((x) => x.trim()).filter(Boolean))]
  if (vis.length) return vis
  return personaleLivelloRadici(p)
}

function personaleNodiAnagrafica(
  p: Pick<LpagaPersonale, "livelloId" | "livelloIds" | "repartoIds">
): string[] {
  return [...new Set([...personaleMansioniIds(p), ...personaleVisibilitaIds(p)])]
}

function isRepartoRoot(l: LpagaLivello): boolean {
  const p = (l.parentId ?? "").trim()
  return !p || p === "0"
}

function repartoRootId(livelli: LpagaLivello[], id: string): string {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  let cur = byId.get(id)
  let guard = 0
  while (cur && guard++ < 40) {
    if (isRepartoRoot(cur)) return cur.id
    const pid = (cur.parentId ?? "").trim()
    if (!pid) return cur.id
    cur = byId.get(pid)
  }
  return id
}

/** Primo antenato attivo (salta livelli disattivati nella catena parentId). */
function nearestActiveAncestorId(
  livelli: LpagaLivello[],
  attivoIds: Set<string>,
  nodeId: string
): string | undefined {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  let cur = byId.get(nodeId)
  let guard = 0
  while (cur && guard++ < 50) {
    const pid = (cur.parentId ?? "").trim()
    if (!pid || pid === "0") return undefined
    if (attivoIds.has(pid)) return pid
    cur = byId.get(pid)
  }
  return undefined
}

function livelloChildrenScoped(
  livelli: LpagaLivello[],
  attivi: LpagaLivello[],
  attivoIds: Set<string>,
  parentId: string
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const l of attivi) {
    if ((l.parentId ?? "").trim() === parentId && !seen.has(l.id)) {
      out.push(l.id)
      seen.add(l.id)
    }
  }
  for (const l of attivi) {
    if (seen.has(l.id)) continue
    if ((l.parentId ?? "").trim() === parentId) continue
    if (nearestActiveAncestorId(livelli, attivoIds, l.id) === parentId) {
      out.push(l.id)
      seen.add(l.id)
    }
  }
  return out
}

/** Pulizie/manutenzione vasca (anche «inserimento libero manutenzione»): perimetro piscina. */
export function isMansionePuliziePiscina(nome: string): boolean {
  const m = normFamiglia(nome)
  if (/inserimento libero/.test(m) && /manutenz|puliz/.test(m) && !/fitness|palestr|sala/.test(m)) return true
  if (!/puliz|manutenz/.test(m)) return false
  return /piscin|vasca/.test(m)
}

function isPiscinaRepartoRoot(l: LpagaLivello): boolean {
  return isRepartoRoot(l) && /piscin/.test(normFamiglia(l.nome))
}

/** Unione sottoalberi + mansioni agganciate saltando padri disattivati (come picker reparti). */
export function livelloAlberoUnion(livelli: LpagaLivello[], rootIds: string[]): Set<string> {
  const attivi = livelli.filter((l) => l.attivo !== false)
  const attivoIds = new Set(attivi.map((l) => l.id))
  const roots = [...new Set(rootIds.map((x) => x.trim()).filter(Boolean))]
  const out = new Set<string>()
  for (const id of roots) {
    for (const x of livelloSottoAlbero(livelli, id)) out.add(x)
  }
  for (const r of roots) out.add(r)

  let added = true
  while (added) {
    added = false
    for (const id of out) {
      for (const cid of livelloChildrenScoped(livelli, attivi, attivoIds, id)) {
        if (!out.has(cid)) {
          out.add(cid)
          added = true
        }
      }
    }
  }

  for (const r of roots) {
    const rootL = livelli.find((l) => l.id === r)
    if (rootL && !isRepartoRoot(rootL)) continue
    for (const l of attivi) {
      if (out.has(l.id)) continue
      if (!l.retribuibile) continue
      if (repartoRootId(livelli, l.id) !== r) continue
      if (livelloSottoAlbero(livelli, r).has(l.id)) continue
      out.add(l.id)
    }
  }

  if (roots.some((id) => {
    const l = livelli.find((x) => x.id === id)
    return l ? isPiscinaRepartoRoot(l) : false
  })) {
    for (const l of attivi) {
      if (out.has(l.id) || !isMansionePuliziePiscina(l.nome)) continue
      for (const x of livelloSottoAlbero(livelli, l.id)) out.add(x)
    }
  }

  return out
}

export function livelloSottoAlbero(livelli: LpagaLivello[], rootId: string): Set<string> {
  const ids = new Set<string>([rootId])
  let added = true
  while (added) {
    added = false
    for (const l of livelli) {
      if (l.parentId && ids.has(l.parentId) && !ids.has(l.id)) {
        ids.add(l.id)
        added = true
      }
    }
  }
  return ids
}

export function radiciReparto(livelli: LpagaLivello[]): { id: string; nome: string }[] {
  return livelli
    .filter((l) => !l.parentId)
    .sort((a, b) => a.nome.localeCompare(b.nome, "it"))
    .map((l) => ({ id: l.id, nome: l.nome }))
}

/** Mansione visibile se risale (anche via padri disattivati) a un nodo già nello scope o a una radice assegnata. */
export function expandScopeTree(livelli: LpagaLivello[], roots: string[], base: Set<string>): Set<string> {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  const rootSet = new Set(roots.map((x) => x.trim()).filter(Boolean))
  const out = new Set(base)
  for (const l of livelli) {
    if (out.has(l.id)) continue
    let cur: LpagaLivello | undefined = l
    let guard = 0
    while (cur && guard++ < 60) {
      if (rootSet.has(cur.id) || out.has(cur.id)) {
        out.add(l.id)
        break
      }
      const pid = (cur.parentId ?? "").trim()
      if (!pid || pid === "0") break
      cur = byId.get(pid)
    }
  }
  return out
}

function normFamiglia(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

/** Famiglie strette: un responsabile corsi non eredita squadra/scuola nuoto (e viceversa). */
const FAMIGLIE_STRETTE = new Set(["corsi", "sala", "squadra", "scuola_nuoto", "acquaticita", "bagnini"])

export function famigliaNodo(nome: string): string {
  const m = normFamiglia(nome)
  if (!m) return "altro"
  if (/\bsquadra\b/.test(m) || /\bagonist/.test(m) || /\besordient/.test(m) || /\bpropaganda/.test(m)) return "squadra"
  if (/\bbagnin/.test(m)) return "bagnini"
  if (/\bacquatic/.test(m) && !/\bfit\b|\bh ?2 ?0\b|\bcorsi\b/.test(m)) return "acquaticita"
  if (
    /\bscuola nuoto\b/.test(m) ||
    /\bs n\b/.test(m) ||
    /\bsn bambini\b/.test(m) ||
    /\bistruttore nuoto/.test(m) ||
    (/\bbimbo\b|\bbimbi\b|\bbambin/.test(m) && !/\bfit\b|\bcorsi\b/.test(m)) ||
    (/\blivello\b/.test(m) && !/\bfit\b|\bh ?2 ?0\b|\bcorsi\b/.test(m))
  ) {
    return "scuola_nuoto"
  }
  if (/\bsala pesi\b|\bsala fitness\b/.test(m) && !/\bcorso\b|\bcorsi\b/.test(m)) return "sala"
  if (
    /\bcorso\b|\bcorsi\b/.test(m) ||
    /gestione corsi/.test(m) ||
    /\baquafit/.test(m) ||
    (/\bfit\b/.test(m) && /\bh ?2 ?0\b|\bterra\b|\baerob|\bpump\b|\bspinning|\bpilates|\byoga|\bzumba/.test(m))
  ) {
    return "corsi"
  }
  return "altro"
}

function famigliaEffettiva(livelli: LpagaLivello[], id: string): string {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  let cur = byId.get(id)
  let guard = 0
  while (cur && guard++ < 40) {
    const f = famigliaNodo(cur.nome)
    if (f !== "altro") return f
    const pid = (cur.parentId ?? "").trim()
    if (!pid || pid === "0") break
    cur = byId.get(pid)
  }
  return "altro"
}

/**
 * Se gli ambiti assegnati sono corsi/sala/ecc., toglie le altre famiglie
 * (es. responsabile corsi fitness+acqua non vede agonismo/scuola nuoto).
 * Chi ha solo il reparto radice (Piscina, Palestra) continua a vedere tutto.
 * I figli di una cartella assegnata restano (es. Squadra Agonistica sotto Scuola Nuoto).
 */
export function filtraAlberoPerFamigliaAssegnata(
  livelli: LpagaLivello[],
  tree: Set<string>,
  roots: string[]
): Set<string> {
  const rootSet = new Set(roots.map((x) => x.trim()).filter(Boolean))
  const keepDept = new Set<string>()
  for (const r of rootSet) {
    const l = livelli.find((x) => x.id === r)
    if (!l || !isRepartoRoot(l)) continue
    for (const x of livelloSottoAlbero(livelli, r)) keepDept.add(x)
  }
  const allowed = new Set<string>()
  for (const r of roots) allowed.add(famigliaEffettiva(livelli, r))
  const strette = [...allowed].filter((f) => FAMIGLIE_STRETTE.has(f))
  if (!strette.length) return tree
  const allow = new Set(strette)
  const keepDesc = new Set<string>()
  for (const r of rootSet) {
    const l = livelli.find((x) => x.id === r)
    if (!l || isRepartoRoot(l)) continue
    for (const x of livelloSottoAlbero(livelli, r)) keepDesc.add(x)
  }
  const out = new Set<string>()
  for (const id of tree) {
    if (rootSet.has(id) || keepDesc.has(id) || keepDept.has(id)) {
      out.add(id)
      continue
    }
    const f = famigliaEffettiva(livelli, id)
    if (!FAMIGLIE_STRETTE.has(f) || allow.has(f)) out.add(id)
  }
  return out
}

/** Mansioni da istruttore: visibili/inseribili anche se di un altro ramo. */
function unisciMansioniIstruttore(
  viewer: Pick<LpagaPersonale, "livelloId" | "livelloIds">,
  livelli: LpagaLivello[],
  tree: Set<string>
): Set<string> {
  const out = new Set(tree)
  for (const id of personaleMansioniIds(viewer)) {
    const l = livelli.find((x) => x.id === id)
    if (!l || l.attivo === false) continue
    for (const x of livelloSottoAlbero(livelli, id)) out.add(x)
  }
  return out
}

/** Albero da cartelle assegnate, senza squadra/scuola nuoto se l'ambito è corsi. */
export function alberoDaRootsAssegnati(livelli: LpagaLivello[], roots: string[]): Set<string> {
  const ids = [...new Set(roots.map((x) => x.trim()).filter(Boolean))]
  if (!ids.length) return new Set()
  const raw = expandScopeTree(livelli, ids, livelloAlberoUnion(livelli, ids))
  return filtraAlberoPerFamigliaAssegnata(livelli, raw, ids)
}

/** Antenati dei nodi nello scope: un responsabile palestra coincide coi corsi terra figli. */
export function antenatiDeiNodi(livelli: LpagaLivello[], ids: Iterable<string>): Set<string> {
  const byId = new Map(livelli.map((l) => [l.id, l]))
  const out = new Set<string>()
  for (const id of ids) {
    let cur = byId.get(id)
    let guard = 0
    while (cur && guard++ < 40) {
      const pid = (cur.parentId ?? "").trim()
      if (!pid || pid === "0") break
      out.add(pid)
      cur = byId.get(pid)
    }
  }
  return out
}

export function anagraficaNelPerimetro(
  p: Pick<LpagaPersonale, "livelloId" | "livelloIds" | "repartoIds">,
  tree: Set<string>,
  antenatiTree: Set<string>
): boolean {
  return personaleNodiAnagrafica(p).some((id) => tree.has(id) || antenatiTree.has(id))
}

/**
 * Coordinatore: cartelle assegnate + figli. Se gli è stato dato il reparto radice
 * (Piscina, Palestra) vede quel dipartimento, come il responsabile.
 */
export function alberoCoordinatore(
  viewer: Pick<LpagaPersonale, "livelloId" | "livelloIds" | "repartoIds">,
  livelli: LpagaLivello[]
): Set<string> {
  const roots = personaleVisibilitaIds(viewer)
  return unisciMansioniIstruttore(viewer, livelli, alberoDaRootsAssegnati(livelli, roots))
}

/** Albero mansioni del viewer (responsabile/coordinatore) o del reparto scelto (admin). */
export function resolveLivelloTree(
  viewer: Pick<LpagaPersonale, "id" | "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  livelli: LpagaLivello[],
  repartoId?: string
): Set<string> | undefined {
  if (viewer.ruolo === "coordinator") {
    return alberoCoordinatore(viewer, livelli)
  }
  if (viewer.ruolo === "manager") {
    const roots = personaleVisibilitaIds(viewer)
    const vis = roots.length ? alberoDaRootsAssegnati(livelli, roots) : new Set<string>()
    return unisciMansioniIstruttore(viewer, livelli, vis)
  }
  if (viewer.ruolo === "admin" && repartoId) {
    return livelloSottoAlbero(livelli, repartoId)
  }
  return undefined
}

/** Turni visibili: i propri sempre; responsabile/admin-reparto = mansione nel sottoalbero. */
export function turnoNelScope(
  t: { personaleId: string; livelloId: string },
  opts: { viewerId: string; ruolo: LpagaPersonale["ruolo"]; tree?: Set<string> }
): boolean {
  if (t.personaleId === opts.viewerId) return true
  if (opts.ruolo === "user") return false
  if (opts.tree) return opts.tree.has(t.livelloId)
  return true
}

/** Istruttore: solo sé. Responsabile: persone assegnate al sottoalbero. Admin: tutti. */
export function personaleVisibile(
  viewer: Pick<LpagaPersonale, "id" | "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  personale: LpagaPersonale[],
  livelli: LpagaLivello[]
): Set<string> {
  if (viewer.ruolo === "admin") return new Set(personale.map((p) => p.id))
  const roots = personaleVisibilitaIds(viewer)
  if (viewer.ruolo === "user" || !roots.length) return new Set([viewer.id])
  const tree =
    viewer.ruolo === "coordinator" ? alberoCoordinatore(viewer, livelli) : alberoAssegnabileAnagrafica(viewer, livelli)
  const antenati = antenatiDeiNodi(livelli, tree)
  const ids = new Set<string>([viewer.id])
  for (const p of personale) {
    if (p.ruolo === "admin") continue
    if (anagraficaNelPerimetro(p, tree, antenati)) ids.add(p.id)
  }
  return ids
}

/**
 * Chi può essere convalidato: anagrafica nel sottoalbero + chi ha turni
 * sulla mansione del responsabile (es. Baldi in palestra ma anagrafato altrove).
 */
export function personaleRaggiungibile(
  viewer: Pick<LpagaPersonale, "id" | "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  personale: LpagaPersonale[],
  livelli: LpagaLivello[],
  turni: { personaleId: string; livelloId: string }[],
  extraTree?: Set<string>
): Set<string> {
  if (viewer.ruolo === "admin") return new Set(personale.map((p) => p.id))
  const vis = personaleVisibile(viewer, personale, livelli)
  const tree =
    extraTree ??
    (viewer.ruolo === "coordinator"
      ? alberoCoordinatore(viewer, livelli)
      : viewer.ruolo === "manager"
        ? alberoAssegnabileAnagrafica(viewer, livelli)
        : undefined)
  if (!tree?.size) return vis
  const antenati = antenatiDeiNodi(livelli, tree)
  const ids = new Set(vis)
  for (const p of personale) {
    if (p.ruolo === "admin") continue
    if (anagraficaNelPerimetro(p, tree, antenati)) ids.add(p.id)
  }
  for (const t of turni) {
    if (tree.has(t.livelloId)) ids.add(t.personaleId)
  }
  return ids
}

function hasRetrDescendant(livelli: LpagaLivello[], rootId: string): boolean {
  const tree = livelloSottoAlbero(livelli, rootId)
  return livelli.some((l) => l.id !== rootId && tree.has(l.id) && l.attivo !== false && l.retribuibile)
}

/**
 * Mansione su cui si può inserire un turno: foglia retribuibile, oppure cartella
 * usata come sede di lavoro (es. Scuole Esterne: isFinal=0 ma con ore/importo).
 */
export function nodoInseribileTurno(livelli: LpagaLivello[], l: LpagaLivello): boolean {
  if (l.attivo === false) return false
  if (l.retribuibile) return true
  if (isRepartoRoot(l)) return false
  return !hasRetrDescendant(livelli, l.id)
}

export function livelliInseribili(
  viewer: Pick<LpagaPersonale, "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  livelli: LpagaLivello[],
  tree?: Set<string>
): LpagaLivello[] {
  const mansioni = personaleMansioniIds(viewer)
  const byId = new Map<string, LpagaLivello>()
  for (const l of livelli) {
    if (!nodoInseribileTurno(livelli, l)) continue
    byId.set(l.id, l)
  }
  for (const id of mansioni) {
    const l = livelli.find((x) => x.id === id)
    if (!l || l.attivo === false || isRepartoRoot(l)) continue
    byId.set(l.id, l)
  }
  const candidates = [...byId.values()]
  if (viewer.ruolo === "admin") return candidates
  const ownTree = mansioni.length ? alberoDaRootsAssegnati(livelli, mansioni) : new Set<string>()
  for (const id of mansioni) ownTree.add(id)
  const visRoots = personaleVisibilitaIds(viewer)
  const visScope =
    tree ??
    (viewer.ruolo === "user" || !visRoots.length
      ? undefined
      : viewer.ruolo === "coordinator"
        ? alberoCoordinatore(viewer, livelli)
        : alberoDaRootsAssegnati(livelli, visRoots))
  if (!mansioni.length && !visScope) return candidates
  return candidates.filter((l) => ownTree.has(l.id) || Boolean(visScope?.has(l.id)))
}

/** Albero (reparti + mansioni) in cui il viewer può assegnare anagrafiche. */
export function alberoAssegnabileAnagrafica(
  viewer: Pick<LpagaPersonale, "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  livelli: LpagaLivello[]
): Set<string> {
  const attivi = livelli.filter((l) => l.attivo !== false)
  if (viewer.ruolo === "admin") return new Set(attivi.map((l) => l.id))
  if (viewer.ruolo === "coordinator") return alberoCoordinatore(viewer, livelli)
  const roots = personaleVisibilitaIds(viewer)
  if (!roots.length) return unisciMansioniIstruttore(viewer, livelli, new Set())
  return unisciMansioniIstruttore(viewer, livelli, alberoDaRootsAssegnati(livelli, roots))
}

/** Nodi (reparti e mansioni) in cui il viewer può creare/modificare anagrafiche. */
export function livelliAssegnabiliAnagrafica(
  viewer: Pick<LpagaPersonale, "ruolo" | "livelloId" | "livelloIds" | "repartoIds">,
  livelli: LpagaLivello[]
): LpagaLivello[] {
  const attivi = livelli.filter((l) => l.attivo !== false)
  if (viewer.ruolo === "admin") return attivi
  const tree = alberoAssegnabileAnagrafica(viewer, livelli)
  const inTree = attivi.filter((l) => tree.has(l.id))
  if (inTree.length) return inTree
  const roots = personaleVisibilitaIds(viewer)
  return attivi.filter((l) => roots.includes(l.id))
}
