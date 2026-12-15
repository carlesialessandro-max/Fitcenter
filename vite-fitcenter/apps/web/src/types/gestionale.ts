export interface Cliente {
  id: string
  nome: string
  cognome: string
  email: string
  telefono: string
  citta: string
  codiceFiscale?: string
  abbonamentiAttivi: number
  stato: "attivo" | "inattivo"
}

export type CategoriaAbbonamento = "palestra" | "piscina" | "spa" | "corsi" | "full_premium"

export interface Abbonamento {
  id: string
  clienteId: string
  clienteNome: string
  /** Età anni dal gestionale, se la view la espone */
  clienteEta?: number
  pianoId: string
  pianoNome: string
  categoria: CategoriaAbbonamento
  prezzo: number
  durataMesi?: number
  dataInizio: string
  dataFine: string
  stato: "attivo" | "scaduto"
  consulenteNome?: string
  /** true se esiste un altro abbonamento dello stesso cliente con dataInizio > dataFine (già rinnovato) */
  rinnovato?: boolean
  /** CategoriaAbbonamentoDescrizione dalla view (per colonna Categoria in UI) */
  categoriaAbbonamentoDescrizione?: string
  /** AbbonamentoDescrizione dalla view (per colonna Abbonamento in UI) */
  abbonamentoDescrizione?: string
  /** Descrizione macro categoria (es. ASI + ISCRIZIONE) per colonna Categoria in UI */
  macroCategoriaDescrizione?: string
  /** true se tesseramento da escludere dalla lista in scadenza */
  isTesseramento?: boolean
}

export interface BudgetMensile {
  anno: number
  mese: number
  budget: number
  vendite?: number
}

export interface AbbAttiviDurataBucket {
  durata: string
  count: number
  totaleDurataMesi: number
}

export interface AbbAttiviCategoriaBucket {
  categoria: string
  totale: number
}

export type AbbAttiviFasciaRossiVerdi = "rossi" | "verdi" | "altro"
export type AbbAttiviFasciaRossiVerdiAgg = AbbAttiviFasciaRossiVerdi | "misto"

export interface AbbAttiviFasciaSummary {
  rossi: number
  verdi: number
  altro: number
}

export interface AbbAttiviSottocategoriaBucket {
  sottocategoria: string
  totale: number
  fascia: AbbAttiviFasciaRossiVerdiAgg
  byFascia: AbbAttiviFasciaSummary
}

export interface AbbAttiviCategoriaDettaglioBucket {
  categoria: string
  totale: number
  fascia: AbbAttiviFasciaRossiVerdiAgg
  byFascia: AbbAttiviFasciaSummary
  sottocategorie: AbbAttiviSottocategoriaBucket[]
}

export interface AbbAttiviSegmentoAnalisi {
  totale: number
  /** Somma durate inferite (mesi) sul segmento (dopo dedupe bambini). */
  totaleDurataMesi: number
  byDurata: AbbAttiviDurataBucket[]
  byCategoria: AbbAttiviCategoriaBucket[]
  byCategoriaDettaglio: AbbAttiviCategoriaDettaglioBucket[]
  byFasciaRossiVerdi: AbbAttiviFasciaSummary
}

export type AbbAttiviLineaIncentivoKind = "spa" | "reformer" | "estivo"

export interface AbbAttiviLineaIncentivo {
  n: number
  nPrev: number
  dettaglio: AbbAttiviCategoriaDettaglioBucket[]
  dettaglioPrev: AbbAttiviCategoriaDettaglioBucket[]
}

/** Risposta GET /data/abbonamenti-attivi-analisi (admin) */
export interface AbbAttiviAnalisiResponse {
  asOf: string
  consulente?: string | null
  /** Non più usata: la ripartizione è sul tipo di abbonamento, non sull’età. */
  sogliaEtaAdulti: number
  /** Non più usata: la ripartizione è sul tipo di abbonamento, non sull’età. */
  attiviConEta: number
  totaleAttivi: number
  /** Somma durate inferite (mesi) adulti + bambini (con dedupe bambini). */
  totaleDurataMesi: number
  adulti: AbbAttiviSegmentoAnalisi
  bambini: AbbAttiviSegmentoAnalisi
  /** Snapshot stessa data calendario dell’anno di confronto (default: anno precedente). */
  confronto?: {
    asOf: string
    anno: number
    totaleAttivi: number
    adulti: number
    bambini: number
    adultiDettaglio?: AbbAttiviCategoriaDettaglioBucket[]
    bambiniDettaglio?: AbbAttiviCategoriaDettaglioBucket[]
  }
  /** Stock attivi SPA / Reformer / ESTIVO (stesso criterio dei premi). */
  lineeIncentivo?: {
    spa: AbbAttiviLineaIncentivo
    reformer: AbbAttiviLineaIncentivo
    estivo: AbbAttiviLineaIncentivo
  }
  /** Tutti gli attivi KPI (anche SPA/estivo fuori dal listino adulti), per ricerca libera. */
  tuttiDettaglio?: AbbAttiviCategoriaDettaglioBucket[]
  tuttiDettaglioPrev?: AbbAttiviCategoriaDettaglioBucket[]
  notaClassificazione: string
}

export type AttiviContattoSegmento = "adulti" | "bambini"

export interface AttiviProdotto {
  macro: string
  categoria: string
  piano: string
}

export interface AttiviContatto {
  clienteId: string
  nome: string
  cognome?: string
  nomeProprio?: string
  email: string | null
  telefono: string | null
  segmento: AttiviContattoSegmento
  sesso?: "M" | "F" | null
  categoria: string
  categorie?: string[]
  piano: string
  macro?: string
  prodotti?: AttiviProdotto[]
  dataFine?: string | null
}

export interface AbbAttiviContattiResponse {
  asOf: string
  totale: number
  conEmail: number
  conTelefono: number
  categorie: string[]
  piani?: string[]
  rows: AttiviContatto[]
}

export type AbbScadutiContattiResponse = AbbAttiviContattiResponse

export interface AbbAttiviInviaResponse {
  ok: boolean
  channel: "email" | "sms"
  destinatari: number
  sent: number
  failed: number
  skipped: number
  errors: string[]
  test?: boolean
}

export type RinnovoCorsoRow = {
  clienteId: string
  abbonamentoId: string
  nome: string
  email: string | null
  telefono: string | null
  piano: string
  tipologia: "acquaticita" | "scuola_nuoto"
  dataFine: string
  consulenteNome: string | null
}

export type RinnovoCorsoStats = {
  abbonamenti: number
  bambini: number
  conEmail: number
  conTelefono: number
}

export interface ScuolaNuotoRinnoviResponse {
  dataFine: string
  totale: number
  totaleBambini: number
  conEmail: number
  conTelefono: number
  statsAcquaticita?: RinnovoCorsoStats
  statsScuolaNuoto?: RinnovoCorsoStats
  acquaticita: RinnovoCorsoRow[]
  scuolaNuoto: RinnovoCorsoRow[]
}

export interface ScuolaNuotoRinnoviInviaResponse {
  sent: number
  failed: number
  skipped: number
  errors: string[]
}

export type AbbAttiviInvioEsito = "sent" | "failed" | "skipped"

export interface AbbAttiviInvioRecipient {
  clienteId: string
  nome: string
  dest: string | null
  esito: AbbAttiviInvioEsito
  nota?: string
}

export interface AbbAttiviInvio {
  id: string
  at: string
  user: string
  channel: "email" | "sms"
  subject: string
  text: string
  imageName?: string
  segmento?: string
  piani?: string[]
  destinatari: number
  sent: number
  failed: number
  skipped: number
  errors: string[]
  recipients: AbbAttiviInvioRecipient[]
}

export interface AbbAttiviInviiResponse {
  invii: AbbAttiviInvio[]
}

export interface DashboardStats {
  leadTotali: number
  leadVinti: number
  leadPersi: number
  abbonamentiAttivi: number
  abbonamentiInScadenza: number
  abbonamentiInScadenza60: number
  entrateMese: number
  /** Extra Cross senza vendita nel mese, già incluso in entrateMese. */
  crossEuro?: number
  crossElencoEuro?: number
  crossGiaNelVendutoEuro?: number
  crossCount?: number
  percentualeBudget: number
  budgetMese: number
  budgetAnno: number
  tassoConversione: number
  clientiAttivi: number
  venditePerMese: { mese: string; anno?: number; meseNum?: number; vendite: number; budget: number; percentuale?: number }[]
  leadPerFonte: { fonte: string; count: number }[]
  abbonamentiPerCategoria: { categoria: string; count: number }[]
  abbonamentiInScadenzaLista: { clienteNome: string; piano: string; dataFine: string }[]
  abbonamentiInScadenza60Lista: { clienteNome: string; piano: string; dataFine: string }[]
}

export interface DettaglioConsulente {
  consulente: string
  budget: number
  budgetProgressivo: number
  consuntivo: number
  scostamento: number
  assenze: number
  improduttivi: number
  trend: number
}

export interface DettaglioBlocco {
  budget: number
  budgetProgressivo: number
  consuntivo: number
  scostamento: number
  assenze: number
  improduttivi: number
  trend: number
  perConsulente: DettaglioConsulente[]
}

export interface DettaglioMeseResponse {
  anno: number
  mese: number
  meseLabel: string
  giorno?: number
  giornoLabel?: string
  giorniNelMese: number
  dettaglioGiorno: DettaglioBlocco
  dettaglioMese: DettaglioBlocco
}
